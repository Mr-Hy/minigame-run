'use strict'

const jsts = require('jsts')
const { enclosedRegions, traceRegions } = require('./outline')
const { bounds } = require('./geometry')

const reader = new jsts.io.GeoJSONReader()
const MAX_DRIFT_RADIUS_M = 3

function confirmed(grid, { shape, boundary }, check) {
  check?.()
  const [left, bottom, right, top] = bounds(shape)
  const scale = grid.localScale((bottom + top) / 2)
  const width = Math.min((right - left) * scale, top - bottom)
  let best = Infinity, worst = 0
  for (const { radius } of boundary) {
    best = Math.min(best, radius)
    worst = Math.max(worst, radius)
  }
  if (width <= 2 * best) return false
  if (!worst) return true
  const toMeters = ([x, y]) => [(x - left) * scale, y - bottom]
  const polygon = reader.read({ type: 'Polygon', coordinates: shape.map(ring => ring.map(toMeters)) })
  if (width > 2 * worst) {
    if (!polygon.getInteriorPoint().isWithinDistance(polygon.getBoundary(), worst)) return true
    // The interior point can miss a wider lobe in a concave parcel.
    if (!polygon.buffer(-worst).isEmpty()) return true
  }
  if (best === worst) return false

  // First remove the common uncertainty band. Only the less accurate
  // portions of the actual outline need any extra clearance.
  let interior = best ? polygon.buffer(-best) : polygon
  if (interior.isEmpty()) return false
  const bands = new Map()
  for (let i = 0; i < boundary.length; i++) {
    const { point, radius } = boundary[i]
    if (radius === best) continue
    const next = boundary[(i + 1) % boundary.length].point
    if (!bands.has(radius)) bands.set(radius, [])
    bands.get(radius).push([toMeters(point), toMeters(next)])
  }
  for (const [radius, coordinates] of bands) {
    check?.()
    const lines = reader.read({ type: 'MultiLineString', coordinates })
    interior = interior.difference(lines.buffer(radius))
    if (interior.isEmpty()) return false
  }
  return true
}

function runRegions(grid, route, fixes, closed, check) {
  const radii = fixes.map(p => Math.min(MAX_DRIFT_RADIUS_M, p.accuracy))
  if (closed) radii.push(radii[0])
  const candidates = traceRegions(closed ? [...route, route[0]] : route, check, radii)
  const regions = candidates.filter(region => confirmed(grid, region, check))
    .flatMap(({ shape }) => grid.splitAtWrap(shape))
  return { regions, uncertain: candidates.length > 0 && !regions.length }
}

module.exports = { enclosedRegions, runRegions }
