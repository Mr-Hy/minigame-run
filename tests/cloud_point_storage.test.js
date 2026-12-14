const test = require('node:test')
const assert = require('node:assert/strict')
const { initialPoints, preparePoints, readPoints, discardPoints } = require('../cloudfunctions/running/point-storage')

function storage() {
  const docs = new Map(), reads = [], writes = [], removed = []
  return {
    docs, reads, writes, removed,
    async getDocuments(ids) {
      reads.push(...ids)
      return new Map(ids.map(id => [id, structuredClone(docs.get(id))]))
    },
    async set(id, value) { writes.push(id); docs.set(id, structuredClone(value)) },
    async remove(id) { removed.push(id); docs.delete(id) }
  }
}

function point(timestamp, accuracy = 5) {
  return { latitude: 31.23, longitude: 121.47, timestamp, accuracy }
}

async function start(repo, id, points) {
  const staged = await preparePoints(repo, id, initialPoints(points[0]), points.slice(1))
  await staged.save(repo)
  return staged.ref
}

test('顺序追加只更新尾部，按下标跨块分页只读取重叠的块', async () => {
  const repo = storage()
  const points = Array.from({ length: 7200 }, (_, i) => point(i))
  const ref = await start(repo, 'A', points)
  const written = repo.writes.length
  const append = await preparePoints(repo, 'A', ref, [point(7200)])
  await append.save(repo)
  assert.equal(append.count, 7201)
  assert.equal(repo.writes.length, written)
  assert.deepEqual(await readPoints(repo, append.ref, 7199, 5), [point(7199), point(7200)])
  assert.deepEqual(await readPoints(repo, append.ref, 8000, 1), [])
  assert.deepEqual(repo.reads, [])
  const offset = ref.blocks[0].count - 1
  assert.deepEqual(await readPoints(repo, append.ref, offset, 3), points.slice(offset, offset + 3))
  assert.deepEqual(repo.reads, ref.blocks.slice(0, 2).map(block => block.id))
})

test('乱序补点仅重写受影响的块，完赛读取复用已加载数据，过期快照报告可重试错误', async () => {
  const repo = storage()
  const points = Array.from({ length: 4200 }, (_, i) => point(i))
  const ref = await start(repo, 'A', points)
  const edge = ref.blocks[1].last
  const better = point(edge, 2)
  const extra = point(edge - 0.5)
  const batch = [{ ...better, latitude: 32 }, extra, { ...better, longitude: 122 }, better, point(edge)]
  const staged = await preparePoints(repo, 'A', ref, batch)
  assert.deepEqual(repo.reads, [ref.blocks[1].id])
  assert.equal(repo.docs.size, ref.blocks.length)
  points.splice(edge, 1, extra, better)
  assert.equal(staged.count, points.length)
  assert.deepEqual(await staged.all(), points)
  assert.deepEqual(repo.reads.slice().sort(), ref.blocks.map(block => block.id).sort())
  await staged.save(repo)
  assert.deepEqual(repo.removed, [ref.blocks[1].id])
  assert.equal(repo.docs.size, staged.ref.blocks.length)
  assert.deepEqual(await readPoints(repo, staged.ref), points)
  await assert.rejects(readPoints(repo, ref, edge, 1), { code: 'storage_unavailable', status: 503 })
  const duplicate = await preparePoints(repo, 'A', staged.ref, batch)
  assert.equal(duplicate.ref, staged.ref)
  const written = repo.writes.length
  await duplicate.save(repo)
  assert.equal(repo.writes.length, written)
})

test('两场相同轨迹各自持有独立块，舍弃一场不会删除另一场的数据', async () => {
  const repo = storage()
  const points = Array.from({ length: 2048 }, (_, i) => point(i))
  const a = await start(repo, 'A', points)
  const b = await start(repo, 'B', points)
  assert.equal(repo.docs.size, a.blocks.length + b.blocks.length)
  await discardPoints(repo, a)
  assert.equal(repo.docs.size, b.blocks.length)
  assert.deepEqual(await readPoints(repo, b), points)
  await discardPoints(repo, b)
  assert.equal(repo.docs.size, 0)
})
