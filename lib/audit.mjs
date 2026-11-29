// 安全组查询：把"限制作用到哪、哪段执行仍持有句柄、还能开放什么模式"放在同一份回执里。
//
// 回执带代次（policyEpoch）与来源，供与新回执比对；旧代次执行上的回执不会被当成现状。
// 限制（limit）永远只回答"禁止新打开哪个对象"，不回答"句柄是否已释放"。

import { effectivePolicy, modeObjects, readableKey } from './model.mjs'
import { buildExecutions, explainExecution, isTerminated, openHandles } from './holds.mjs'
import { evaluateActivity } from './policy.mjs'
import { analyzeReceiptConflicts } from './conflicts.mjs'

function executionRefs(feed, until = null) {
  const refs = new Map()
  for (const event of feed.runtime) {
    if (until !== null && event.time > until) break
    // 恢复申请属于意图，不是运行时执行记录。
    if (event.kind === 'group-observation' || event.kind === 'resume' || event.kind === 'progress-check') continue
    if (!event.activity) continue
    const ref = readableKey(event.host, event.activity, event.epoch)
    if (!refs.has(ref)) refs.set(ref, { host: event.host, activity: event.activity, epoch: event.epoch })
  }
  return refs
}

function limitsFor(execution, view) {
  const rows = []
  for (const handle of view.handles) {
    if (!handle.latestLimit) continue
    rows.push({
      at: handle.latestLimit.time,
      result: handle.latestLimit.result,
      host: execution.host,
      activity: execution.activity,
      epoch: execution.epoch,
      object: handle.object,
      scope: 'new-opens-only',
      handleClosed: handle.closed,
      handleClosedAt: handle.closedAt,
      handleOpenedAt: handle.openedAt,
    })
  }
  for (const receipt of view.limitOnlyReceipts) {
    if (receipt.orphanClose) {
      rows.push({
        at: receipt.time,
        result: receipt.result,
        host: execution.host,
        activity: execution.activity,
        epoch: execution.epoch,
        object: receipt.object,
        scope: 'close-receipt-without-open',
        handleClosed: receipt.result === 'confirmed' ? true : null,
        handleClosedAt: receipt.result === 'confirmed' ? receipt.time : null,
        handleOpenedAt: null,
      })
    } else {
      rows.push({
        at: receipt.time,
        result: receipt.result,
        host: execution.host,
        activity: execution.activity,
        epoch: execution.epoch,
        object: receipt.object,
        scope: 'new-opens-only',
        handleClosed: null,
        handleClosedAt: null,
        handleOpenedAt: null,
        note: '没有对应的打开记录，仅证明禁止新打开',
      })
    }
  }
  return rows
}

/**
 * @returns {{
 *   at:number, policyEpoch:number|null,
 *   limits:Array<object>, sessions:Array<object>, unresolved:Array<object>,
 *   openable:Array<object>, blocked:Array<object>, stale:Array<object>,
 *   conflicts:Array<object>, answers:object,
 * }}
 */
export function audit(feed, { at }) {
  const executions = buildExecutions(feed, { until: at })
  const policy = effectivePolicy(feed, at)
  const refs = executionRefs(feed, at)

  const limits = []
  const sessions = []
  const unresolved = []
  const openable = []
  const blocked = []
  const stale = []

  // 全宿主上仍被持有的设备对象，供开放判断使用。
  const heldObjectsByRef = new Map()
  for (const execution of executions.values()) {
    if (isTerminated(execution)) continue
    heldObjectsByRef.set(
      readableKey(execution.host, execution.activity, execution.epoch),
      openHandles(execution).map(handle => handle.object),
    )
  }

  for (const [ref, { host, activity, epoch }] of refs) {
    const execution = executions.get(`${host}\u0000${activity}\u0000${epoch}`)
    if (!execution) continue
    const view = explainExecution(execution)
    limits.push(...limitsFor(execution, view))

    if (!isTerminated(execution)) {
      const session = {
        ref,
        host,
        activity,
        epoch,
        jobStopped: view.job.stopped,
        groupStopped: view.job.groupStopped,
        residualHandles: view.residualHandles,
        lastEventAt: view.lastEventAt,
      }
      sessions.push(session)
      for (const handle of view.residualHandles) {
        unresolved.push({
          ref,
          object: handle.object,
          openedAt: handle.openedAt,
          limit: handle.limit,
          jobStopEvidence: view.job.hasStopEvidence,
          hostPerHandle: feed.workers[host]?.perHandle === true,
        })
      }

      if (policy.epoch !== null && epoch < policy.epoch) {
        stale.push({
          ref,
          reason: 'execution-epoch-older-than-policy',
          executionEpoch: epoch,
          policyEpoch: policy.epoch,
          residualObjects: view.residualHandles.map(handle => handle.object),
        })
      }
    }
  }

  // 按宿主/展项汇总：同一宿主上可能有多个代次，只要有任一执行仍持有该设备，
  // 这个设备在回收前就不能再被算作可开放。
  const heldByHostActivity = new Map()
  for (const [ref, { host, activity }] of refs) {
    const held = heldObjectsByRef.get(ref) ?? []
    const key = `${host}\u0000${activity}`
    if (!heldByHostActivity.has(key)) heldByHostActivity.set(key, { host, activity, objects: new Set(), refs: [] })
    const slot = heldByHostActivity.get(key)
    for (const objectId of held) slot.objects.add(objectId)
    slot.refs.push(ref)
  }

  for (const { host, activity, objects: heldObjects, refs: executionRefs } of heldByHostActivity.values()) {
    for (const evaluation of evaluateActivity(feed, { host, activity, at })) {
      if (!evaluation.admitted) continue
      const entry = {
        host,
        activity,
        mode: evaluation.mode,
        objects: evaluation.promisedObjects,
        accessClass: evaluation.accessClass,
        executionRef: executionRefs[0],
      }
      const conflicts = entry.objects.filter(objectId => heldObjects.has(objectId))
      if (conflicts.length > 0) {
        blocked.push({
          ...entry,
          blockedBy: { refs: executionRefs, objects: conflicts },
          reason: 'mode-object-still-held-by-original-execution',
        })
        continue
      }
      openable.push({
        ...entry,
        caveat: heldObjects.size > 0
          ? `该宿主上的执行仍持有 ${[...heldObjects].join('、')}，这些对象在回收前不可再开放`
          : null,
      })
    }
  }

  // 已声明但没有运行时记录的宿主/展项组合，按当前代次给出可开放模式。
  const seen = new Set([...refs.values()].map(row => `${row.host}\u0000${row.activity}`))
  for (const host of Object.keys(feed.workers)) {
    for (const activity of Object.keys(feed.activities)) {
      if (seen.has(`${host}\u0000${activity}`)) continue
      for (const evaluation of evaluateActivity(feed, { host, activity, at })) {
        if (!evaluation.admitted) continue
        openable.push({
          host,
          activity,
          mode: evaluation.mode,
          objects: evaluation.promisedObjects,
          accessClass: evaluation.accessClass,
          caveat: '该宿主上没有此展项的运行时记录',
        })
      }
    }
  }

  const byTime = (a, b) => a.at - b.at
  limits.sort(byTime)
  stale.sort((a, b) => a.ref.localeCompare(b.ref))

  return {
    at,
    policyEpoch: policy.epoch,
    limits,
    sessions,
    unresolved,
    openable,
    blocked,
    stale,
    conflicts: analyzeReceiptConflicts(feed),
    answers: {
      whereDidLimitsLand: limits.map(limit => ({
        at: limit.at,
        host: limit.host,
        activity: limit.activity,
        epoch: limit.epoch,
        object: limit.object,
        scope: limit.scope,
        handleClosed: limit.handleClosed,
      })),
      whichSessionsStillHold: sessions.map(session => ({
        ref: session.ref,
        residualObjects: session.residualHandles.map(handle => handle.object),
        jobStopped: session.jobStopped || session.groupStopped,
      })),
      whatModesCanOpen: openable.map(entry => `${entry.host}/${entry.activity}/${entry.mode}`),
      whatModesBlockedByHolds: blocked.map(entry => ({
        mode: `${entry.host}/${entry.activity}/${entry.mode}`,
        objects: entry.blockedBy.objects,
        refs: entry.blockedBy.refs,
      })),
    },
  }
}

export function openableModes(feed, { at } = {}) {
  return audit(feed, { at: at ?? 0 }).openable
}

export function modeNeedsObjects(feed, activity, mode) {
  return modeObjects(feed, activity, mode)
}
