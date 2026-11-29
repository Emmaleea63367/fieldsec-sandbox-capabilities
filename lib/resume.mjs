// 续接判定：处置完成但进度未保存时，哪些展项能以玩法降级或安全副本继续。
//
// 规则：
//   - 只有能在目标宿主上、在当前代次下被准入的模式才可能续接；
//   - 目标程序的权限必须不低于保存内容的等级，否则不能把已保存状态直接交给它读取；
//   - 能准入的模式都低于内容等级时，只能玩法降级并以安全副本/重新开始续接；
//   - 一个可用模式都没有时，停在待检查状态，不给出"可开放"结论；
//   - 读取回执为 unread / unknown 时不得假装读过；
//   - 备用机执行恢复申请不能让旧宿主重新变成"可用"，旧宿主状态原样保留。

import { broadestAdmittedMode, evaluateActivity, snapshotGrade } from './policy.mjs'
import {
  accessRank,
  findSaveReceipt,
  modeAccessRank,
  modeObjects,
  readableKey,
} from './model.mjs'

export const RESUME_OUTCOMES = Object.freeze({
  RESUMED_FULL: 'resumed-full',
  DEGRADED: 'resumed-degraded',
  PENDING_INSPECTION: 'pending-inspection',
  REFUSED: 'refused',
})

const READ_OK = new Set(['read', 'readable', 'ok', 'confirmed'])

function describeMode(feed, activity, mode) {
  const objects = modeObjects(feed, activity, mode)
  return {
    mode,
    objects,
    accessClass: modeAccessRank(feed, objects) === 0 ? 'public' : 'restricted',
  }
}

function progressFor(feed, { host, activity, epoch, snapshotId, until }) {
  return feed.runtime
    .filter(event => event.kind === 'progress-check'
      && event.host === host
      && event.activity === activity
      && event.epoch === epoch
      && event.snapshotId === snapshotId
      && (until === null || event.time <= until))
    .at(-1) ?? null
}

/**
 * 处理一条 resume 申请。
 *
 * @param {object} options
 * @param {string} options.host       提出续接的宿主（备用机）
 * @param {string} options.activity
 * @param {number} options.epoch      原始执行轮次
 * @param {string} options.snapshotId
 * @param {number} [options.at]       演练时刻；缺省取资料中最后一条记录
 */
export function planResume(feed, { host, activity, epoch, snapshotId, at }) {
  const when = at ?? null
  const grade = snapshotGrade(feed, snapshotId)
  const evaluations = evaluateActivity(feed, { host, activity, at: when ?? Number.POSITIVE_INFINITY })
  const reasons = []
  const progress = progressFor(feed, { host, activity, epoch, snapshotId, until: when })
  const observedRead = progress?.readState ?? null
  // 内容标识本身即身份；保存轮次可能与续接申请轮次不同，输出里保留来源轮次。
  const saveReceipt = findSaveReceipt(feed, { activity, snapshotId, until: when })

  const base = {
    host, activity, epoch, snapshotId,
    snapshotGrade: grade,
    // 保存回执只证明保存动作被接收，不证明进度完整。
    saveReceipt: saveReceipt === null
      ? null
      : { at: saveReceipt.time, host: saveReceipt.host, epoch: saveReceipt.epoch },
    // 恢复申请只描述备用机的意图，不改变旧宿主上的执行。
    oldExecutionsUntouched: true,
    sourceRef: readableKey(host, activity, epoch),
  }

  if (!feed.activities[activity]) {
    return {
      ...base,
      outcome: RESUME_OUTCOMES.REFUSED,
      selectedMode: null,
      selected: null,
      candidateMode: null,
      continuation: 'hold-for-inspection',
      snapshotAccess: 'none',
      requiresSafeCopy: null,
      observedRead: null,
      reasons: [{ code: 'unknown-activity', detail: `未声明展项 ${activity}`, source: 'activities' }],
    }
  }

  if (grade === null) {
    // 没有等级资料时无法判断能否交付，按待检查处理，不猜。
    return {
      ...base,
      outcome: RESUME_OUTCOMES.PENDING_INSPECTION,
      selectedMode: null,
      selected: null,
      candidateMode: broadestAdmittedMode(feed, { host, activity, at: when ?? Number.POSITIVE_INFINITY }),
      continuation: 'hold-for-inspection',
      snapshotAccess: 'unknown',
      requiresSafeCopy: null,
      observedRead,
      reasons: [
        {
          code: 'unknown-snapshot-grade',
          detail: `没有内容 ${snapshotId} 的等级资料，无法确认目标程序是否有同等权限`,
          source: 'snapshotGrades',
        },
        ...(observedRead !== null && !READ_OK.has(observedRead)
          ? [{
            code: 'snapshot-not-readable',
            detail: `备用机 ${host} 在 ${progress.time} 分钟报告 ${snapshotId} 为 ${observedRead}`,
            source: 'progress-check',
          }]
          : []),
      ],
    }
  }

  if (observedRead !== null && !READ_OK.has(observedRead)) {
    reasons.push({
      code: 'snapshot-not-readable',
      detail: `备用机 ${host} 在 ${progress.time} 分钟报告 ${snapshotId} 为 ${observedRead}`,
      source: 'progress-check',
    })
  }

  const snapshotRank = accessRank(grade)
  const admitted = evaluations.filter(result => result.admitted)

  // 目标模式权限不低于内容等级，才允许直接读取已有进度。
  const direct = admitted
    .filter(result => modeAccessRank(feed, modeObjects(feed, activity, result.mode)) >= snapshotRank)
    .sort((a, b) => {
      const rank = modeAccessRank(feed, modeObjects(feed, activity, a.mode))
        - modeAccessRank(feed, modeObjects(feed, activity, b.mode))
      if (rank !== 0) return rank
      return modeObjects(feed, activity, b.mode).length - modeObjects(feed, activity, a.mode).length
    })[0]

  if (direct) {
    const unread = observedRead !== null && !READ_OK.has(observedRead)
    return {
      ...base,
      outcome: RESUME_OUTCOMES.RESUMED_FULL,
      selectedMode: direct.mode,
      selected: describeMode(feed, activity, direct.mode),
      candidateMode: direct.mode,
      // 权限够不等于进度读得到；未读到就退化为重新开始/安全副本。
      continuation: unread ? 'safe-copy-or-restart' : 'resume-in-place',
      snapshotAccess: unread ? 'direct-but-unread' : 'direct',
      requiresSafeCopy: unread,
      observedRead,
      reasons: [
        ...reasons,
        {
          code: 'admitted-mode-preserves-grade',
          detail: `模式 ${direct.mode}（${direct.accessClass}）在代次 ${direct.epoch} 下可承载 ${grade} 等级内容`,
          source: 'policy+runtime',
        },
        ...(unread
          ? [{
            code: 'progress-not-saved',
            detail: `权限允许读取 ${snapshotId}，但读取回执为 ${observedRead}；按重新开始或安全副本续接`,
            source: 'progress-check',
          }]
          : []),
      ],
    }
  }

  if (admitted.length > 0) {
    // 可准入的模式都低于保存内容等级：不把已保存状态交给它，改走安全副本/重来。
    const best = admitted
      .sort((a, b) => modeObjects(feed, activity, b.mode).length - modeObjects(feed, activity, a.mode).length)[0]
    reasons.push({
      code: 'mode-narrowed',
      detail: `目标宿主只能准入 ${best.mode}（${best.accessClass}），低于 ${snapshotId} 的 ${grade} 等级；`
        + '不得把已保存状态直接交给该模式读取',
      source: 'policy+runtime',
    })
    reasons.push({
      code: 'progress-not-saved',
      detail: observedRead !== null && !READ_OK.has(observedRead)
        ? `备用机读取 ${snapshotId} 的结果为 ${observedRead}，无法续用原进度`
        : '运行时处置与进度保存之间可能丢失进度；按安全副本或重新开始续接',
      source: 'progress-check',
    })
    return {
      ...base,
      outcome: RESUME_OUTCOMES.DEGRADED,
      selectedMode: best.mode,
      selected: describeMode(feed, activity, best.mode),
      candidateMode: best.mode,
      continuation: 'safe-copy-or-restart',
      snapshotAccess: 'denied-direct',
      requiresSafeCopy: true,
      observedRead,
      reasons,
    }
  }

  // 没有任何可准入模式：停在待检查状态，不提供可开放结论。
  const blocking = evaluations.flatMap(result => result.reasons.map(reason => ({
    ...reason,
    mode: result.mode,
  })))
  return {
    ...base,
    outcome: RESUME_OUTCOMES.PENDING_INSPECTION,
    selectedMode: null,
    selected: null,
    candidateMode: broadestAdmittedMode(feed, { host, activity, at: when ?? Number.POSITIVE_INFINITY }),
    continuation: 'hold-for-inspection',
    snapshotAccess: 'none',
    requiresSafeCopy: null,
    observedRead,
    reasons: [
      ...reasons,
      {
        code: 'no-admissible-mode',
        detail: `目标宿主 ${host} 在当前代次下没有可承载 ${activity} 的模式，需停在待检查状态`,
        source: 'policy',
      },
      ...blocking.filter(reason => reason.code === 'policy-withheld'
        || reason.code === 'device-usage-not-accepted'
        || reason.code === 'host-mode-unsupported'),
    ],
  }
}

/** 对资料中的每条 resume 申请逐条给出计划。 */
export function planAllResumes(feed, at) {
  return feed.runtime
    .filter(event => event.kind === 'resume')
    .map(event => planResume(feed, {
      host: event.host,
      activity: event.activity,
      epoch: event.epoch,
      snapshotId: event.snapshotId,
      at: at ?? event.time,
    }))
}
