'use strict'

const { performance } = require('node:perf_hooks')
const { scorePeriods, scoreKey, publishScores } = require('./score-totals')
const { publishLossReports } = require('./reports')
const { MAP_KEY } = require('./transfer-records')

const BATCH_SIZE = 6

function newHoldings(previous, delta) {
  const count = (previous?.territory_count || 0) + (delta?.count || 0)
  return { territory_count: count, area_m2: count ? (previous?.area_m2 || 0) + (delta?.area || 0) : 0 }
}

// Only the challenger can gain land. Publish that gain and the provincial
// coverage immediately. Each other owner has a single independent debit.
function splitTransfers(holdings, scores, reports) {
  if (reports.length <= BATCH_SIZE) return null
  const entries = []
  for (const report of reports) {
    const owner = report.recipient
    const id = scoreKey('national', owner)
    entries.push({ owner, report, delta: holdings.get(owner), units: scores.get(id)?.area_units || 0 })
    holdings.delete(owner)
    scores.delete(id)
  }
  return entries
}

function createTransfers(repo, publishHoldings, env) {
  // The map cursor and each batch's effects commit together. A second worker
  // may take over at any time, including after a lost commit response.
  async function drain(map, run, check) {
    const { key, at } = map.transfer
    const { revision } = map
    if (!run) run = await repo.get(key)
    if (!run.transfers) return
    let offset = map.transfer.offset
    while (offset < run.transfers.length) {
      check?.()
      const batch = run.transfers.slice(offset, offset + BATCH_SIZE)
      const changes = new Map(), scores = new Map()
      for (const { owner, delta, units } of batch) {
        changes.set(owner, delta)
        if (units) scores.set(scoreKey('national', owner),
          { board: 'national', subject: owner, area_units: units, distance_units: 0 })
      }
      const started = performance.now()
      const next = await repo.transaction(async tx => {
        const current = await tx.get(MAP_KEY)
        if (current.revision !== revision || current.transfer?.key !== key) return run.transfers.length
        if (current.transfer.offset !== offset) return current.transfer.offset
        await publishHoldings(tx, null, changes)
        await publishScores(tx, scores, run.run_id, run.ended_at, at)
        await publishLossReports(tx, batch.map(entry => entry.report), revision, env, at)
        const end = offset + batch.length
        if (end === run.transfers.length) {
          const finished = await tx.get(key)
          delete finished.transfers
          delete finished.land_due_at
          delete finished.land_attempts
          await tx.set(key, finished)
          delete current.transfer
        } else current.transfer.offset = end
        await tx.set(MAP_KEY, current)
        return end
      })
      const elapsed = Math.round(performance.now() - started)
      if (elapsed > 1000) console.warn('land_transfer_slow', revision, batch.length, elapsed)
      offset = next
    }
  }

  // While a large settlement is being materialized, reads include exactly the
  // not-yet-applied suffix. Retry if the cursor moved during the read.
  async function read(query, board = false) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const map = await repo.getMapView(MAP_KEY)
      let pending
      if (map?.transfer) {
        const { key, offset, at } = map.transfer
        const run = await repo.get(key)
        if (!run.transfers) continue
        const entries = run.transfers.slice(offset)
        pending = { entries, at, revision: map.revision, periods: Object.values(scorePeriods(run.ended_at)) }
      }
      const value = await query(pending)
      if (!pending && !board) return value
      const current = await repo.getMapView(MAP_KEY)
      if (current?.last_transfer === map?.last_transfer && current?.transfer?.offset === map?.transfer?.offset) return value
    }
    throw Object.assign(new Error('领地结算进度已更新，请重试'), { code: 'write_conflict', status: 503 })
  }

  function forOwner(player, query) {
    return read(pending => query(pending?.entries.find(row => row.owner === player), pending?.revision))
  }

  function forBoard(metric, scope, periodKey, query) {
    if (scope !== 'national' || metric !== 'area') return query()
    return read(pending => {
      if (!pending || (periodKey && !pending.periods.includes(periodKey))) return query()
      const losses = new Map(pending.entries.filter(row => row.units).map(row => [row.owner, row.units]))
      return query({ losses, at: pending.at })
    }, true)
  }

  return { drain, forOwner, forBoard }
}

module.exports = { newHoldings, splitTransfers, createTransfers }
