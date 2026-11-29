// 终端报告渲染。只把已计算好的结论排版，不重新做判断。

function status(value) {
  return value ? '是' : '否'
}

function list(values) {
  return values.length === 0 ? '（无）' : values.join('、')
}

function line(prefix, text) {
  return `${prefix}${text}\n`
}

function admissionBlock(report) {
  let out = ''
  for (const host of report.admission) {
    out += `\n宿主 ${host.host}\n`
    for (const activity of host.activities) {
      for (const mode of activity.modes) {
        const verdict = mode.admitted ? '可开放' : '不可开放'
        out += line('  - ', `${activity.activity} / ${mode.mode}：${verdict}（承诺 ${mode.accessClass}）`)
        for (const reason of mode.reasons) {
          out += line('      · ', `${reason.code}：${reason.detail}`)
        }
      }
    }
  }
  return out
}

function holdsBlock(report) {
  if (report.holds.length === 0) return '\n仍持有资源：无\n'
  let out = '\n仍持有资源：\n'
  for (const entry of report.holds) {
    out += line('  - ', `${entry.ref}`)
    out += line('      作业：', entry.job.stopped
      ? `已停止（confirmed，${entry.job.confirmedAt} 分钟）`
      : entry.job.groupStopped ? '整组观察为 stopped，但无单实例确认' : '无停止证据')
    for (const handle of entry.residualHandles) {
      const limit = handle.limit
        ? `，限制 ${handle.limit.result} @ ${handle.limit.time}`
        : ''
      out += line('      句柄：', `${handle.object}${limit}（无关闭证据）`)
    }
    for (const limit of entry.limitOnlyReceipts) {
      const tag = limit.orphanClose ? `关闭回执 ${limit.result}` : `限制 ${limit.result}`
      out += line('      其它：', `${tag} @ ${limit.time}（${limit.object}）`)
    }
  }
  return out
}

function switchBlock(report) {
  let out = '\n切换策略处置：\n'
  for (const host of report.switchPlan.hosts) {
    out += line('  ', `${host.host}（${host.isolation}）`)
    for (const entry of host.executions) {
      out += line('    - ', `${entry.ref}：${entry.terminated ? '已终止' : '仍存活'}`
        + `，可准入模式 ${list(entry.admission.admittedModes)}`)
      for (const action of entry.actions) {
        const target = action.target === null
          ? ''
          : typeof action.target === 'string'
            ? ` ${action.target}`
            : ` ${action.target.ref} / ${action.target.object}`
        out += line('        · ', `${action.action}${target} — ${action.note}`)
      }
    }
    const openable = report.openableAfterSwitch[host.host]
    out += line('      可开放：', list(openable.modes.map(item => `${item.activity}/${item.mode}`)))
    out += line('      未回收句柄：', openable.unresolvedHandles.length === 0
      ? '无'
      : openable.unresolvedHandles.map(item => `${item.ref}:${item.object}`).join('、'))
  }
  return out
}

function resumeBlock(report) {
  if (report.resumes.length === 0) return '\n恢复申请：无\n'
  let out = '\n恢复申请：\n'
  for (const resume of report.resumes) {
    out += line('  - ', `${resume.host}/${resume.activity}/${resume.epoch} 使用 ${resume.snapshotId}`
      + `：${resume.outcome}`)
    if (resume.selectedMode) out += line('      模式：', resume.selectedMode)
    out += line('      快照等级：', `${resume.snapshotGrade ?? '未知'}`)
    for (const reason of resume.reasons) {
      out += line('      · ', `${reason.code}：${reason.detail}`)
    }
  }
  return out
}

function auditBlock(report) {
  const answers = report.audit.answers
  let out = `\n安全组查询（代次 ${report.audit.policyEpoch ?? '无'}，${report.audit.at} 分钟）：\n`
  out += line('  限制作用到：', answers.whereDidLimitsLand.length === 0
    ? '（无限制回执）'
    : answers.whereDidLimitsLand
      .map(item => `${item.object}@${item.host}/${item.activity}/${item.epoch}（${item.scope}）`)
      .join('、'))
  out += line('  仍持有会话：', answers.whichSessionsStillHold.length === 0
    ? '（无）'
    : answers.whichSessionsStillHold
      .map(item => `${item.ref} 持有 ${list(item.residualObjects)}`)
      .join('、'))
  out += line('  仍可开放模式：', answers.whatModesCanOpen.length === 0
    ? '（无）'
    : answers.whatModesCanOpen.join('、'))
  if (answers.whatModesBlockedByHolds.length > 0) {
    out += line('  因句柄回收未到位而暂缓：', answers.whatModesBlockedByHolds
      .map(item => `${item.mode}（占用 ${list(item.objects)}）`).join('、'))
  }
  if (report.audit.stale.length > 0) {
    out += line('  旧代次回执：', report.audit.stale.map(item => item.ref).join('、'))
  }
  out += '  说明：限制只表示禁止新打开指定对象；已打开句柄以关闭/撤销的 confirmed 回执为准。\n'
  return out
}

function conflictBlock(report) {
  if (report.conflicts.length === 0) return '\n回执冲突：无\n'
  let out = '\n回执冲突：\n'
  for (const conflict of report.conflicts) {
    out += line('  - ', `${conflict.type} ${conflict.ref}${conflict.object ? ` / ${conflict.object}` : ''}`)
    out += line('      处理：', conflict.resolution)
    out += line('      有效结论：', conflict.effective)
  }
  return out
}

export function renderMarkdown(report) {
  let out = `# 沙箱策略协调报告\n\n时刻：${report.at} 分钟，生效代次：${report.policyEpoch ?? '无'}\n`
  out += '\n## 可承诺运行权限\n'
  out += admissionBlock(report)
  out += holdsBlock(report)
  out += switchBlock(report)
  out += resumeBlock(report)
  out += conflictBlock(report)
  out += auditBlock(report)
  return out
}
