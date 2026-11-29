// 对外入口。所有函数都可以接收原始 JSON（会自动规范化）或已规范化的资料。

import { ensureFeed, maxEventTime, effectivePolicy } from './model.mjs'
import { buildExecutions, explainExecution, isTerminated, openHandles } from './holds.mjs'
import { evaluateActivity, evaluateMode, admittedModes, snapshotGrade } from './policy.mjs'
import { planSwitch, openableAfterSwitch } from './switch.mjs'
import { planResume, planAllResumes, RESUME_OUTCOMES } from './resume.mjs'
import { audit } from './audit.mjs'
import { analyzeReceiptConflicts } from './conflicts.mjs'

export { EVENT_KINDS, effectivePolicy, maxEventTime, normalizeFeed, findSaveReceipt } from './model.mjs'
export { buildExecutions, explainExecution, isTerminated, openHandles } from './holds.mjs'
export {
  evaluateActivity,
  evaluateMode,
  admittedModes,
  broadestAdmittedMode,
  snapshotGrade,
} from './policy.mjs'
export { planSwitch, openableAfterSwitch, ACTION } from './switch.mjs'
export { planResume, planAllResumes, RESUME_OUTCOMES } from './resume.mjs'
export { audit } from './audit.mjs'
export { analyzeReceiptConflicts } from './conflicts.mjs'
export { renderMarkdown } from './render.mjs'

function resolveAt(feed, at, fallbackTime = null) {
  if (at !== undefined && at !== null) return at
  if (fallbackTime !== null) return fallbackTime
  const last = maxEventTime(feed)
  if (last === null) return 0
  return last
}

/**
 * 一条命令给出完整结论：
 *   - admission: 当前代次下可承诺的运行权限
 *   - holds: 已打开但缺乏回收证据的资源
 *   - switchPlan: 切换策略时的逐主机处置
 *   - resumes: 每条恢复申请的续接方式
 *   - audit: 安全组三个问题
 */
export function inspect(input, options = {}) {
  const feed = ensureFeed(input)
  const at = resolveAt(feed, options.at)
  const executions = buildExecutions(feed, { until: at })
  const plan = planSwitch(feed, executions, { at })
  const afterSwitch = openableAfterSwitch(feed, executions, plan, { at })
  const holds = [...executions.values()].map(explainExecution)

  return {
    at,
    policyEpoch: effectivePolicy(feed, at).epoch,
    admission: Object.keys(feed.workers).map(host => ({
      host,
      activities: Object.keys(feed.activities).map(activity => ({
        activity,
        modes: evaluateActivity(feed, { host, activity, at }),
      })),
    })),
    holds: holds.filter(entry => !entry.terminated),
    terminated: holds.filter(entry => entry.terminated),
    switchPlan: plan,
    openableAfterSwitch: afterSwitch,
    resumes: planAllResumes(feed, at),
    conflicts: analyzeReceiptConflicts(feed),
    audit: audit(feed, { at }),
  }
}

export function inspectHolds(input, options = {}) {
  const feed = ensureFeed(input)
  const at = resolveAt(feed, options.at)
  const executions = buildExecutions(feed, { until: at })
  return [...executions.values()]
    .map(explainExecution)
    .filter(entry => options.includeTerminated === true || !entry.terminated)
    .map(entry => ({ ...entry, at }))
}

export function inspectAdmission(input, options = {}) {
  const feed = ensureFeed(input)
  const at = resolveAt(feed, options.at)
  const policy = effectivePolicy(feed, at)
  return {
    at,
    policyEpoch: policy.epoch,
    hosts: Object.keys(feed.workers).map(host => ({
      host,
      perHandle: feed.workers[host].perHandle,
      activities: Object.keys(feed.activities).map(activity => ({
        activity,
        modes: evaluateActivity(feed, { host, activity, at }),
        admitted: admittedModes(feed, { host, activity, at }),
      })),
    })),
  }
}

export function inspectResume(input, { host, activity, epoch, snapshotId, at } = {}) {
  const feed = ensureFeed(input)
  const when = resolveAt(feed, at)
  if (host && activity && epoch !== undefined && snapshotId) {
    return planResume(feed, { host, activity, epoch, snapshotId, at: when })
  }
  return planAllResumes(feed, when)
}

export function inspectSwitch(input, options = {}) {
  const feed = ensureFeed(input)
  const at = resolveAt(feed, options.at)
  const executions = buildExecutions(feed, { until: at })
  const plan = planSwitch(feed, executions, { at })
  const reachable = openableAfterSwitch(feed, executions, plan, { at })
  return {
    ...plan,
    hosts: plan.hosts.map(hostPlan => ({
      ...hostPlan,
      openableAfterSwitch: reachable[hostPlan.host],
    })),
    openableAfterSwitch: reachable,
  }
}

export function inspectAudit(input, options = {}) {
  const feed = ensureFeed(input)
  return audit(feed, { at: resolveAt(feed, options.at) })
}

/** 工具函数：运行中执行仍占用的设备集合。 */
export function heldObjects(input, { at } = {}) {
  const feed = ensureFeed(input)
  const at2 = resolveAt(feed, at)
  const executions = buildExecutions(feed, { until: at2 })
  const ids = new Set()
  for (const execution of executions.values()) {
    if (isTerminated(execution)) continue
    for (const handle of openHandles(execution)) ids.add(handle.object)
  }
  return { at: at2, objects: [...ids].sort() }
}
