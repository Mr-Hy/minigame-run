'use strict'

const { createHash } = require('node:crypto')
const { performance } = require('node:perf_hooks')
const { catalog, getRegion } = require('./regions')

const AREA_UNITS = 100
const DISTANCE_UNITS = 1000
const NATIONAL_LIMIT = 500
const BEIJING_OFFSET_SECONDS = 8 * 60 * 60
const cityProvince = new Map(catalog.flatMap(province => province.cities.map(city => [city.code, province.code])))

function scorePeriods(unixSeconds) {
  const date = new Date((Math.floor(unixSeconds) + BEIJING_OFFSET_SECONDS) * 1000)
  const day = date.toISOString().split('T')[0]
  const daysSinceMonday = (date.getUTCDay() + 6) % 7
  date.setUTCDate(date.getUTCDate() - daysSinceMonday)
  const monday = date.toISOString().split('T')[0]
  return { day: 'day:' + day, week: 'week:' + monday, month: 'month:' + day.slice(0, -3) }
}

function periodBoard(scope, periodKey) {
  return periodKey === undefined ? scope : scope + ':' + periodKey
}

function scoreKey(board, subject) {
  const hash = createHash('sha256')
  let prefix = 't'
  if (board === 'national') prefix = 'p'
  else if (board === 'province') prefix = 's'
  else hash.update(board).update('\0')
  return prefix + hash.update(subject).digest('hex').slice(0, 31)
}

function addScore(changes, board, subject, area, distance) {
  if (!area && !distance) return
  const key = scoreKey(board, subject)
  if (!changes.has(key)) changes.set(key, { board, subject, area_units: 0, distance_units: 0 })
  const row = changes.get(key)
  row.area_units += area
  row.distance_units += distance
}

// At most the provinces touched by the track/land's bounding box need actual boundaries.
function candidateProvinces(grid, points) {
  let west = Infinity, east = -Infinity, south = Infinity, north = -Infinity
  for (const point of points) {
    const { longitude, latitude } = grid.toGeo(...point)
    west = Math.min(west, longitude)
    east = Math.max(east, longitude)
    south = Math.min(south, latitude)
    north = Math.max(north, latitude)
  }
  return catalog.filter(({ bbox }) => south <= bbox[3] && north >= bbox[1] &&
    (east - west > 180 || west <= bbox[2] && east >= bbox[0]))
}

// Repeated jumps across several provinces can cost more than the whole finish
// request. Resume at a segment boundary, retaining unrounded metres per province.
function measureProvinces(grid, points, budgetMs = Infinity, progress) {
  const deadline = performance.now() + budgetMs
  const totals = { ...progress?.totals }
  const candidates = candidateProvinces(grid, points)
  let offset = progress?.offset || 0
  for (let index = progress?.index || 0; index < candidates.length; index++) {
    const { code } = candidates[index]
    const province = getRegion('province', code)
    while (offset + 1 < points.length) {
      const end = Math.min(offset + 32, points.length - 1)
      const meters = province.trackDistance(grid, points.slice(offset, end + 1), totals[code])
      if (meters > 0) totals[code] = meters
      offset = end
      if (performance.now() >= deadline) return { progress: { index, offset, totals } }
    }
    offset = 0
  }
  return { totals }
}

function groupCityDistances(cities) {
  const provinces = {}
  for (const [city, meters] of Object.entries(cities)) {
    const code = cityProvince.get(city)
    if (code) provinces[code] = (provinces[code] || 0) + meters
  }
  return provinces
}

function provinceLandAreas(grid, land, check) {
  const totals = {}
  for (const province of candidateProvinces(grid, land.shape[0])) {
    check?.()
    const area = getRegion('province', province.code).landArea(grid, land)
    if (area > 0) totals[province.code] = area
  }
  return totals
}

function roundedAreas(areas) {
  const totals = {}
  for (const [code, area] of Object.entries(areas)) {
    const units = Math.round(area * AREA_UNITS)
    if (units) totals[code] = units
  }
  return totals
}

function provinceLandUnits(grid, land, check) {
  return roundedAreas(provinceLandAreas(grid, land, check))
}

function claimedProvinceUnits(grid, outcomes, check) {
  const totals = {}
  for (const { outcome, geometry, area_m2 } of outcomes) {
    if (outcome !== 'claimed' || geometry?.type !== 'Polygon' || !(area_m2 > 0)) continue
    check?.()
    const shape = geometry.coordinates.map(ring => grid.unwrapRoute(ring.map(([lng, lat]) => grid.toXY(lat, lng))))
    for (const [code, area] of Object.entries(provinceLandAreas(grid, { shape, area_m2 }, check))) {
      totals[code] = (totals[code] || 0) + area
    }
  }
  return roundedAreas(totals)
}

function landUnits(land) {
  return land.area_units ?? Math.round(land.area_m2 * AREA_UNITS)
}

function addLand(changes, grid, land, sign) {
  addScore(changes, 'national', land.owner, sign * landUnits(land), 0)
  const provinces = land.province_area_units || provinceLandUnits(grid, land)
  for (const [code, units] of Object.entries(provinces)) {
    addScore(changes, 'province', code, sign * units, 0)
  }
}

function addDistance(changes, player, meters, provinces) {
  addScore(changes, 'national', player, 0, Math.round(meters * DISTANCE_UNITS))
  for (const [code, distance] of Object.entries(provinces)) {
    addScore(changes, 'province', code, 0, Math.round(distance * DISTANCE_UNITS))
  }
}

async function publishScores(tx, changes, runId, endedAt, reachedAt = Date.now()) {
  const periods = Object.values(scorePeriods(endedAt))
  const rows = []
  for (const [id, delta] of changes) {
    if (!delta.area_units && !delta.distance_units) continue
    rows.push([id, delta])
    for (const period of periods) {
      const board = periodBoard(delta.board, period)
      rows.push([scoreKey(board, delta.subject), { ...delta, board }])
    }
  }
  // Acquire score documents in the same order across concurrent settlements.
  rows.sort(([a], [b]) => a.localeCompare(b))
  for (const [id, delta] of rows) {
    await tx.incrementScore(id, delta, runId, reachedAt)
  }
}

module.exports = {
  NATIONAL_LIMIT, landUnits, provinceLandAreas,
  scoreKey, scorePeriods, periodBoard, AREA_UNITS, DISTANCE_UNITS, measureProvinces, groupCityDistances, provinceLandUnits, claimedProvinceUnits,
  addLand, addDistance, publishScores
}
