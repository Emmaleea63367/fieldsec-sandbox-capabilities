import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'

test("共享宿主存在既有设备句柄与不同等级的保存内容", async () => {
  const input = await readFeed()
  assert.equal(input.workers['hall-a'].perHandle, false)
  assert.deepEqual(input.workgroups['hall-a'].sort(), ['coach', 'wall'])
  assert.ok(input.runtime.some(row => row[1] === 'open' && row.at(-1) === 'camera'))
  assert.notEqual(input.snapshotGrades['cam-state'], input.snapshotGrades['light-state'])
})
