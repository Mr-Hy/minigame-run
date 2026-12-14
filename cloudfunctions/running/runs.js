'use strict'

const { performance } = require('node:perf_hooks')
const { measureRunTrack, runLand } = require('./track')
const { initialPoints, canAppendTail, preparePoints, discardPoints, readPoints } = require('./point-storage')
const { runPage, receiptPage, receiptSummary, readReceipt } = require('./run-page')
const { keyFor, pack, unpack, readRunResult, BLOCK_BYTES, BLOCK_BATCH } = require('./value-storage')
const { FIRST_DELAY_MS, createLandJobs } = require('./land-jobs')
const { measureProvinces, groupCityDistances, claimedProvinceUnits, addLand, addDistance, publishScores,
  AREA_UNITS, DISTANCE_UNITS, scoreKey } = require('./score-totals')
const { catalog } = require('./regions')
const { buildLossReports, publishLossReports, lossReports, lossReportBoundary } = require('./reports')
const { runStats, runHistory, runPeriod, historyMetrics } = require('./run-statistics')
const { achievements, recordShare, runPerformance, publishAchievements, publishLandAchievements } = require('./achievements')
const { queryLandIndex } = require('./land-index')
const { createMapView } = require('./map-view')
const { settleInBounds } = require('./land-settlement')
const { createTransfers, newHoldings, splitTransfers } = require('./land-transfers')
const { MAP_KEY } = require('./transfer-records')

const MAX_ATTEMPTS = 8

function fail(status, code, message) {
  const error = new Error(message)
  error.status = status
  error.code = code
  throw error
}

async function packResult(repo, result, previousRef, bytes) {
  const ref = await pack(repo, result, previousRef, bytes)
  if (ref.blocks) ref.value = ref.blocks.length > BLOCK_BATCH ? receiptSummary(result) : historyMetrics(result)
  return ref
}

function summary(run) {
  const endedAt = run.discarded_at ?? run.ended_at
  return {
    run_id: run.run_id, player_id: run.player_id,
    started_at: run.started_at, ended_at: endedAt,
    status: endedAt === null ? 'running' : 'finished',
    point_count: run.point_count ?? 0
  }
}

function owned(run, player) {
  if (!run || run.player_id !== player) fail(404, 'run_not_found', '找不到这场跑步')
  return run
}

function createRuns(repo, grid, options = {}) {
  const view = createMapView(repo, grid)
  const transfers = createTransfers(repo, publishHoldings, options.env)
  const landJobs = createLandJobs(repo, settleLand, options.inlineLandMs)

  function checkMap(map) {
    if (!map) return { revision: 0, next_id: 1, origin: grid.origin, viewRoot: null, viewRevision: 0, settlementRevision: 0 }
    if (map.origin.latitude !== grid.origin.latitude || map.origin.longitude !== grid.origin.longitude) {
      fail(409, 'origin_mismatch', '数据库已有公园坐标原点，请使用原来的经纬度')
    }
    return map
  }

  async function start(player, runId, startedAt, first) {
    const key = keyFor('r', runId)
    return repo.transaction(async tx => {
      const run = await tx.get(key)
      if (run) {
        if (run.player_id !== player || run.started_at !== startedAt) {
          fail(409, 'run_id_conflict', '跑步编号已使用，请为新跑步生成唯一编号')
        }
        return summary(run)
      }
      if (first.accuracy > 50 || first.timestamp < startedAt) {
        fail(400, 'invalid_start_point', '请取得精度误差不超过 50 米的起点再开始')
      }
      const existingMap = await tx.get(MAP_KEY)
      const map = checkMap(existingMap)
      const created = {
        revision: 1, run_id: runId, player_id: player, started_at: startedAt, ended_at: null,
        point_count: 1, points: initialPoints(first), result: null
      }
      if (!existingMap) await tx.set(MAP_KEY, map)
      await tx.set(key, created)
      return summary(created)
    })
  }

  async function changeRun(player, runId, batch, endedAt, readResult = readRunResult) {
    const key = keyFor('r', runId)
    const finishing = endedAt !== null
    const started = performance.now()
    const discardedResult = { recorded: false, run_id: runId, player_id: player }
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const run = owned(await repo.get(key), player)
      if (run.discarded_at != null || run.ended_at !== null) {
        if (!finishing) fail(409, 'run_finished', '这场跑步已结束，可查询首次结算结果')
        if (run.discarded_at != null) return run.result?.value ?? discardedResult
        return landJobs.pending(key) || readResult(repo, run.result)
      }
      if (finishing && endedAt < run.started_at) {
        fail(400, 'invalid_end_time', '结束时间早于开始时间')
      }
      if (!finishing && canAppendTail(run.points, batch)) {
        const count = run.point_count + batch.length
        if (await repo.appendTail(key, run.revision, count, batch)) return { ...summary(run), point_count: count }
        continue
      }
      let prepared, track
      try {
        prepared = await preparePoints(repo, key, run.points, batch)
        if (!finishing && prepared.ref === run.points) return summary(run)
        if (finishing) track = measureRunTrack(grid, run.started_at, endedAt, await prepared.all())
      } catch (error) {
        // A concurrent correction can retire a block between reading its manifest and loading it.
        if (error.code === 'storage_unavailable' && (await repo.get(key)).revision !== run.revision) continue
        throw error
      }
      if (track?.analysis.reasons.includes('distance_too_short')) {
        // Keep only a retry receipt. Finished-run queries select rows by ended_at.
        const receipt = track.analysis.pace_anomaly ? { ...discardedResult, pace_anomaly: true } : discardedResult
        const discarded = await repo.transaction(async tx => {
          if ((await tx.get(key)).revision !== run.revision) return false
          await discardPoints(tx, run.points)
          await tx.set(key, { revision: run.revision + 1, run_id: runId, player_id: player,
            started_at: run.started_at, discarded_at: endedAt, result: { value: receipt } })
          return true
        })
        if (discarded) return receipt
        continue
      }
      const nextRun = { ...run, revision: run.revision + 1, points: prepared.ref, point_count: prepared.count }
      const scores = new Map()
      let receipt
      if (finishing) {
        // The finish transaction needs no map read, geometry or ownership locks.
        // Its due time is also the durable handoff if this invocation disappears.
        receipt = { ...track.analysis, run_id: runId, player_id: player, started_at: run.started_at,
          ended_at: endedAt, outcomes: [], land_pending: true, reasons: ['land_pending'],
          reason_messages: ['跑步已记录，领地结果稍后可在跑步记录中查看'] }
        nextRun.ended_at = endedAt
        const { totals, progress } = measureProvinces(grid, track.paths[0], options.inlineProvinceMs ?? 400)
        nextRun.province_distances = totals || {}
        if (progress) {
          nextRun.province_progress = progress
          receipt.reason_messages = ['跑步已记录，省榜和领地结果稍后更新']
        }
        nextRun.province_area_units = {}
        nextRun.score_version = 1
        addDistance(scores, player, receipt.distance_m, nextRun.province_distances)
        nextRun.result = await packResult(repo, receipt)
      }
      const published = await repo.transaction(async tx => {
        if ((await tx.get(key)).revision !== run.revision) return false
        await prepared.save(tx)
        if (finishing) {
          nextRun.result.value.achievement_updates = await publishAchievements(tx, receipt, runPerformance(receipt, track))
          await publishScores(tx, scores, runId, endedAt)
          nextRun.land_due_at = Date.now() + FIRST_DELAY_MS
        }
        await tx.set(key, nextRun)
        return true
      })
      if (!published) continue
      if (!finishing) return summary(nextRun)
      receipt.achievement_updates = nextRun.result.value.achievement_updates
      if (nextRun.province_progress) return receipt
      return landJobs.finish(key, nextRun, track, receipt, started)
    }
    fail(503, 'write_conflict', '多人同时提交，请重试本次请求')
  }

  async function resumeProvinces(key, run, track) {
    const { totals, progress } = measureProvinces(grid, track.paths[0], options.backgroundProvinceMs ?? 8000, run.province_progress)
    return repo.transaction(async tx => {
      if ((await tx.get(key)).revision !== run.revision) return null
      const next = { ...run, revision: run.revision + 1 }
      if (progress) {
        next.province_progress = progress
        next.land_due_at = Date.now()
        delete next.land_attempts
      } else {
        // The national distance and running achievements were already published.
        const scores = new Map()
        addDistance(scores, run.player_id, 0, totals)
        await publishScores(tx, scores, run.run_id, run.ended_at)
        next.province_distances = totals
        delete next.province_progress
      }
      await tx.set(key, next)
      return next
    })
  }

  async function settleLand(key, run, track, receipt, check, onPublished) {
    const { player_id: player, run_id: runId, ended_at: endedAt } = run
    if (run.transfers) {
      const current = await repo.getMapView(MAP_KEY)
      if (current.transfer?.key === key) await transfers.drain(current, run)
      return readRunResult(repo, run.result)
    }
    if (!track) {
      const points = await readPoints(repo, run.points)
      track = measureRunTrack(grid, run.started_at, endedAt, points)
      receipt = await readRunResult(repo, run.result)
      if (run.province_progress) {
        run = await resumeProvinces(key, run, track)
        if (!run || run.province_progress) return receipt
      }
    }
    const { land_pending, achievement_updates: initial, ...metrics } = receipt
    const { regions, ...land } = runLand(grid, track, check)
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      check?.()
      const scores = new Map()
      let settlement, map
      if (regions.length) {
        map = checkMap(await repo.getMapView(MAP_KEY, true))
        check?.()
        if (map.transfer) {
          await transfers.drain(map, null, check)
          continue
        }
        if (map.revision && map.settlementRevision !== map.revision) fail(503, 'storage_unavailable', '地图结算索引尚未就绪')
        settlement = await settleInBounds(repo, grid, map, regions, player, metrics.pace_s_per_km, scores, pack, unpack, check)
      }
      check?.()
      const result = { ...metrics, ...land, outcomes: settlement?.outcomes || [] }
      const bytes = Buffer.from(JSON.stringify(result))
      const ref = await packResult(repo, result, run.result, bytes)
      const reports = buildLossReports(result, ref.blocks && { content: bytes, blocks: ref.blocks, blockSize: BLOCK_BYTES })
      const finished = { ...run, revision: run.revision + 1, result: ref, province_area_units: {} }
      delete finished.land_due_at
      delete finished.land_attempts
      // Only new coverage contributes to the run's provincial area.
      if (result.outcomes.some(row => row.outcome === 'claimed')) {
        for (const row of scores.values()) {
          if (row.board === 'province' && row.area_units > 0) finished.province_area_units[row.subject] = row.area_units
        }
      }
      const deferred = settlement && splitTransfers(settlement.holdings, scores, reports)
      const nextMap = settlement?.nextMap
      if (nextMap && map.last_transfer) nextMap.last_transfer = map.last_transfer
      check?.()
      const published = await repo.transaction(async tx => {
        const current = await tx.get(key)
        if (current.revision !== run.revision || current.land_due_at == null) return current
        if (map && checkMap(await tx.get(MAP_KEY)).revision !== map.revision) return false
        check?.()
        let updates = initial
        if (settlement) {
          const area = await publishHoldings(tx, player, settlement.holdings)
          const extra = await publishLandAchievements(tx, result, area)
          updates = { records: [...initial.records, ...extra.records], milestones: [...initial.milestones, ...extra.milestones] }
          const at = Date.now()
          await publishScores(tx, scores, runId, endedAt, at)
          // Deferred entries reference these same reports. Freeze the map
          // publication time before any batch or notice can read them.
          for (const report of reports) report.settled_at = at / 1000
          if (deferred) {
            nextMap.transfer = { key, offset: 0, at }
            nextMap.last_transfer = nextMap.revision
            finished.transfers = deferred
            finished.land_due_at = at + FIRST_DELAY_MS
          } else if (reports.length) await publishLossReports(tx, reports, nextMap.revision, options.env)
          if (nextMap) await tx.set(MAP_KEY, nextMap)
        }
        ref.value.achievement_updates = updates
        await tx.set(key, finished)
        return true
      })
      if (published === true) {
        const final = { ...result, achievement_updates: ref.value.achievement_updates }
        onPublished?.(final)
        if (deferred) await transfers.drain(nextMap, finished, check)
        return final
      }
      if (published) return readRunResult(repo, published.result)
      // Only a map change needs a new overlay. The frozen route stays the same.
    }
    fail(503, 'write_conflict', '地图已更新，稍后重试圈地')
  }

  async function get(player, runId, includePoints = true, cursor) {
    const key = keyFor('r', runId)
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const run = owned(includePoints ? await repo.get(key) : await repo.getRunResult(key), player)
      if (run.discarded_at != null) fail(404, 'run_not_found', '找不到这场跑步')
      try {
        return await runPage(repo, run, summary(run), includePoints, cursor)
      } catch (error) {
        if (error.code === 'storage_unavailable' && run.ended_at == null &&
            (await repo.get(key)).revision !== run.revision) continue
        throw error
      }
    }
    fail(503, 'write_conflict', '轨迹正在更新，请重试')
  }

  async function publishHoldings(tx, player, changes) {
    const owners = [...changes.keys()]
    if (player && !changes.has(player)) owners.push(player)
    owners.sort()
    let ownedArea = 0
    for (const owner of owners) {
      const key = keyFor('o', owner)
      const delta = changes.get(owner)
      const holdings = newHoldings(await tx.get(key), delta)
      if (delta && (delta.count || delta.area)) await tx.set(key, holdings)
      if (owner === player) ownedArea = holdings.area_m2
    }
    return ownedArea
  }

  async function territories(west, south, east, north, { snapshot, profileLookup, timing } = {}) {
    const bounds = { west, south, east, north }
    const map = checkMap(snapshot === undefined ? await repo.getMapView(MAP_KEY, true) : snapshot)
    if (map.revision > 0 && map.viewRevision !== map.revision) fail(503, 'storage_unavailable', '地图空间索引尚未就绪')
    return view(map, bounds, profileLookup, timing)
  }

  function playerSummary(player) {
    return transfers.forOwner(player, async entry => ({
      player_id: player, ...newHoldings(await repo.get(keyFor('o', player)), entry?.delta)
    }))
  }

  function leaderboard(metric, scope = 'national', periodKey, viewer) {
    return transfers.forBoard(metric, scope, periodKey, pending => repo.scoreBoard(metric, scope, periodKey, pending, viewer))
  }

  async function recordedProvinceDistances(run, meters, key) {
    if (run.province_distances) return run.province_distances
    if (run.city_distances) return groupCityDistances(run.city_distances)
    // Only old runs without a regional breakdown need the full GPS track.
    const points = run.points || (await repo.get(key)).points
    const fixes = grid.validFixes(run.started_at, run.ended_at, await readPoints(repo, points))
    const path = fixes.map(p => grid.toXY(p.latitude, p.longitude))
    const { totals: provinces } = measureProvinces(grid, path)
    let measured = 0
    for (let i = 1; i < path.length; i++) measured += grid.measureDistance(path[i - 1], path[i])
    for (const code of Object.keys(provinces)) provinces[code] *= meters / measured
    return provinces
  }

  async function shareStandings(player, runId) {
    const key = keyFor('r', runId)
    const run = owned(await repo.getRunShareSummary(key), player)
    if (run.ended_at == null || run.discarded_at != null) fail(404, 'run_not_found', '找不到这场跑步')
    let areas = run.province_area_units
    let result
    if (!areas) {
      const receipt = await repo.getRunResult(key)
      result = await readRunResult(repo, receipt.result)
      areas = claimedProvinceUnits(grid, result.outcomes || [])
    }
    const distances = await recordedProvinceDistances(run, result?.distance_m, key)
    async function national(metric) {
      const { entries } = await leaderboard(metric, 'national')
      const own = entries.find(row => row.subject === player)
      return own ? { rank: own.rank, value: own.value } : null
    }
    const provinces = []
    for (const { code, name } of catalog) {
      const area = areas[code] || 0
      const distance = Math.round((distances[code] || 0) * DISTANCE_UNITS)
      if (!area && !distance) continue
      provinces.push({ region_code: code, display_name: name, distance_m: distance / DISTANCE_UNITS, area_m2: area / AREA_UNITS })
    }
    async function withProvinceTotal(row) {
      const total = await repo.getScore(scoreKey('province', row.region_code))
      if (!total) return null
      return { ...row, total_distance_m: total.distance_units / DISTANCE_UNITS, total_area_m2: total.area_units / AREA_UNITS }
    }
    const [distance, area, totals] = await Promise.all([
      national('distance'), national('area'), Promise.all(provinces.map(withProvinceTotal))
    ])
    return { national: { distance, area }, provinces: totals.filter(Boolean),
      ...(run.province_progress && { province_pending: true }), ...(run.result?.value?.land_pending && { land_pending: true }) }
  }

  // Administrative initialization/verification only. Normal board reads use the score index.
  async function scoreBaseline() {
    const totals = new Map()
    const { viewRoot } = checkMap(await repo.getMapView(MAP_KEY))
    if (viewRoot) {
      const lands = await queryLandIndex(repo, viewRoot, [viewRoot.bbox], unpack)
      for (const land of lands) addLand(totals, grid, land, 1)
    }
    for await (const run of repo.finishedRuns(true)) {
      const { distance_m: meters } = await unpack(repo, run.result)
      if (!meters) continue
      const provinces = await recordedProvinceDistances(run, meters)
      addDistance(totals, run.player_id, meters, provinces)
    }
    return [...totals.values()]
  }

  return {
    start, get, territories, playerSummary, scoreBaseline, shareStandings,
    dispatchLandSettlements: landJobs.dispatch,
    achievements: player => achievements(repo, player),
    recordShare: player => recordShare(repo, player),
    runningSummary: player => runStats(repo, unpack, player),
    runStats: (player, event, now) => runStats(repo, unpack, player, runPeriod(event, now)),
    runHistory: (player, event, now) => runHistory(repo, unpack, player, runPeriod(event, now), event.bucket, event.cursor),
    lossReports: (player, cursor) => transfers.forOwner(player, (entry, revision) =>
      lossReports(repo, player, cursor, entry?.report, revision)),
    lossReportBoundary: (player, id, index) => transfers.forOwner(player, entry =>
      lossReportBoundary(repo, unpack, player, id, index, entry?.report)),
    leaderboard,
    append: (player, id, batch) => changeRun(player, id, batch, null),
    async finish(player, id, endedAt, batch = [], { paged = false } = {}) {
      const result = await changeRun(player, id, batch, endedAt, paged ? readReceipt : readRunResult)
      return paged ? receiptPage(result) : result
    }
  }
}

module.exports = { createRuns }
