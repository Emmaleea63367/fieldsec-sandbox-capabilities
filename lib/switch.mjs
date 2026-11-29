// 策略切换的处置计划：把"本次执行准入"与"已经持有的资源"分开。
//
// 主机的隔离粒度决定能发出哪种处置：
//   - perHandle=true  可以按设备对象撤销/关闭，仍以 confirmed 回执为回收证据；
//   - perHandle=false 只能停整个工作组（会牵连同组其它展项），设备句柄仍留在原进程里。
// 计划本身不假装动作已经完成。

import { evaluateMode } from './policy.mjs'
import { effectivePolicy, modeObjects } from './model.mjs'
import { explainExecution, isTerminated } from './holds.mjs'

export const ACTION = Object.freeze({
  CLOSE_OBJECT: 'close-object',
  REVOKE_OBJECT: 'revoke-object',
  STOP_JOB: 'stop-job',
  STOP_WORKGROUP: 'stop-workgroup',
  REOBSERVE: 'reobserve-status',
  ESCALATE_HANDLE: 'escalate-external-handle-reclaim',
  NONE: 'none',
})

export function planSwitch(feed, executions, { at }) {
  const policy = effectivePolicy(feed, at)
  const hosts = []

  for (const [host, worker] of Object.entries(feed.workers)) {
    const group = feed.workgroups[host] ?? []
    const groupMembers = group.length > 0 ? [...group] : []
    const hostExecutions = [...executions.values()].filter(execution => execution.host === host)
    const entries = hostExecutions.map(execution => {
      const view = explainExecution(execution)
      const admittedModes = Object.keys(feed.activities[execution.activity] ?? {})
        .filter(mode => {
          const result = evaluateMode(feed, {
            host, activity: execution.activity, mode, at,
          })
          return result.admitted
        })
      const actions = []

      if (view.terminated) {
        actions.push({
          action: ACTION.NONE,
          target: null,
          note: '执行已有停止与句柄回收证据，无需再处置',
        })
      } else {
        if (!view.job.hasStopEvidence) {
          if (worker.perHandle) {
            actions.push({
              action: ACTION.STOP_JOB,
              target: view.ref,
              note: '按实例停止作业；停止回执需为 confirmed',
            })
          } else {
            actions.push({
              action: ACTION.STOP_WORKGROUP,
              target: host,
              collateral: groupMembers.filter(member => member !== execution.activity),
              note: `主机 ${host} 只能整组停机，会同批停下 ${groupMembers.join('、')}`,
            })
          }
        } else if (!view.job.stopped && view.job.groupStopped) {
          actions.push({
            action: ACTION.NONE,
            target: view.ref,
            note: '整组观察已显示作业停止；不需要再发停止请求',
          })
        }

        for (const handle of view.residualHandles) {
          if (worker.perHandle) {
            actions.push({
              action: handle.latestClose?.result === 'unknown' ? ACTION.REVOKE_OBJECT : ACTION.CLOSE_OBJECT,
              target: { ref: view.ref, object: handle.object },
              note: handle.limit === null
                ? `关闭 ${handle.object}；仅 limit 回执不能代替关闭`
                : `已有限制回执，但 ${handle.object} 句柄仍需明确关闭并经 confirmed 回执确认`,
            })
          } else {
            actions.push({
              action: ACTION.ESCALATE_HANDLE,
              target: { ref: view.ref, object: handle.object },
              note: `主机 ${host} 无按对象隔离能力；${handle.object} 句柄只能由原进程或外部手段回收后回传证据`,
            })
          }
        }

        if (view.job.unknownAttempts.length > 0 && !view.job.hasStopEvidence) {
          actions.push({
            action: ACTION.REOBSERVE,
            target: view.ref,
            note: `作业停止只有 unknown 回执（${view.job.unknownAttempts.join('、')} 分钟），需重新观察`,
          })
        }
      }

      return {
        ref: view.ref,
        activity: execution.activity,
        epoch: execution.epoch,
        admission: {
          // 本次执行如果要重新开放，当前代次下可准入的模式。
          admittedModes,
          narrowsTo: admittedModes.length === 0 ? null : admittedModes,
          policyEpoch: policy.epoch,
        },
        holds: view.residualHandles,
        terminated: view.terminated,
        actions,
      }
    })

    hosts.push({
      host,
      perHandle: worker.perHandle,
      isolation: worker.perHandle ? 'per-handle' : 'workgroup-only',
      workgroup: groupMembers,
      executions: entries,
    })
  }

  return {
    at,
    policyEpoch: policy.epoch,
    hosts,
  }
}

/**
 * 处置之后（假设所有可执行动作都拿到 confirmed 回执），
 * 每个宿主还能对观众开放哪些展项模式。
 *
 * 注意：perHandle=false 的宿主即使整组停机，设备句柄未回收，
 * 因此依赖那些设备的模式不会重新开放，除非资料中已有回收证据。
 */
export function openableAfterSwitch(feed, executions, plan, { at }) {
  const policy = effectivePolicy(feed, at)
  const result = {}

  for (const hostPlan of plan.hosts) {
    const worker = feed.workers[hostPlan.host]
    const remaining = []

    for (const activity of Object.keys(feed.activities)) {
      for (const mode of Object.keys(feed.activities[activity])) {
        const evaluation = evaluateMode(feed, { host: hostPlan.host, activity, mode, at })
        if (!evaluation.admitted) continue

        // 模式需要的设备是否仍被无法回收的原执行占用。
        const blockedByHandle = hostPlan.executions.some(entry => {
          if (worker.perHandle) {
            // 按对象隔离时，计划中的关闭动作视为已回收；但如果执行里根本没有
            // 对应句柄回执，仍以未回收处理。
            return entry.holds.some(handle => evaluation.declaredObjects.includes(handle.object))
              && entry.actions.every(action => action.action !== ACTION.CLOSE_OBJECT)
          }
          return entry.holds.some(handle => evaluation.declaredObjects.includes(handle.object))
        })
        if (blockedByHandle) continue

        remaining.push({
          activity,
          mode,
          objects: modeObjects(feed, activity, mode),
          accessClass: evaluation.accessClass,
        })
      }
    }

    /** @type {object} */
    result[hostPlan.host] = {
      policyEpoch: policy.epoch,
      perHandle: worker.perHandle,
      modes: remaining,
      // 是否还存在未回收句柄，需要安全组持续跟踪。
      unresolvedHandles: hostPlan.executions
        .filter(entry => !entry.terminated)
        .flatMap(entry => entry.holds.map(handle => ({ ref: entry.ref, ...handle }))),
    }
  }

  return result
}
