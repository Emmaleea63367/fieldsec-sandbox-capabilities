import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFeed } from '../tools/read-feed.mjs'

test("共享宿主存在既有设备句柄与不同等级的保存内容", async () => {
  const input = await readFeed()
  assert.equal(input.workers['hall-a'].perHandle, false)
  assert.deepEqual(input.workgroups['hall-a'].sort(), ['coach', 'wall'])
  assert.ok(input.runtime.some(row => row[1] === 'open' && row.at(-1) === 'camera'))
  assert.notEqual(input.snapshotGrades['cam-state'], input.snapshotGrades['light-state'])
  const group = input.runtime.find(row => row[1] === 'group-observation')
  assert.deepEqual(group[4].map(([activity]) => activity).sort(), [...input.workgroups[group[2]]].sort())
  const resumes = input.runtime.filter(row => row[1] === 'resume')
  assert.equal(resumes[0][4], resumes[1][4])
  assert.notEqual(input.snapshotGrades[resumes[0][5]], input.snapshotGrades[resumes[1][5]])
})
