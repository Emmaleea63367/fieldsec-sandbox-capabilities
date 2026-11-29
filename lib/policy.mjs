// 可承诺运行权限的推导：展项声明 ∧ 设备归属 ∧ 主机能力 ∧ 当前策略代次。
//
// 返回的每一项都带证据来源，便于安全组核对"为什么可以开放 / 为什么被拦住"。

import {
  accessRank,
  declaredModes,
  deviceAccepts,
  effectivePolicy,
  modeAccessRank,
  modeObjects,
  objectMeta,
  policyAllowsObjects,
} from './model.mjs'

function reason(code, detail, source) {
  return { code, detail, source }
}

/**
 * 某个宿主上某个展项在给定代次、给定模式下的准入结论。
 *
 * @returns {{
 *   host:string, activity:string, mode:string, epoch:number|null,
 *   admitted:boolean, promisedObjects:string[], accessClass:string,
 *   reasons:Array<{code:string,detail:string,source:string}>,
 * }}
 */
export function evaluateMode(feed, { host, activity, mode, at }) {
  const policy = effectivePolicy(feed, at)
  const reasons = []
  const objects = modeObjects(feed, activity, mode)
  const worker = feed.workers[host] ?? null

  if (!feed.activities[activity]) {
    return {
      host, activity, mode, epoch: policy.epoch, admitted: false,
      promisedObjects: [], accessClass: 'restricted',
      reasons: [reason('unknown-activity', `未声明展项 ${activity}`, 'activities')],
    }
  }
  if (!objects) {
    return {
      host, activity, mode, epoch: policy.epoch, admitted: false,
      promisedObjects: [], accessClass: 'restricted',
      reasons: [reason('unknown-mode', `展项 ${activity} 未声明模式 ${mode}`, `activities.${activity}`)],
    }
  }
  if (!worker) {
    return {
      host, activity, mode, epoch: policy.epoch, admitted: false,
      promisedObjects: [], accessClass: 'restricted',
      reasons: [reason('unknown-host', `未声明主机 ${host}`, 'workers')],
    }
  }

  // 1. 主机能力：该模式是否为主机可支持的模式。
  if (!worker.modes.includes(mode)) {
    reasons.push(reason('host-mode-unsupported', `主机 ${host} 不支持模式 ${mode}`, `workers.${host}.modes`))
  }

  // 2. 策略代次：模式声明的每个设备是否都在该代次里被批准。
  if (policy.epoch === null) {
    reasons.push(reason('no-policy', `时刻 ${at} 之前没有任何批准代次`, 'policy'))
  } else if (!policyAllowsObjects(feed, policy, activity, objects)) {
    const granted = new Set(policy.grants[activity] ?? [])
    const missing = objects.filter(objectId => !granted.has(objectId))
    reasons.push(reason(
      'policy-withheld',
      `代次 ${policy.epoch} 未批准 ${activity} 使用 ${missing.join('、')}`,
      `policy[${policy.epoch}]`,
    ))
  }

  // 3. 设备归属：共享设备只接受明确声明该用途的展项。
  for (const objectId of objects) {
    const meta = objectMeta(feed, objectId)
    if (!meta) {
      reasons.push(reason('unknown-object', `未声明设备 ${objectId}`, 'objects'))
      continue
    }
    if (!deviceAccepts(feed, objectId, host, activity)) {
      reasons.push(reason(
        'device-usage-not-accepted',
        `设备 ${objectId} 未接受 ${activity} 在 ${host} 上的用途`,
        `objects.${objectId}`,
      ))
    }
  }

  const admitted = reasons.length === 0
  const accessClass = modeAccessRank(feed, objects) === 0 ? 'public' : 'restricted'
  return {
    host,
    activity,
    mode,
    epoch: policy.epoch,
    admitted,
    promisedObjects: admitted ? [...objects] : [],
    declaredObjects: [...objects],
    accessClass,
    reasons,
  }
}

/** 安全组想要的"可开放模式"清单：所有声明模式逐条评估。 */
export function evaluateActivity(feed, { host, activity, at }) {
  const modes = Object.keys(feed.activities[activity] ?? {})
  return modes.map(mode => evaluateMode(feed, { host, activity, mode, at }))
}

export function admittedModes(feed, { host, activity, at }) {
  return evaluateActivity(feed, { host, activity, at })
    .filter(result => result.admitted)
    .map(result => result.mode)
}

/** 展项最宽的可开放模式（按声明设备数与设备等级排序）。 */
export function broadestAdmittedMode(feed, { host, activity, at }) {
  const admitted = evaluateActivity(feed, { host, activity, at })
    .filter(result => result.admitted)
    .sort((a, b) => {
      const rank = modeAccessRank(feed, modeObjects(feed, activity, b.mode))
        - modeAccessRank(feed, modeObjects(feed, activity, a.mode))
      if (rank !== 0) return rank
      return modeObjects(feed, activity, b.mode).length - modeObjects(feed, activity, a.mode).length
    })
  return admitted[0]?.mode ?? null
}

/** 模式要求的设备是否在其它运行中执行上仍被占用。 */
export function admittedAgainstHolds(feed, holds, { host, activity, mode, at, selfRef = null }) {
  const base = evaluateMode(feed, { host, activity, mode, at })
  const occupied = new Set()
  for (const execution of holds) {
    if (execution.terminated) continue
    if (selfRef !== null && execution.ref === selfRef) continue
    for (const handle of execution.residualHandles) occupied.add(handle.object)
  }
  const conflicts = base.declaredObjects.filter(objectId => occupied.has(objectId))
  if (!base.admitted || conflicts.length === 0) return { ...base, holdConflicts: conflicts }
  return {
    ...base,
    admitted: false,
    promisedObjects: [],
    reasons: [
      ...base.reasons,
      reason('object-held-elsewhere', `设备 ${conflicts.join('、')} 仍被其它执行持有`, 'runtime'),
    ],
    holdConflicts: conflicts,
  }
}

export function snapshotGrade(feed, snapshotId) {
  const fromMap = feed.snapshotGrades[snapshotId]
  if (fromMap !== undefined) return fromMap
  const fromRows = feed.snapshots.filter(row => row.id === snapshotId)
  if (fromRows.length === 0) return null
  return fromRows[fromRows.length - 1].grade
}

export function snapshotRecord(feed, { activity, epoch, snapshotId }) {
  return feed.snapshots.find(
    row => row.activity === activity && row.epoch === epoch && row.id === snapshotId,
  ) ?? null
}

export function declaredModeObjects(feed, activity, mode) {
  return modeObjects(feed, activity, mode) ?? []
}

export function isRestrictedAt(feed, objects) {
  return objects.some(objectId => accessRank(objectMeta(feed, objectId)?.class) > 0)
}

export function modesFor(feed, host) {
  const modes = new Set()
  for (const activity of Object.keys(feed.activities)) {
    for (const mode of declaredModes(feed, host, activity)) modes.add(mode)
  }
  return [...modes]
}
