#!/usr/bin/env node
// 本地沙箱策略协调器：只读取合成观测资料并输出结论，不向真实设备或存储提交处置。
//
// 用法：
//   node tools/sandbox-coordinator.mjs                      完整报告
//   node tools/sandbox-coordinator.mjs --json               完整报告（JSON）
//   node tools/sandbox-coordinator.mjs --at 12              指定演练时刻
//   node tools/sandbox-coordinator.mjs admission --at 12    准入清单
//   node tools/sandbox-coordinator.mjs holds                仍持有的资源
//   node tools/sandbox-coordinator.mjs switch --at 12       切换处置计划
//   node tools/sandbox-coordinator.mjs resume --host hall-b --activity wall \
//        --epoch 2 --snapshot cam-state                      单条恢复申请
//   node tools/sandbox-coordinator.mjs audit --at 12        安全组查询
//   <命令> [--file 路径] [--json]

import { readFile } from 'node:fs/promises'
import { argv, exit } from 'node:process'
import {
  inspect,
  inspectAdmission,
  inspectHolds,
  inspectSwitch,
  inspectResume,
  inspectAudit,
  renderMarkdown,
} from '../lib/index.mjs'

const sampleUrl = new URL('../fixtures/observations.json', import.meta.url)

const COMMANDS = {
  inspect: { run: inspect, label: '完整报告' },
  admission: { run: inspectAdmission, label: '准入清单' },
  holds: { run: inspectHolds, label: '仍持有的资源' },
  switch: { run: inspectSwitch, label: '切换处置计划' },
  resume: { run: inspectResume, label: '恢复申请' },
  audit: { run: inspectAudit, label: '安全组查询' },
}

function parseArgs(args) {
  const options = { command: 'inspect', json: false, file: sampleUrl }
  const rest = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--json') options.json = true
    else if (arg === '--at' || arg === '--file' || arg === '--host'
      || arg === '--activity' || arg === '--epoch' || arg === '--snapshot') {
      const value = args[index + 1]
      if (value === undefined) throw new Error(`参数 ${arg} 需要一个值`)
      index += 1
      if (arg === '--at') options.at = Number(value)
      else if (arg === '--file') options.file = value
      else if (arg === '--epoch') options.epoch = Number(value)
      else if (arg === '--host') options.host = value
      else if (arg === '--activity') options.activity = value
      else if (arg === '--snapshot') options.snapshotId = value
    } else if (arg.startsWith('-')) {
      throw new Error(`未知参数 ${arg}`)
    } else {
      rest.push(arg)
    }
  }
  if (rest.length > 0) {
    if (!COMMANDS[rest[0]]) throw new Error(`未知命令 ${rest[0]}（可用：${Object.keys(COMMANDS).join('、')}）`)
    options.command = rest[0]
    if (rest.length > 1) throw new Error(`多余参数 ${rest.slice(1).join(' ')}`)
  }
  if (options.at !== undefined && (!Number.isFinite(options.at) || options.at < 0)) {
    throw new Error('--at 必须是非负的演练分钟')
  }
  if (options.epoch !== undefined && !Number.isFinite(options.epoch)) {
    throw new Error('--epoch 必须是数值')
  }
  return options
}

async function main() {
  let options
  try {
    options = parseArgs(argv.slice(2))
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    exit(2)
  }

  let data
  try {
    data = JSON.parse(await readFile(options.file, 'utf8'))
  } catch (error) {
    process.stderr.write(`无法读取观测资料：${error.message}\n`)
    exit(1)
  }

  const command = COMMANDS[options.command]
  const args = { at: options.at }
  if (options.command === 'resume'
    && options.host && options.activity && options.epoch !== undefined && options.snapshotId) {
    args.host = options.host
    args.activity = options.activity
    args.epoch = options.epoch
    args.snapshotId = options.snapshotId
  }

  let result
  try {
    result = command.run(data, args)
  } catch (error) {
    process.stderr.write(`无法计算 ${command.label}：${error.message}\n`)
    exit(1)
  }

  if (options.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  } else if (options.command === 'inspect') {
    process.stdout.write(renderMarkdown(result))
  } else {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
  }
}

main()
