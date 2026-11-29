import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'
import {
  inspect,
  inspectAdmission,
  inspectHolds,
  inspectResume,
  inspectSwitch,
  inspectAudit,
  normalizeFeed,
  analyzeReceiptConflicts,
  RESUME_OUTCOMES,
} from '../lib/index.mjs'

const feed = await readFeed()

test('样例资料可以规范化，未知类别会被拒绝', () => {
  const normalized = normalizeFeed(feed)
  assert.equal(normalized.workers['hall-a'].perHandle, false)
  assert.equal(normalized.workers['hall-b'].perHandle, true)
  assert.equal(normalized.objects.camera.class, 'restricted')
  assert.equal(normalized.runtime.length, feed.runtime.length)

  assert.throws(
    () => normalizeFeed({ ...feed, runtime: [[1, 'teleport', 'hall-a', 'wall', 1]] }),
    /未知类别/,
  )
  assert.throws(
    () => normalizeFeed({ ...feed, runtime: [[1, 'limit', 'hall-a', 'wall', 1, 'camera']] }),
    /应有 7 项/,
  )
})

test('准入由展项声明、设备归属、主机能力和当前代次共同决定', () => {
  // 代次 1：hall-a 的 wall/full 被批准且主机支持。
  const early = inspectAdmission(feed, { at: 4 })
  const earlyHallA = early.hosts.find(host => host.host === 'hall-a')
  const earlyWall = earlyHallA.activities.find(activity => activity.activity === 'wall')
  assert.ok(earlyWall.admitted.includes('full'))
  assert.ok(earlyWall.admitted.includes('light'))

  // 代次 10：camera 被撤回，full 不再可开放，light 仍可开放。
  const late = inspectAdmission(feed, { at: 12 })
  const lateHallA = late.hosts.find(host => host.host === 'hall-a')
  const lateWall = lateHallA.activities.find(activity => activity.activity === 'wall')
  assert.deepEqual(lateWall.admitted, ['light'])
  const full = lateWall.modes.find(mode => mode.mode === 'full')
  assert.equal(full.admitted, false)
  assert.ok(full.reasons.some(reason => reason.code === 'policy-withheld'))

  // hall-a 没有 audio 能力，hall-b 不支持 full。
  const lateHallB = late.hosts.find(host => host.host === 'hall-b')
  const hallBWall = lateHallB.activities.find(activity => activity.activity === 'wall')
  assert.deepEqual(hallBWall.admitted, ['light'])
  assert.ok(hallBWall.modes.find(mode => mode.mode === 'full').reasons
    .some(reason => reason.code === 'host-mode-unsupported'))
})

test('共享设备只被明确接受其用途的展项控制', () => {
  const shared = {
    workers: { 'hall-a': { perHandle: true, modes: ['full', 'light'] } },
    activities: {
      wall: { light: ['light'] },
      coach: { light: ['light'] },
    },
    objects: {
      light: { class: 'public', shared: true, acceptedBy: ['wall'] },
    },
    policy: [[1, { wall: ['light'], coach: ['light'] }]],
    runtime: [],
  }
  const admission = inspectAdmission(shared, { at: 1 })
  const activities = admission.hosts[0].activities
  const wall = activities.find(activity => activity.activity === 'wall')
  const coach = activities.find(activity => activity.activity === 'coach')
  assert.deepEqual(wall.admitted, ['light'])
  assert.deepEqual(coach.admitted, [])
  assert.ok(coach.modes[0].reasons.some(reason => reason.code === 'device-usage-not-accepted'))

  // 共享但未列接受方：同样不允许。
  const unspecified = {
    ...shared,
    objects: { light: { class: 'public', shared: true } },
    activities: { wall: { light: ['light'] }, coach: { light: ['light'] } },
    policy: [[1, { wall: ['light'], coach: ['light'] }]],
  }
  const unspecifiedAdmission = inspectAdmission(unspecified, { at: 1 })
  assert.deepEqual(
    unspecifiedAdmission.hosts[0].activities.map(activity => activity.admitted),
    [[], []],
  )
})

test('limit 不回收已打开句柄；关闭与停止都需要各自证据', () => {
  const holds = inspectHolds(feed)
  const wall = holds.find(entry => entry.ref === 'hall-a/wall/1')
  assert.equal(wall.job.stopped, true)
  assert.equal(wall.terminated, false)
  assert.deepEqual(wall.residualHandles.map(handle => handle.object), ['camera'])
  assert.equal(wall.residualHandles[0].limit.result, 'confirmed')
  assert.equal(wall.residualHandles[0].closeAttempts.length, 0)

  // 13 分钟的 unknown 停止不构成证据，但 17 分钟的 confirmed 才是结论。
  assert.deepEqual(wall.job.unknownAttempts, [13])
  assert.equal(wall.job.confirmedAt, 17)

  const coach = holds.find(entry => entry.ref === 'hall-a/coach/1')
  assert.equal(coach.job.stopped, false)
  assert.equal(coach.job.groupStopped, false)
  assert.deepEqual(coach.job.groupUnknown, [{ time: 18, status: 'unknown' }])
  assert.deepEqual(coach.residualHandles.map(handle => handle.object), ['speaker'])

  // 明确关闭句柄后，即使有 limit 回执仍视为已回收。
  const closed = {
    ...feed,
    runtime: [
      ...feed.runtime,
      [22, 'close', 'hall-a', 'wall', 1, 'camera', 'confirmed'],
    ],
  }
  const afterClose = inspectHolds(closed)
  const closedWall = afterClose.find(entry => entry.ref === 'hall-a/wall/1')
  assert.equal(closedWall, undefined, '已回收句柄的执行不再列为存活')

  const withUnknownClose = {
    ...feed,
    runtime: [
      ...feed.runtime,
      [22, 'close', 'hall-a', 'wall', 1, 'camera', 'unknown'],
    ],
  }
  const unknownCloseWall = inspectHolds(withUnknownClose).find(entry => entry.ref === 'hall-a/wall/1')
  assert.deepEqual(unknownCloseWall.residualHandles.map(handle => handle.object), ['camera'])
})

test('整组停机只结束作业，备用机的申请不改变旧主机状态', () => {
  // hall-a 的 coach 在 18 分钟的整组观察里是 unknown，不构成停止证据。
  const audit = inspectAudit(feed)
  const coachSession = audit.sessions.find(session => session.ref === 'hall-a/coach/1')
  assert.equal(coachSession.jobStopped, false)
  assert.deepEqual(coachSession.residualHandles.map(handle => handle.object), ['speaker'])

  // 22 分钟才出现整组 stopped 时，也只结束作业，句柄仍在。
  const groupStopped = {
    ...feed,
    runtime: [
      ...feed.runtime,
      [22, 'group-observation', 'hall-a', 1, [['wall', 'stopped'], ['coach', 'stopped']]],
    ],
  }
  const afterGroup = inspectHolds(groupStopped)
  const coachAfter = afterGroup.find(entry => entry.ref === 'hall-a/coach/1')
  assert.equal(coachAfter.job.groupStopped, true)
  assert.equal(coachAfter.terminated, false)
  assert.deepEqual(coachAfter.residualHandles.map(handle => handle.object), ['speaker'])

  // hall-b 的 resume 不能把 hall-a 的执行标成恢复。
  const hallBHolds = inspectHolds(feed, { at: 21 })
  assert.ok(hallBHolds.every(entry => entry.host === 'hall-a'))
  const report = inspect(feed, { at: 21 })
  assert.equal(report.resumes.every(resume => resume.oldExecutionsUntouched), true)
})

test('切换计划按主机隔离粒度拆分准入与已持有资源', () => {
  const plan = inspectSwitch(feed, { at: 12 })
  const hallA = plan.hosts.find(host => host.host === 'hall-a')
  const hallB = plan.hosts.find(host => host.host === 'hall-b')
  assert.equal(hallA.isolation, 'workgroup-only')
  assert.equal(hallB.isolation, 'per-handle')

  const wall = hallA.executions.find(entry => entry.ref === 'hall-a/wall/1')
  assert.deepEqual(wall.admission.admittedModes, ['light'])
  assert.ok(wall.actions.every(action => action.action !== 'close-object'))
  assert.ok(wall.actions.some(action => action.action === 'escalate-external-handle-reclaim'))

  const coach = hallA.executions.find(entry => entry.ref === 'hall-a/coach/1')
  const stop = coach.actions.find(action => action.action === 'stop-workgroup')
  assert.deepEqual(stop.collateral, ['wall'])
  // 整组停机不产生任何"句柄已回收"的动作。
  assert.ok(!coach.actions.some(action => action.action === 'close-object'))

  // hall-a 的 camera 仍未回收，wall/light 只用 light，因此可开放；full 本就不准入。
  assert.deepEqual(hallA.openableAfterSwitch.modes.map(mode => mode.mode), ['light'])
  assert.deepEqual(
    hallA.openableAfterSwitch.unresolvedHandles.map(handle => handle.object).sort(),
    ['camera', 'speaker'],
  )

  // 按对象隔离的主机：计划里的关闭动作视为回收，模式清单不受残留句柄影响。
  assert.ok(hallB.openableAfterSwitch.modes.some(mode => mode.activity === 'wall' && mode.mode === 'light'))
})

test('按句柄隔离的主机对残留句柄发出关闭动作', () => {
  const plan = inspectSwitch(feed, { at: 12 })
  const hallBPlan = plan.hosts.find(host => host.host === 'hall-b')
  assert.equal(hallBPlan.executions.length, 0)
  // hall-b 没有实际打开的句柄，不需要凭空产生关闭动作。
  assert.equal(plan.openableAfterSwitch['hall-b'].unresolvedHandles.length, 0)
})

test('受限快照不能直接交给权限更低的备用程序', () => {
  const camResume = inspectResume(feed, {
    host: 'hall-b', activity: 'wall', epoch: 2, snapshotId: 'cam-state', at: 20,
  })
  assert.equal(camResume.snapshotGrade, 'restricted')
  assert.equal(camResume.outcome, RESUME_OUTCOMES.DEGRADED)
  assert.equal(camResume.selectedMode, 'light')
  assert.equal(camResume.snapshotAccess, 'denied-direct')
  assert.equal(camResume.requiresSafeCopy, true)
  assert.equal(camResume.continuation, 'safe-copy-or-restart')
  assert.equal(camResume.observedRead, 'unread')
  assert.ok(camResume.reasons.some(reason => reason.code === 'mode-narrowed'))
  assert.ok(camResume.reasons.some(reason => reason.code === 'snapshot-not-readable'))

  const lightResume = inspectResume(feed, {
    host: 'hall-b', activity: 'wall', epoch: 2, snapshotId: 'light-state', at: 22,
  })
  assert.equal(lightResume.outcome, RESUME_OUTCOMES.RESUMED_FULL)
  assert.equal(lightResume.selectedMode, 'light')
  assert.equal(lightResume.snapshotAccess, 'direct')
  assert.equal(lightResume.requiresSafeCopy, false)
  assert.equal(lightResume.continuation, 'resume-in-place')

  // 备用机完全不具备该展项能力时，停在待检查状态。
  const pending = inspectResume(feed, {
    host: 'hall-a', activity: 'coach', epoch: 1, snapshotId: 'light-state', at: 22,
  })
  assert.equal(pending.outcome, RESUME_OUTCOMES.PENDING_INSPECTION)
  assert.equal(pending.selectedMode, null)
  assert.equal(pending.continuation, 'hold-for-inspection')

  // 未知内容标识不能被猜成某个等级。
  const unknown = inspectResume(feed, {
    host: 'hall-b', activity: 'wall', epoch: 2, snapshotId: 'missing-state', at: 22,
  })
  assert.equal(unknown.outcome, RESUME_OUTCOMES.PENDING_INSPECTION)
})

test('权限足够但进度未读到时不得假装已续用进度', () => {
  const unread = {
    ...feed,
    runtime: [
      ...feed.runtime.filter(event => event[1] !== 'progress-check'),
      [19, 'progress-check', 'hall-b', 'wall', 2, 'light-state', 'unread'],
    ],
  }
  const resume = inspectResume(unread, {
    host: 'hall-b', activity: 'wall', epoch: 2, snapshotId: 'light-state', at: 22,
  })
  assert.equal(resume.outcome, RESUME_OUTCOMES.RESUMED_FULL)
  assert.equal(resume.snapshotAccess, 'direct-but-unread')
  assert.equal(resume.requiresSafeCopy, true)
  assert.equal(resume.continuation, 'safe-copy-or-restart')
  assert.equal(resume.observedRead, 'unread')
  assert.ok(resume.reasons.some(reason => reason.code === 'progress-not-saved'))
})

test('安全组查询合并限制位置、残留会话与可开放模式', () => {
  const audit = inspectAudit(feed)
  assert.equal(audit.policyEpoch, 10)

  assert.equal(audit.answers.whereDidLimitsLand.length, 1)
  const limit = audit.answers.whereDidLimitsLand[0]
  assert.equal(limit.object, 'camera')
  assert.equal(limit.scope, 'new-opens-only')
  assert.equal(limit.handleClosed, false)

  assert.deepEqual(
    audit.answers.whichSessionsStillHold.map(session => session.ref).sort(),
    ['hall-a/coach/1', 'hall-a/wall/1'],
  )
  assert.deepEqual(
    audit.answers.whatModesCanOpen.sort(),
    ['hall-a/wall/light', 'hall-b/coach/audio', 'hall-b/wall/light'],
  )
  // 恢复申请（hall-b/wall/2）不是运行时执行，不得被当成旧主机上的句柄。
  assert.ok(audit.sessions.every(session => session.host === 'hall-a'))
  assert.ok(audit.stale.some(entry => entry.ref === 'hall-a/wall/1'))
  assert.ok(audit.stale.every(entry => entry.executionEpoch < entry.policyEpoch))
})

test('新回执与旧代次回执冲突时按证据解析', () => {
  const conflicting = {
    ...feed,
    runtime: [
      ...feed.runtime,
      [22, 'close', 'hall-a', 'wall', 1, 'camera', 'confirmed'],
      [23, 'limit', 'hall-a', 'wall', 1, 'camera', 'confirmed'],
      [24, 'close', 'hall-a', 'coach', 2, 'speaker', 'confirmed'],
      [25, 'stopped', 'hall-a', 'wall', 1, 'unknown'],
    ],
  }
  const conflicts = analyzeReceiptConflicts(normalizeFeed(conflicting))
  const types = conflicts.map(conflict => conflict.type)
  assert.ok(types.includes('limit-after-confirmed-close'), 'confirmed 关闭后的 limit 不能改回占用')
  assert.ok(types.includes('close-without-open'), '没有打开记录的关闭不制造句柄状态')
  assert.ok(types.includes('unknown-after-confirmed-stop'), 'unknown 不能推翻 confirmed 停止')

  const replayed = inspectHolds({
    ...conflicting,
    runtime: conflicting.runtime.slice(0, -1),
  })
  // 24 分钟在代次 2 上关闭 speaker，不能回收代次 1 的 speaker。
  const coach = replayed.find(entry => entry.ref === 'hall-a/coach/1')
  assert.deepEqual(coach.residualHandles.map(handle => handle.object), ['speaker'])
  const wall = replayed.find(entry => entry.ref === 'hall-a/wall/1')
  assert.equal(wall, undefined)
})

test('完整报告的结论彼此一致', () => {
  const report = inspect(feed, { at: 21 })
  assert.equal(report.policyEpoch, 10)
  assert.equal(report.holds.length, 2)
  assert.deepEqual(
    report.audit.answers.whichSessionsStillHold.map(session => session.ref).sort(),
    report.holds.map(entry => entry.ref).sort(),
  )
  assert.equal(report.resumes.length, 2)
  assert.deepEqual(
    report.resumes.map(resume => resume.outcome),
    [RESUME_OUTCOMES.DEGRADED, RESUME_OUTCOMES.RESUMED_FULL],
  )
  // 报告中的可开放模式必须同审计查询一致。
  const fromSwitch = Object.entries(report.openableAfterSwitch)
    .flatMap(([host, value]) => value.modes.map(mode => `${host}/${mode.activity}/${mode.mode}`))
    .sort()
  assert.deepEqual(fromSwitch, report.audit.answers.whatModesCanOpen.slice().sort())
})

test('资料校验拒绝悬空引用与非法结果值', () => {
  assert.throws(
    () => normalizeFeed({ ...feed, runtime: [[1, 'limit', 'hall-a', 'wall', 1, 'camera', 'maybe']] }),
    /confirmed 或 unknown/,
  )
  assert.throws(
    () => normalizeFeed({ ...feed, policy: [[1, { wall: ['teleporter'] }]] }),
    /未声明的设备/,
  )
  assert.throws(
    () => normalizeFeed({ ...feed, activities: { wall: { full: ['camera'], light: ['nope'] } } }),
    /未声明的设备/,
  )
})
