'use strict'

const { bounds } = require('./geometry')
const { compareOrder, queryLandIndex, updateLandIndex, indexHead } = require('./land-index')
const { addLand, landUnits, AREA_UNITS, provinceLandAreas, claimedProvinceUnits } = require('./score-totals')

// Round cumulative shares, so a split into tiny parcels can neither create
// nor destroy score units. Keep the original square metres for display.
function apportion(pieces, units, assign) {
  const total = pieces.reduce((sum, piece) => sum + piece.area, 0)
  if (units == null) units = Math.round(total * AREA_UNITS)
  let area = 0, allocated = 0
  for (const piece of pieces) {
    area += piece.area
    const next = area === total ? units : Math.round(units * (area / total))
    assign(piece.land, next - allocated)
    allocated = next
  }
}

function assignLandUnits(grid, player, removed, created, outcomes, check) {
  // Only claims increase coverage. The map must carry the same integer
  // totals as the boards, including when a parcel crosses a province line.
  // Without a split or merge, the new parcels are exactly the claims.
  const provinces = removed.length ? claimedProvinceUnits(grid, outcomes, check) : null
  let claimed = 0
  for (const part of outcomes) {
    if (part.outcome === 'claimed') claimed += part.area_m2
  }
  let available = Math.round(claimed * AREA_UNITS)
  const previous = new Map()
  for (const land of removed) {
    available += landUnits(land)
    previous.set(land.owner, (previous.get(land.owner) || 0) + landUnits(land))
    for (const [code, units] of Object.entries(land.province_area_units)) {
      provinces[code] = (provinces[code] || 0) + units
    }
  }

  const byOwner = new Map(), byProvince = new Map()
  for (const land of created) {
    check?.()
    if (!byOwner.has(land.owner)) byOwner.set(land.owner, [])
    byOwner.get(land.owner).push({ land, area: land.area_m2 })
    land.province_area_units = {}
    for (const [code, area] of Object.entries(provinceLandAreas(grid, land, check))) {
      if (!byProvince.has(code)) byProvince.set(code, [])
      byProvince.get(code).push({ land, area })
    }
  }
  for (const [code, pieces] of byProvince) {
    apportion(pieces, provinces ? provinces[code] || 0 : null, (land, units) => {
      if (units) land.province_area_units[code] = units
    })
  }

  // Other owners can only lose area. Transfer exactly their debited
  // units to the runner, even if a cut lands between hundredths of a m².
  const assign = (land, units) => { land.area_units = units }
  for (const [owner, pieces] of byOwner) {
    if (owner === player) continue
    const remaining = pieces.reduce((sum, piece) => sum + piece.area, 0)
    const kept = Math.min(previous.get(owner), Math.round(remaining * AREA_UNITS))
    apportion(pieces, kept, assign)
    available -= kept
  }
  apportion(byOwner.get(player) || [], available, assign)
}

async function settleInBounds(repo, grid, map, regions, player, pace, scores, pack, unpack, check) {
  let lastUnmoved
  function rememberOrder(order) {
    if (!lastUnmoved || compareOrder(order, lastUnmoved) > 0) lastUnmoved = order
  }
  const branches = new Map(Object.entries(map.viewHead || {}))
  const lands = await queryLandIndex(repo, map.viewRoot, regions.map(bounds), unpack, ref => rememberOrder(ref.lastOrder), branches)
  // One clip per candidate can revisit both sets of edges. Defer expensive
  // overlays before entering synchronous clipping on the finish request.
  if (check) {
    const size = shape => shape.reduce((sum, ring) => sum + ring.length, 0)
    const edges = lands.reduce((sum, land) => sum + size(land.shape), 0)
    check(regions.reduce((sum, shape) => sum + size(shape) * (lands.length + 1) + edges, 0))
  }
  lands.sort((a, b) => compareOrder(a.settlementOrder, b.settlementOrder))
  const placements = new Map()
  let settled = lands
  const outcomes = []
  for (const region of regions) {
    check?.()
    const changes = new Map()
    const result = grid.settle(settled, player, pace, region, changes)
    settled = result.lands
    for (const outcome of result.outcomes) outcomes.push(outcome)
    // A parcel split by several regions still belongs to the same original index entry.
    for (const [land, source] of changes) {
      placements.set(land, placements.has(source) ? placements.get(source) : source)
    }
  }
  const retained = new Set(settled.filter(land => land.id != null))
  const removed = lands.filter(land => !retained.has(land))
  const moved = lands.filter(land => retained.has(land) && placements.has(land))
  for (const land of retained) {
    if (!placements.has(land)) rememberOrder(land.settlementOrder)
  }
  const holdings = new Map()
  // A same-pace defence can move a retained land to the end of the settlement
  // sequence. If these lands already form its suffix, the old map was unchanged.
  if (!removed.length && retained.size === settled.length &&
      (!moved.length || !lastUnmoved || compareOrder(moved[0].settlementOrder, lastUnmoved) > 0)) {
    return { outcomes, holdings }
  }

  function accountLand(land, sign) {
    const change = holdings.get(land.owner) || { count: 0, area: 0 }
    change.count += sign
    change.area += sign * land.area_m2
    holdings.set(land.owner, change)
    addLand(scores, grid, land, sign)
  }

  const revision = map.revision + 1
  let nextId = map.next_id
  const lastPiece = new Map()
  for (const land of settled) {
    const source = placements.get(land)
    if (source) lastPiece.set(source, land)
  }
  const added = [], created = []
  for (const [i, land] of settled.entries()) {
    if (!placements.has(land)) continue
    const source = placements.get(land)
    let order = [revision, i]
    if (source) {
      // Split pieces stay where their parent was scanned. The last piece can
      // reuse the parent's key because compareOrder puts descendants first.
      order = lastPiece.get(source) === land ? source.settlementOrder : [...source.settlementOrder, revision, i]
    }
    const updated = { ...land, settlementOrder: order }
    if (land.id == null) {
      updated.id = nextId++
      created.push(updated)
    }
    added.push(updated)
  }
  assignLandUnits(grid, player, removed, created, outcomes, check)
  for (const land of created) accountLand(land, 1)
  for (const land of removed) accountLand(land, -1)
  // Subtracting a split from its parent can leave a floating-point residue
  // that crosses a rounding boundary and falsely improves a personal record.
  if (holdings.has(player) && !outcomes.some(row => row.outcome === 'claimed' || row.outcome === 'captured')) {
    holdings.get(player).area = 0
  }
  check?.()
  const viewRoot = await updateLandIndex(repo, map.viewRoot, [...removed, ...moved], added, pack, branches)
  const nextMap = { origin: map.origin, next_id: nextId, revision, viewRevision: revision, settlementRevision: revision,
    viewRoot, viewHead: indexHead(viewRoot, branches) }
  return { outcomes, holdings, nextMap }
}

module.exports = { settleInBounds }
