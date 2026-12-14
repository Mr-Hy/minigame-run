'use strict'

const MAP_KEY = 'park-map'

async function pendingLoss(db, player) {
  const map = await db.get(MAP_KEY)
  if (!map?.transfer) return null
  const { key, offset, at } = map.transfer
  const run = await db.get(key)
  const entry = run?.transfers?.find((row, i) => i >= offset && row.owner === player)
  return entry ? { report: entry.report, at } : null
}

module.exports = { pendingLoss, MAP_KEY }
