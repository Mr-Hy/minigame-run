'use strict'

const { createHash } = require('node:crypto')

const INLINE_BYTES = 32 * 1024
const BLOCK_BYTES = 96 * 1024
const BLOCK_BATCH = 6

function keyFor(prefix, value) {
  return prefix + createHash('sha256').update(value).digest('hex').slice(0, 31)
}

// Large values are immutable blocks. Publish their references together in a
// short transaction, so failed/retried writes never expose a partial route/map.
async function pack(repo, value, previousRef, bytes = Buffer.from(JSON.stringify(value))) {
  if (bytes.length <= INLINE_BYTES) return { value }

  const reusable = new Set(previousRef?.blocks)
  const blocks = []
  let writes = []
  for (let i = 0; i < bytes.length; i += BLOCK_BYTES) {
    const block = bytes.subarray(i, i + BLOCK_BYTES)
    const id = keyFor('b', block)
    blocks.push(id)
    if (!reusable.has(id)) {
      writes.push(repo.set(id, { bytes: block.toString('base64') }))
      reusable.add(id)
      if (writes.length === BLOCK_BATCH) {
        await Promise.all(writes)
        writes = []
      }
    }
  }
  await Promise.all(writes)
  return { blocks }
}

async function readBlocks(repo, blocks) {
  const chunks = []
  for (let i = 0; i < blocks.length; i += BLOCK_BATCH) {
    // Six base64 blocks fit in a 1 MiB response. Reassemble in reference order.
    const keys = blocks.slice(i, i + BLOCK_BATCH)
    const records = await repo.getDocuments(keys)
    for (const key of keys) {
      const block = records.get(key)
      if (!block) throw Object.assign(new Error('暂时无法读取完整的跑步数据'), { status: 503, code: 'storage_unavailable' })
      chunks.push(Buffer.from(block.bytes, 'base64'))
    }
  }
  return Buffer.concat(chunks)
}

async function unpack(repo, ref) {
  if (!ref.blocks) return ref.value
  const content = await readBlocks(repo, ref.blocks)
  const slice = ref.byte_length == null ? content : content.subarray(ref.byte_offset, ref.byte_offset + ref.byte_length)
  return JSON.parse(slice.toString('utf8'))
}

async function readRunResult(repo, ref) {
  const result = await unpack(repo, ref)
  // Record changes are decided inside the transaction, after large result blocks have been staged.
  if (ref.blocks && ref.value?.achievement_updates) result.achievement_updates = ref.value.achievement_updates
  return result
}

module.exports = { keyFor, pack, unpack, readBlocks, readRunResult, BLOCK_BYTES, BLOCK_BATCH }
