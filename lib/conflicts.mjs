// 新回执与旧代次回执冲突时的解析。
//
// 原则：
//   - confirmed 是可信结果，unknown 不是；
//   - 关闭/撤销回执只作用于同一次执行（host + activity + epoch）里的句柄，
//     不能把别的代次或别的宿主上的旧句柄标成已回收；
//   - 限制（limit）只禁止新打开，永远不会重新打开或关闭已有句柄；
//   - 后到的 confirmed 可以取代同一次执行里更早的 unknown，反之不行。

import { readableKey } from './model.mjs'

function keyOf(event) {
  return readableKey(event.host, event.activity, event.epoch)
}

function objectKey(event) {
  return `${keyOf(event)}\u0000${event.object}`
}

/**
 * @returns {Array<{
 *   type:string, ref:string, object:string|null,
 *   incoming:object, previous:object,
 *   resolution:string, effective:string,
 * }>}
 */
export function analyzeReceiptConflicts(feed) {
  const conflicts = []

  // 按执行 + 对象归集生命周期事件。
  const byObject = new Map()
  for (const event of feed.runtime) {
    if (!event.object) continue
    if (!['open', 'close', 'revoke', 'limit'].includes(event.kind)) continue
    const key = objectKey(event)
    if (!byObject.has(key)) byObject.set(key, [])
    byObject.get(key).push(event)
  }

  // 同一执行内：confirmed 关闭之后又出现 open 是新的生命周期，不是冲突；
  // 关闭回执之前没有 open，则它不能制造句柄状态。
  for (const events of byObject.values()) {
    const opens = events.filter(event => event.kind === 'open')
    const closes = events
      .filter(event => event.kind === 'close' || event.kind === 'revoke')
      .sort((a, b) => a.time - b.time)
    const limits = events.filter(event => event.kind === 'limit').sort((a, b) => a.time - b.time)
    const ref = keyOf(events[0])
    const object = events[0].object

    for (const close of closes) {
      const openedBefore = opens.filter(open => open.time < close.time)
      if (openedBefore.length === 0) {
        conflicts.push({
          type: 'close-without-open',
          ref,
          object,
          incoming: summarize(close),
          previous: null,
          resolution: '关闭回执没有对应的打开记录；不据此声明任何句柄已回收',
          effective: 'no-handle-state-change',
        })
      }
    }

    // confirmed 关闭之后的新限制：只影响后续新打开，不能把关闭状态改回占用。
    for (const limit of limits) {
      const confirmedCloseBefore = closes.filter(
        close => close.result === 'confirmed' && close.time < limit.time,
      )
      if (confirmedCloseBefore.length > 0) {
        conflicts.push({
          type: 'limit-after-confirmed-close',
          ref,
          object,
          incoming: summarize(limit),
          previous: summarize(confirmedCloseBefore.at(-1)),
          resolution: '限制仅禁止新打开，已有的 confirmed 关闭结论保持有效',
          effective: 'close-remains',
        })
      }
    }

    // 同一对象上 unknown 关闭之后又 confirmed：以 confirmed 为准。
    const unknownCloses = closes.filter(close => close.result === 'unknown')
    const confirmedCloses = closes.filter(close => close.result === 'confirmed')
    if (unknownCloses.length > 0 && confirmedCloses.length > 0) {
      conflicts.push({
        type: 'unknown-superseded-by-confirmed',
        ref,
        object,
        incoming: summarize(confirmedCloses.at(-1)),
        previous: summarize(unknownCloses.at(-1)),
        resolution: '较新的 confirmed 回执可信，unknown 不作为回收证据',
        effective: 'confirmed-close',
      })
    }
  }

  // 跨执行：同一宿主/展项/设备的关闭回执出现在不是它打开的代次里。
  const hostActivity = new Map()
  for (const events of byObject.values()) {
    const first = events[0]
    const ha = `${first.host}\u0000${first.activity}\u0000${first.object}`
    if (!hostActivity.has(ha)) hostActivity.set(ha, [])
    hostActivity.get(ha).push(events)
  }

  for (const groups of hostActivity.values()) {
    const all = groups.flat()
    const opens = all.filter(event => event.kind === 'open')
    const closes = all.filter(
      event => (event.kind === 'close' || event.kind === 'revoke') && event.result === 'confirmed',
    )
    const epochs = [...new Set(all.map(event => event.epoch))]
    if (epochs.length < 2) continue

    for (const close of closes) {
      const opensInSameEpoch = opens.filter(open => open.epoch === close.epoch && open.time < close.time)
      if (opensInSameEpoch.length > 0) continue
      const otherOpens = opens.filter(open => open.epoch !== close.epoch)
      if (otherOpens.length === 0) continue
      conflicts.push({
        type: 'cross-epoch-close',
        ref: keyOf(close),
        object: close.object,
        incoming: summarize(close),
        previous: otherOpens.map(open => summarize(open)),
        resolution: `关闭只作用于 ${keyOf(close)}；不去回收其它代次的句柄`,
        effective: 'close-scoped-to-own-epoch',
      })
    }
  }

  // 作业停止：较新的 unknown 不能推翻更早的 confirmed；整组观察说明不了句柄。
  const byExecution = new Map()
  for (const event of feed.runtime) {
    if (event.kind !== 'stopped' && event.kind !== 'group-observation') continue
    const key = keyOf(event)
    if (!byExecution.has(key)) byExecution.set(key, [])
    byExecution.get(key).push(event)
  }
  for (const events of byExecution.values()) {
    const stops = events.filter(event => event.kind === 'stopped').sort((a, b) => a.time - b.time)
    const confirmed = stops.filter(stop => stop.result === 'confirmed')
    const unknownAfter = stops.filter(
      stop => stop.result === 'unknown' && confirmed.some(row => row.time < stop.time),
    )
    if (unknownAfter.length > 0) {
      conflicts.push({
        type: 'unknown-after-confirmed-stop',
        ref: keyOf(events[0]),
        object: null,
        incoming: summarize(unknownAfter.at(-1)),
        previous: summarize(confirmed.at(-1)),
        resolution: '已 confirmed 的停止结论不被后到的 unknown 回执推翻',
        effective: 'confirmed-stop',
      })
    }
  }

  return conflicts
}

function summarize(event) {
  return {
    kind: event.kind,
    at: event.time,
    epoch: event.epoch,
    host: event.host,
    activity: event.activity,
    object: event.object ?? null,
    result: event.result ?? event.status ?? null,
  }
}
