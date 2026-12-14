'use strict'

const { createHash } = require('node:crypto')

// Each fix has four numeric fields. Five blocks fit in one 1 MiB query response.
const BLOCK_SIZE = 1024
const READ_BATCH = 5

function initialPoints(first) {
  return { blocks: [], tail: [first] }
}

// A strictly newer batch that cannot seal a block needs no merge or block writes.
function canAppendTail({ blocks, tail }, batch) {
  if (!batch.length || tail.length + batch.length >= BLOCK_SIZE) return false
  let last = tail.at(-1)?.timestamp ?? blocks.at(-1)?.last
  for (const point of batch) {
    if (point.timestamp <= last) return false
    last = point.timestamp
  }
  return true
}

function betterFix(a, b) {
  if (a.accuracy !== b.accuracy) return a.accuracy < b.accuracy
  if (a.latitude !== b.latitude) return a.latitude < b.latitude
  return a.longitude < b.longitude
}

function mergePoints(previous, batch) {
  const byTime = new Map(previous.map(p => [p.timestamp, p]))
  let changed = false
  for (const point of batch) {
    const current = byTime.get(point.timestamp)
    if (!current || betterFix(point, current)) {
      changed = true
      byTime.set(point.timestamp, point)
    }
  }
  return changed ? [...byTime.values()].sort((a, b) => a.timestamp - b.timestamp) : previous
}

async function loadBlocks(repo, blocks, cache) {
  const missing = blocks.filter(block => !cache.has(block.id))
  for (let i = 0; i < missing.length; i += READ_BATCH) {
    const group = missing.slice(i, i + READ_BATCH)
    const docs = await repo.getDocuments(group.map(block => block.id))
    for (const { id, count } of group) {
      const points = docs.get(id)?.points
      if (points?.length !== count) {
        // A concurrent correction may have replaced this revision's block.
        throw Object.assign(new Error('暂时无法读取完整的跑步轨迹'), { status: 503, code: 'storage_unavailable' })
      }
      cache.set(id, points)
    }
  }
}

async function readPoints(repo, ref, offset = 0, limit = Infinity, cache = new Map()) {
  if (limit <= 0) return []
  const end = offset + limit
  const selected = []
  let start = 0
  for (const block of ref.blocks) {
    if (start >= end) break
    if (start + block.count > offset) selected.push({ ...block, start })
    start += block.count
  }
  await loadBlocks(repo, selected, cache)
  const points = []
  for (const { id, start } of selected) {
    points.push(...cache.get(id).slice(Math.max(0, offset - start), end - start))
  }
  if (start < end) points.push(...ref.tail.slice(Math.max(0, offset - start), end - start))
  return points
}

// The block ending at "last" owns every timestamp after the preceding block,
// including gaps. Newer samples go straight to the inline tail without any I/O.
function blockIndex(blocks, timestamp) {
  let low = 0, high = blocks.length
  while (low < high) {
    const mid = Math.floor((low + high) / 2)
    if (blocks[mid].last < timestamp) low = mid + 1
    else high = mid
  }
  return low
}

async function preparePoints(repo, runKey, ref, batch) {
  const updates = new Map()
  for (const point of batch) {
    const index = blockIndex(ref.blocks, point.timestamp)
    if (!updates.has(index)) updates.set(index, [])
    updates.get(index).push(point)
  }
  const cache = new Map()
  await loadBlocks(repo, ref.blocks.filter((_, i) => updates.has(i)), cache)

  const blocks = [], writes = [], removed = new Set()
  let tail = ref.tail
  function seal(points) {
    const hash = createHash('sha256').update(runKey).update('\0').update(JSON.stringify(points))
    const id = 'q' + hash.digest('hex').slice(0, 31)
    blocks.push({ id, count: points.length, last: points[points.length - 1].timestamp })
    cache.set(id, points)
    if (!removed.delete(id)) writes.push(id)
  }

  for (const [i, block] of ref.blocks.entries()) {
    if (!updates.has(i)) {
      blocks.push(block)
      continue
    }
    const previous = cache.get(block.id)
    const merged = mergePoints(previous, updates.get(i))
    if (merged === previous) {
      blocks.push(block)
      continue
    }
    removed.add(block.id)
    // Split a corrected block evenly so one late fix cannot create a tiny fragment.
    const size = Math.ceil(merged.length / Math.ceil(merged.length / BLOCK_SIZE))
    for (let j = 0; j < merged.length; j += size) seal(merged.slice(j, j + size))
  }
  if (updates.has(ref.blocks.length)) {
    tail = mergePoints(ref.tail, updates.get(ref.blocks.length))
    if (tail.length >= BLOCK_SIZE) {
      let i = 0
      for (; i + BLOCK_SIZE <= tail.length; i += BLOCK_SIZE) seal(tail.slice(i, i + BLOCK_SIZE))
      tail = tail.slice(i)
    }
  }

  const next = tail !== ref.tail || writes.length ? { blocks, tail } : ref
  return {
    ref: next,
    count: blocks.reduce((sum, block) => sum + block.count, tail.length),
    all: () => readPoints(repo, next, 0, Infinity, cache),
    async save(tx) {
      for (const id of writes) await tx.set(id, { points: cache.get(id) })
      for (const id of removed) await tx.remove(id)
    }
  }
}

async function discardPoints(tx, ref) {
  for (const { id } of ref.blocks) await tx.remove(id)
}

module.exports = { initialPoints, canAppendTail, preparePoints, readPoints, discardPoints }
