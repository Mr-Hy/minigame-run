'use strict'

const { readPoints } = require('./point-storage')
const { readBlocks, readRunResult, BLOCK_BYTES, BLOCK_BATCH } = require('./value-storage')

// Leave room for the function envelope and cursor even with a full page.
const PAGE_BYTES = 880 * 1024
const RESULT_BYTES = BLOCK_BATCH * BLOCK_BYTES
const MAX_POINTS = 8192

function cursorFor(id, version, offset, kind) {
  return Buffer.from(JSON.stringify([id, version, offset, kind])).toString('base64')
}

function invalidCursor() {
  throw Object.assign(new Error('跑步数据已变化或分页参数无效，请重新读取'), { code: 'invalid_cursor', status: 400 })
}

function decodeCursor(id, cursor) {
  if (typeof cursor !== 'string' || cursor.length > 256) invalidCursor()
  let values
  try {
    values = JSON.parse(Buffer.from(cursor, 'base64').toString('utf8'))
  } catch { invalidCursor() }
  if (!Array.isArray(values) || values.length !== 4 || values[0] !== id ||
      !Number.isSafeInteger(values[2]) || values[2] < 0 || !['points', 'result'].includes(values[3])) invalidCursor()
  return values
}

// Very detailed boundaries or kilometre marks can exceed the response limit
// even without GPS samples. Keep the receipt and expose the complete JSON separately.
function receiptPage(result) {
  // Achievements are added after the immutable JSON has been packed.
  if (Buffer.byteLength(JSON.stringify({ ...result, achievement_updates: undefined })) <= RESULT_BYTES) return result
  return receiptSummary(result)
}

function receiptSummary(result) {
  const { outcomes, kilometer_marks, ...summary } = result
  return { ...summary, result_cursor: cursorFor(result.run_id, !!result.land_pending, 0, 'result') }
}

function readReceipt(repo, ref) {
  return ref.value?.result_cursor ? ref.value : readRunResult(repo, ref)
}

async function runPage(repo, run, summary, includePoints, cursor) {
  const version = run.ended_at == null ? run.revision : 'finished'
  const [, expected, offset, kind] = cursor == null ? [null, version, 0, 'points'] : decodeCursor(run.run_id, cursor)
  if (kind === 'result') {
    const ref = run.result
    if (!ref?.value?.result_cursor || expected !== !!ref.value.land_pending ||
        offset >= ref.blocks.length || offset % BLOCK_BATCH) invalidCursor()
    const end = offset + BLOCK_BATCH
    let bytes = await readBlocks(repo, ref.blocks.slice(offset, end))
    if (end >= ref.blocks.length) {
      // The stored object ends with '}'. Append the fields decided in the
      // publishing transaction without reloading the rest of the document.
      const updates = JSON.stringify(ref.value.achievement_updates)
      bytes = Buffer.concat([bytes.subarray(0, -1), Buffer.from(',"achievement_updates":' + updates + '}')])
    }
    return { run_id: run.run_id, result_chunk: bytes.toString('base64'),
      next_cursor: end < ref.blocks.length ? cursorFor(run.run_id, expected, end, kind) : null }
  }
  if (expected !== version || (cursor != null && (!includePoints || !offset || offset >= run.point_count))) invalidCursor()
  const page = { ...summary }
  if (!offset) {
    page.result = null
    if (run.result) page.result = await readReceipt(repo, run.result)
  }
  if (!includePoints) return page

  const points = await readPoints(repo, run.points, offset, MAX_POINTS)
  let available = PAGE_BYTES - Buffer.byteLength(JSON.stringify(page)) - 512
  page.points = []
  for (const point of points) {
    available -= Buffer.byteLength(JSON.stringify(point)) + 1
    if (available < 0) break
    page.points.push(point)
  }
  const next = offset + page.points.length
  if (next < run.point_count) page.next_cursor = cursorFor(run.run_id, version, next, kind)
  else if (offset) page.next_cursor = null
  return page
}

module.exports = { runPage, receiptPage, receiptSummary, readReceipt }
