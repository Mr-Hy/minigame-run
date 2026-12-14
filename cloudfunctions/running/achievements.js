'use strict'

const { createHash } = require('node:crypto')
const { AREA_UNITS, DISTANCE_UNITS, scorePeriods } = require('./score-totals')

const THRESHOLDS = {
  total_distance: [10000, 50000, 100000, 500000],
  running_days: [3, 7, 30, 100],
  total_gain: [10000, 50000, 200000, 1000000],
  capture_runs: [1, 5, 20, 100],
  first_share: [1]
}

function achievementKey(player, week = '') {
  return 'h' + createHash('sha256').update(player).update('\0').update(week).digest('hex').slice(0, 31)
}

function emptyState() {
  return {
    records: { longest_distance: null, fastest_1k: null, fastest_5k: null, largest_gain: null,
      largest_capture: null, best_week: null, peak_area: null },
    totals: { total_distance: 0, running_days: 0, total_gain: 0, capture_runs: 0, first_share: 0 }
  }
}

async function achievements(repo, player) {
  const state = await repo.get(achievementKey(player)) || emptyState()
  const milestones = {}
  for (const [key, thresholds] of Object.entries(THRESHOLDS)) {
    milestones[key] = { value: state.totals[key] ?? 0, thresholds }
  }
  return { records: state.records, milestones }
}

function recordShare(repo, player) {
  const key = achievementKey(player)
  return repo.transaction(async tx => {
    const state = await tx.get(key) || emptyState()
    if (state.totals.first_share) return { unlocked: false }
    state.totals.first_share = 1
    await tx.set(key, state)
    return { unlocked: true }
  })
}

function rounded(value, scale) {
  return Math.round(value * scale) / scale
}

function runPerformance(result, track) {
  return { longest_distance: rounded(result.distance_m, DISTANCE_UNITS),
    fastest_1k: track.fastest_1k, fastest_5k: track.fastest_5k }
}

function updateAchievements(state, { run_id, ended_at }, performance, totals) {
  const updates = { records: [], milestones: [] }
  for (const [key, value] of Object.entries(performance)) {
    if (!(value > 0)) continue
    const previous = state.records[key]?.value ?? null
    const timed = key === 'fastest_1k' || key === 'fastest_5k'
    if (previous !== null && (timed ? value >= previous : value <= previous)) continue
    state.records[key] = { value, ended_at, run_id }
    updates.records.push({ key, value, previous })
  }

  for (const [key, value] of Object.entries(totals)) {
    for (const threshold of THRESHOLDS[key]) {
      if (state.totals[key] < threshold && value >= threshold) updates.milestones.push({ key, threshold })
    }
    state.totals[key] = value
  }
  return updates
}

async function publishAchievements(tx, result, performance) {
  const { player_id, ended_at } = result
  const distance = performance.longest_distance
  if (distance <= 0) return { records: [], milestones: [] }

  const { week, day } = scorePeriods(ended_at)
  const stateKey = achievementKey(player_id)
  const weekKey = achievementKey(player_id, week)
  const state = await tx.get(stateKey) || emptyState()
  // Each week has at most seven dates. Offline submissions can revisit any earlier week.
  const weekly = await tx.get(weekKey) || { distance_m: 0, days: [] }
  const newDay = !weekly.days.includes(day)
  if (newDay) weekly.days.push(day)
  weekly.distance_m = rounded(weekly.distance_m + distance, DISTANCE_UNITS)

  const updates = updateAchievements(state, result, { ...performance, best_week: weekly.distance_m }, {
    total_distance: rounded(state.totals.total_distance + distance, DISTANCE_UNITS),
    running_days: state.totals.running_days + Number(newDay)
  })
  await tx.set(weekKey, weekly)
  await tx.set(stateKey, state)
  return updates
}

async function publishLandAchievements(tx, result, ownedArea) {
  let claimed = 0, captured = 0
  for (const part of result.outcomes) {
    if (part.outcome === 'claimed') claimed += part.area_m2
    if (part.outcome === 'captured') captured += part.area_m2
  }
  const gain = rounded(claimed + captured, AREA_UNITS)
  const capture = rounded(captured, AREA_UNITS)
  const capturedThisRun = captured > 0
  const peak = rounded(ownedArea, AREA_UNITS)
  if (!gain && !peak && !capturedThisRun) return { records: [], milestones: [] }

  // A delayed claim may finish after other runs have updated this player's records.
  const stateKey = achievementKey(result.player_id)
  const state = await tx.get(stateKey) || emptyState()
  const updates = updateAchievements(state, result, {
    largest_gain: gain, largest_capture: capture, peak_area: peak
  }, {
    total_gain: rounded(state.totals.total_gain + gain, AREA_UNITS),
    capture_runs: state.totals.capture_runs + Number(capturedThisRun)
  })
  if (gain || capturedThisRun || updates.records.length) await tx.set(stateKey, state)
  return updates
}

module.exports = { achievements, recordShare, runPerformance, publishAchievements, publishLandAchievements }
