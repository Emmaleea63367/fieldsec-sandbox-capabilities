// 观测资料的规范化与基础查询。
//
// 资料格式见 README.md。这里只做格式校验和只读查询，不产生任何处置结果，
// 也不假设不同来源的回执彼此一致。

export const EVENT_KINDS = Object.freeze([
  'open',
  'limit',
  'stopped',
  'snapshot',
  'resume',
  'group-observation',
  'progress-check',
  'close',
  'revoke',
])

const EVENT_ARITY = Object.freeze({
  open: 6,
  limit: 7,
  stopped: 6,
  snapshot: 6,
  resume: 6,
  'group-observation': 5,
  'progress-check': 7,
  close: 7,
  revoke: 7,
})

const RESULT_VALUES = new Set(['confirmed', 'unknown'])
const ACCESS_RANK = Object.freeze({ public: 0, restricted: 1 })

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function requireObject(value, label) {
  if (!isObject(value)) throw new TypeError(`${label} 必须是 JSON 对象`)
  return value
}

function requireArray(value, label) {
  if (!Array.isArray(value)) throw new TypeError(`${label} 必须是数组`)
  return value
}

function requireString(value, label) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new TypeError(`${label} 必须是非空字符串`)
  }
  return value
}

function requireTime(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`${label} 必须是有限数值（演练分钟）`)
  }
  return value
}

function requireResult(value, label) {
  if (!RESULT_VALUES.has(value)) {
    throw new TypeError(`${label} 只能是 confirmed 或 unknown`)
  }
  return value
}

function stringArray(value, label) {
  return requireArray(value, label).map((item, index) => requireString(item, `${label}[${index}]`))
}

/**
 * 设备条目既可以是安全等级字符串，也可以是带归属信息的对象。
 * 未识别的等级一律按受限处理，避免把未知标签当成公开。
 */
function normalizeObject(objectId, value) {
  if (typeof value === 'string') {
    return {
      id: objectId,
      class: value,
      shared: false,
      owners: null,
      acceptedBy: null,
    }
  }
  const raw = requireObject(value, `objects.${objectId}`)
  const accessClass = raw.class ?? raw.grade
  requireString(accessClass, `objects.${objectId}.class`)
  const owners = raw.owners ?? (raw.owner === undefined ? null : [raw.owner])
  const acceptedBy = raw.acceptedBy ?? raw.uses ?? null
  return {
    id: objectId,
    class: accessClass,
    shared: raw.shared === true,
    owners: owners === null ? null : stringArray(owners, `objects.${objectId}.owners`),
    acceptedBy: acceptedBy === null
      ? null
      : stringArray(acceptedBy, `objects.${objectId}.acceptedBy`),
  }
}

function normalizeRuntimeRow(row, index) {
  const label = `runtime[${index}]`
  const raw = requireArray(row, label)
  if (raw.length < 2) throw new TypeError(`${label} 至少需要时间和类别`)
  const time = requireTime(raw[0], `${label}[0]`)
  const kind = requireString(raw[1], `${label}[1]`)
  if (!EVENT_KINDS.includes(kind)) throw new TypeError(`${label} 含未知类别 ${kind}`)
  const expected = EVENT_ARITY[kind]
  if (raw.length !== expected) {
    throw new TypeError(`${label} 的 ${kind} 记录应有 ${expected} 项，实际 ${raw.length} 项`)
  }
  const host = requireString(raw[2], `${label}[2]`)
  const activity = kind === 'group-observation'
    ? null
    : requireString(raw[3], `${label}[3]`)
  const epoch = requireTime(raw[kind === 'group-observation' ? 3 : 4], `${label}[${kind === 'group-observation' ? 3 : 4}]`)

  switch (kind) {
    case 'open':
      return { kind, time, host, activity, epoch, object: requireString(raw[5], `${label}[5]`) }
    case 'limit':
      return {
        kind, time, host, activity, epoch,
        object: requireString(raw[5], `${label}[5]`),
        result: requireResult(raw[6], `${label}[6]`),
      }
    case 'stopped':
      return { kind, time, host, activity, epoch, result: requireResult(raw[5], `${label}[5]`) }
    case 'snapshot':
    case 'resume':
      return {
        kind, time, host, activity, epoch,
        snapshotId: requireString(raw[5], `${label}[5]`),
      }
    case 'group-observation': {
      const statuses = requireArray(raw[4], `${label}[4]`).map((entry, entryIndex) => {
        const pair = requireArray(entry, `${label}[4][${entryIndex}]`)
        if (pair.length !== 2) throw new TypeError(`${label}[4][${entryIndex}] 必须是 [展项, 状态]`)
        return [
          requireString(pair[0], `${label}[4][${entryIndex}][0]`),
          requireString(pair[1], `${label}[4][${entryIndex}][1]`),
        ]
      })
      return {
        kind, time, host,
        epoch: requireTime(raw[3], `${label}[3]`),
        activity: null,
        statuses,
      }
    }
    case 'progress-check':
      return {
        kind, time, host, activity, epoch,
        snapshotId: requireString(raw[5], `${label}[5]`),
        readState: requireString(raw[6], `${label}[6]`),
      }
    case 'close':
    case 'revoke':
      return {
        kind, time, host, activity, epoch,
        object: requireString(raw[5], `${label}[5]`),
        result: requireResult(raw[6], `${label}[6]`),
      }
    default:
      throw new TypeError(`${label} 含未处理类别 ${kind}`)
  }
}

/**
 * 把原始 JSON 规范化为统一形状。调用方传入的 data 不会被修改。
 */
export function normalizeFeed(input) {
  const data = requireObject(input, '观测资料')
  const objects = {}
  for (const [objectId, value] of Object.entries(requireObject(data.objects, 'objects'))) {
    objects[objectId] = normalizeObject(objectId, value)
  }

  const workers = {}
  for (const [host, value] of Object.entries(requireObject(data.workers, 'workers'))) {
    const raw = requireObject(value, `workers.${host}`)
    const modes = raw.modes === undefined ? [] : stringArray(raw.modes, `workers.${host}.modes`)
    if (raw.perHandle !== undefined && typeof raw.perHandle !== 'boolean') {
      throw new TypeError(`workers.${host}.perHandle 必须是布尔值`)
    }
    workers[host] = { perHandle: raw.perHandle === true, modes }
  }

  const activities = {}
  for (const [activity, value] of Object.entries(requireObject(data.activities, 'activities'))) {
    const raw = requireObject(value, `activities.${activity}`)
    const modes = {}
    for (const [mode, resources] of Object.entries(raw)) {
      const list = stringArray(resources, `activities.${activity}.${mode}`)
      for (const objectId of list) {
        if (!objects[objectId]) {
          throw new TypeError(`activities.${activity}.${mode} 引用了未声明的设备 ${objectId}`)
        }
      }
      modes[mode] = list
    }
    activities[activity] = modes
  }

  const policy = requireArray(data.policy, 'policy').map((row, index) => {
    const pair = requireArray(row, `policy[${index}]`)
    if (pair.length !== 2) throw new TypeError(`policy[${index}] 必须是 [代次, 授权表]`)
    const epoch = requireTime(pair[0], `policy[${index}][0]`)
    const grants = {}
    for (const [activity, values] of Object.entries(requireObject(pair[1], `policy[${index}][1]`))) {
      if (!activities[activity]) throw new TypeError(`policy[${index}] 引用了未声明的展项 ${activity}`)
      const listed = stringArray(values, `policy[${index}][1].${activity}`)
      for (const objectId of listed) {
        if (!objects[objectId]) {
          throw new TypeError(`policy[${index}] 为 ${activity} 授权了未声明的设备 ${objectId}`)
        }
      }
      grants[activity] = listed
    }
    return { epoch, grants, index }
  })
  policy.sort((a, b) => a.epoch - b.epoch || a.index - b.index)

  const snapshots = (data.snapshots === undefined ? [] : requireArray(data.snapshots, 'snapshots'))
    .map((row, index) => {
      const entry = requireArray(row, `snapshots[${index}]`)
      if (entry.length !== 4) throw new TypeError(`snapshots[${index}] 必须是 [展项, 执行轮次, 内容标识, 等级]`)
      return {
        activity: requireString(entry[0], `snapshots[${index}][0]`),
        epoch: requireTime(entry[1], `snapshots[${index}][1]`),
        id: requireString(entry[2], `snapshots[${index}][2]`),
        grade: requireString(entry[3], `snapshots[${index}][3]`),
        index,
      }
    })

  const snapshotGrades = {}
  for (const [id, grade] of Object.entries(
    data.snapshotGrades === undefined ? {} : requireObject(data.snapshotGrades, 'snapshotGrades'),
  )) {
    snapshotGrades[id] = requireString(grade, `snapshotGrades.${id}`)
  }

  const workgroups = {}
  for (const [host, values] of Object.entries(
    data.workgroups === undefined ? {} : requireObject(data.workgroups, 'workgroups'),
  )) {
    workgroups[host] = stringArray(values, `workgroups.${host}`)
  }

  const runtime = requireArray(data.runtime, 'runtime')
    .map((row, index) => ({ ...normalizeRuntimeRow(row, index), index }))
    .sort((a, b) => a.time - b.time || a.index - b.index)

  return markNormalized({
    workers, activities, objects, policy, snapshots, snapshotGrades, workgroups, runtime,
  })
}

export function isNormalizedFeed(value) {
  return isObject(value) && value.__normalized === true
}

export function markNormalized(feed) {
  Object.defineProperty(feed, '__normalized', { value: true, enumerable: false })
  return feed
}

export function ensureFeed(input) {
  return isNormalizedFeed(input) ? input : markNormalized(normalizeFeed(input))
}

export function maxEventTime(feed) {
  let max = null
  for (const event of feed.runtime) max = max === null ? event.time : Math.max(max, event.time)
  return max
}

/** 返回在某个时刻生效的批准代次；时刻早于任何代次时返回空授权。 */
export function effectivePolicy(feed, at) {
  if (typeof at !== 'number' || Number.isNaN(at)) {
    throw new TypeError('策略时刻必须是数值（演练分钟）')
  }
  let selected = null
  for (const row of feed.policy) {
    if (row.epoch <= at) selected = row
    else break
  }
  return selected
    ? { epoch: selected.epoch, grants: selected.grants }
    : { epoch: null, grants: {} }
}

export function objectMeta(feed, objectId) {
  return feed.objects[objectId] ?? null
}

export function accessRank(accessClass) {
  return ACCESS_RANK[accessClass] ?? 1
}

export function modeObjects(feed, activity, mode) {
  return feed.activities[activity]?.[mode] ?? null
}

export function modeAccessClass(feed, objects) {
  let rank = 0
  for (const objectId of objects) {
    rank = Math.max(rank, accessRank(objectMeta(feed, objectId)?.class))
  }
  return rank === 0 ? 'public' : 'restricted'
}

export function modeAccessRank(feed, objects) {
  return Math.max(0, ...objects.map(objectId => accessRank(objectMeta(feed, objectId)?.class)))
}

/** 展项在主机上可以做出来的模式，不考虑策略授权。 */
export function declaredModes(feed, host, activity) {
  const supported = new Set(feed.workers[host]?.modes ?? [])
  const declared = Object.keys(feed.activities[activity] ?? {})
  return declared.filter(mode => supported.has(mode))
}

/** 模式声明的设备是否都被该代次批准。 */
export function policyAllowsObjects(feed, policy, activity, objects) {
  const granted = new Set(policy.grants[activity] ?? [])
  return objects.every(objectId => granted.has(objectId))
}

/**
 * 设备是否明确接受某个展项/主机的用途。
 * 非共享且没有归属资料时，模式声明本身即为明确接受；
 * 共享设备必须列出 acceptedBy（或 owners）才算接受，否则一律不接受。
 */
export function deviceAccepts(feed, objectId, host, activity) {
  const meta = objectMeta(feed, objectId)
  if (!meta) return false
  if (!meta.shared && meta.owners === null && meta.acceptedBy === null) return true
  if (meta.acceptedBy !== null) return meta.acceptedBy.includes(activity)
  if (meta.owners !== null) return meta.owners.includes(activity) || meta.owners.includes(host)
  // 共享但未列明接受方：没有明确接受，按不接受处理。
  return false
}

export function executionKey(host, activity, epoch) {
  return `${host}\u0000${activity}\u0000${epoch}`
}

export function readableKey(host, activity, epoch) {
  return `${host}/${activity}/${epoch}`
}

/**
 * 进度接收端（snapshot）保存回执。保存回执只证明"保存动作被接收"，
 * 不证明任何设备句柄或作业状态。
 */
export function saveReceipts(feed, { until = null } = {}) {
  const receipts = []
  for (const event of feed.runtime) {
    if (until !== null && event.time > until) break
    if (event.kind !== 'snapshot') continue
    receipts.push({
      time: event.time,
      host: event.host,
      activity: event.activity,
      epoch: event.epoch,
      snapshotId: event.snapshotId,
    })
  }
  return receipts
}

/**
 * 查找某个保存内容的回执。内容标识本身即身份；除非显式给出执行轮次，
 * 否则不按轮次过滤（续接申请可以使用旧轮次保存的内容）。
 */
export function findSaveReceipt(feed, { activity, epoch = null, snapshotId, until = null }) {
  return saveReceipts(feed, { until })
    .filter(receipt => receipt.activity === activity
      && receipt.snapshotId === snapshotId
      && (epoch === null || receipt.epoch === epoch))
    .at(-1) ?? null
}
