// 从运行时回执还原"当前持有什么"。
//
// 关键区分：
//   - limit 只证明该实例被禁止"新打开"某对象，绝不能被当成关闭句柄；
//   - stopped 的 unknown 结果不构成终止证据；
//   - 整组停机只结束作业，不回收设备句柄；
//   - 别的宿主上的 resume/progress-check 申请不改变旧主机的执行状态；
//   - 同一对象上先到的 confirmed 关闭/撤销不会被后来的 unknown 回执推翻。

import { executionKey, readableKey } from './model.mjs'

function emptyExecution(host, activity, epoch) {
  return {
    host,
    activity,
    epoch,
    handles: [],   // { object, openedAt, closes: [], limits: [] }
    limits: [],    // 无对应句柄的限制回执，仅证明禁止新打开
    jobStops: [],
    groupStops: [],
    lastEventAt: null,
  }
}

function ensureExecution(map, host, activity, epoch) {
  const key = executionKey(host, activity, epoch)
  let execution = map.get(key)
  if (!execution) {
    execution = emptyExecution(host, activity, epoch)
    map.set(key, execution)
  }
  return execution
}

function findOpenHandle(execution, objectId) {
  return execution.handles.find(
    handle => handle.object === objectId && !handle.closes.some(close => close.result === 'confirmed'),
  ) ?? null
}

function findClosedHandle(execution, objectId) {
  return execution.handles.find(
    handle => handle.object === objectId && handle.closes.some(close => close.result === 'confirmed'),
  ) ?? null
}

/** 尚未取得 confirmed 关闭/撤销证据的句柄。unknown 关闭仍算未回收。 */
export function openHandles(execution) {
  return execution.handles.filter(
    handle => !handle.closes.some(close => close.result === 'confirmed'),
  )
}

export function confirmedClosedHandles(execution) {
  return execution.handles.filter(
    handle => handle.closes.some(close => close.result === 'confirmed'),
  )
}

/**
 * 作业是否有可信的停止证据。confirmed 的 stopped、或整组观察到的 stopped 都算；
 * unknown 不算。
 */
export function hasJobStopEvidence(execution) {
  if (execution.jobStops.some(stop => stop.result === 'confirmed')) return true
  return execution.groupStops.some(stop => stop.status === 'stopped')
}

/** 作业停止与设备句柄回收是两件事；只有两者都有证据才算完全终止。 */
export function isTerminated(execution) {
  return hasJobStopEvidence(execution) && openHandles(execution).length === 0
}

/**
 * 从运行时事件构造执行记录。返回的 Map 以 host\0activity\0epoch 为键。
 *
 * @param {object} feed
 * @param {{until?:number|null}} [options] until 为演练时刻；只采信该时刻及之前的回执。
 *        未给定时采信全部回执。
 */
export function buildExecutions(feed, { until = null } = {}) {
  const executions = new Map()

  for (const event of feed.runtime) {
    if (until !== null && event.time > until) break
    const { host, activity, epoch } = event

    if (event.kind === 'group-observation') {
      for (const [observedActivity, status] of event.statuses) {
        if (!feed.activities[observedActivity]) continue
        const execution = ensureExecution(executions, host, observedActivity, epoch)
        execution.groupStops.push({ time: event.time, status })
        execution.lastEventAt = event.time
      }
      continue
    }

    // 恢复申请属于发起宿主的意图，不是旧主机的设备事实。
    if (event.kind === 'resume' || event.kind === 'progress-check') continue

    // 没有打开记录的执行里，关闭/撤销回执不制造句柄状态，也不制造一段"存活执行"。
    if ((event.kind === 'close' || event.kind === 'revoke')
      && !executions.has(executionKey(host, activity, epoch))) {
      continue
    }

    const execution = ensureExecution(executions, host, activity, epoch)
    execution.lastEventAt = event.time

    switch (event.kind) {
      case 'open': {
        execution.handles.push({
          object: event.object,
          openedAt: event.time,
          closes: [],
          limits: [],
        })
        break
      }
      case 'limit': {
        const handle = findOpenHandle(execution, event.object)
        if (handle) {
          handle.limits.push({ time: event.time, result: event.result })
        } else {
          // 限制可以作用于一个尚未被观察到的句柄；它不是句柄本身。
          execution.limits.push({ object: event.object, time: event.time, result: event.result })
        }
        break
      }
      case 'close':
      case 'revoke': {
        const open = findOpenHandle(execution, event.object)
        if (open) {
          open.closes.push({
            time: event.time,
            result: event.result,
            kind: event.kind,
          })
        } else if (!findClosedHandle(execution, event.object)) {
          // 没有对应打开记录的关闭回执：单独保存，不能凭空制造一个"仍打开"的句柄。
          execution.limits.push({
            object: event.object,
            time: event.time,
            result: event.result,
            orphanClose: true,
            kind: event.kind,
          })
        }
        break
      }
      case 'stopped': {
        execution.jobStops.push({ time: event.time, result: event.result })
        break
      }
      case 'snapshot': {
        break
      }
      default:
        break
    }
  }

  return executions
}

function latestByTime(rows) {
  let latest = null
  for (const row of rows) {
    if (latest === null || row.time >= latest.time) latest = row
  }
  return latest
}

/** 解释一次执行仍持有什么，以及证据等级。 */
export function explainExecution(execution) {
  const residual = openHandles(execution)
  const confirmedStop = execution.jobStops.filter(stop => stop.result === 'confirmed')
  const unknownStop = execution.jobStops.filter(stop => stop.result === 'unknown')
  const groupStopped = execution.groupStops.filter(stop => stop.status === 'stopped')
  const groupUnknown = execution.groupStops.filter(stop => stop.status !== 'stopped')

  return {
    host: execution.host,
    activity: execution.activity,
    epoch: execution.epoch,
    ref: readableKey(execution.host, execution.activity, execution.epoch),
    job: {
      // 有 confirmed 停止，unknown 的后续回执不会把它变回"未知"。
      stopped: confirmedStop.length > 0,
      confirmedAt: confirmedStop.length > 0 ? Math.min(...confirmedStop.map(row => row.time)) : null,
      unknownAttempts: unknownStop.map(row => row.time),
      groupStopped: groupStopped.length > 0,
      groupStoppedAt: groupStopped.length > 0 ? Math.min(...groupStopped.map(row => row.time)) : null,
      groupUnknown: groupUnknown.map(row => ({ time: row.time, status: row.status })),
      hasStopEvidence: hasJobStopEvidence(execution),
    },
    handles: execution.handles.map(handle => {
      const confirmedClose = handle.closes.filter(close => close.result === 'confirmed')
      const latestClose = latestByTime(handle.closes)
      const latestLimit = latestByTime(handle.limits)
      return {
        object: handle.object,
        openedAt: handle.openedAt,
        closed: confirmedClose.length > 0,
        closedAt: confirmedClose.length > 0 ? Math.min(...confirmedClose.map(row => row.time)) : null,
        latestClose,
        latestLimit,
        // 限制已生效不等于句柄已释放。
        heldWithoutCloseEvidence: confirmedClose.length === 0,
      }
    }),
    residualHandles: residual.map(handle => ({
      object: handle.object,
      openedAt: handle.openedAt,
      limit: latestByTime(handle.limits),
      closeAttempts: handle.closes,
    })),
    limitOnlyReceipts: execution.limits,
    terminated: isTerminated(execution),
    lastEventAt: execution.lastEventAt,
  }
}

export function residualObjectIds(executions, { excludeRef = null, onlyLive = true } = {}) {
  const ids = new Set()
  for (const execution of executions.values()) {
    if (onlyLive && isTerminated(execution)) continue
    if (excludeRef !== null && readableKey(execution.host, execution.activity, execution.epoch) === excludeRef) {
      continue
    }
    for (const handle of openHandles(execution)) ids.add(handle.object)
  }
  return ids
}
