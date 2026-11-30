'use strict'

const jsts = require('jsts')
const clip = require('polygon-clipping')
const { bounds } = require('./geometry')

const reader = new jsts.io.GeoJSONReader()
const writer = new jsts.io.GeoJSONWriter()
const MAX_DRIFT_RADIUS_M = 3
// The stored grid rounds positions to one micrometre. Allow for rounding at intersections.
const EDGE_MATCH_M = 1e-5

function enclosedRegions(route) {
  const coordinates = route.filter(([x, y], i) =>
    i === 0 || x !== route[i - 1][0] || y !== route[i - 1][1])
  if (coordinates.length < 4) return []

  // Node intersections and dissolve retraced edges before finding bounded faces.
  // A LineString preserves open ends. Polygonizer discards dangling and bridge edges.
  const line = reader.read({ type: 'LineString', coordinates })
  const polygonizer = new jsts.operation.polygonize.Polygonizer()
  polygonizer.add(jsts.operation.union.UnaryUnionOp.union(line))

  const faces = polygonizer.getPolygons().toArray().map(face => writer.write(face).coordinates)
  return faces.length ? clip.union(faces) : []
}

function preciseLegs(route, radii, closed, worst) {
  const tree = new jsts.index.strtree.STRtree()
  const end = closed ? route.length : route.length - 1
  for (let i = 0; i < end; i++) {
    const j = (i + 1) % route.length
    const a = route[i], b = route[j]
    const radius = Math.max(radii[i], radii[j])
    if (radius === worst || (a[0] === b[0] && a[1] === b[1])) continue
    tree.insert(new jsts.geom.Envelope(a[0], b[0], a[1], b[1]), { a, b, radius })
  }
  return tree
}

function confirmedRegions(grid, regions, route, fixes, closed) {
  if (!regions.length) return regions
  const radii = fixes.map(p => Math.min(MAX_DRIFT_RADIUS_M, p.accuracy))
  const best = radii.reduce((a, b) => Math.min(a, b))
  const worst = radii.reduce((a, b) => Math.max(a, b))
  let legs
  return regions.filter(shape => {
    const [left, bottom, right, top] = bounds(shape)
    const scale = grid.localScale((bottom + top) / 2)
    const width = Math.min((right - left) * scale, top - bottom)
    if (width <= 2 * best) return false
    const toMeters = ([x, y]) => [(x - left) * scale, y - bottom]
    const polygon = reader.read({ type: 'Polygon', coordinates: shape.map(ring => ring.map(toMeters)) })
    function hasInterior(radius) {
      if (width <= 2 * radius) return false
      if (!radius || !polygon.getInteriorPoint().isWithinDistance(polygon.getBoundary(), radius)) return true
      // The interior point can miss a wider lobe in a concave parcel.
      return !polygon.buffer(-radius).isEmpty()
    }
    if (hasInterior(worst)) return true
    if (best === worst || !hasInterior(best)) return false
    // With mixed GPS accuracy a narrow loop can still be confirmed if more precise
    // observations cover its whole boundary, even where a noisier pass retraced it.
    if (!legs) legs = preciseLegs(route, radii, closed, worst)
    const box = new jsts.geom.Envelope(left, right, bottom, top)
    box.expandBy(EDGE_MATCH_M / scale, EDGE_MATCH_M)
    const nearby = legs.query(box).toArray().sort((a, b) => a.radius - b.radius)
    let lo = 0, hi = nearby.length
    while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2)
      if (hasInterior(nearby[mid].radius)) lo = mid + 1
      else hi = mid
    }
    if (!lo) return false
    const lines = nearby.slice(0, lo).map(({ a, b }) => [toMeters(a), toMeters(b)])
    const observed = reader.read({ type: 'MultiLineString', coordinates: lines })
    return observed.buffer(EDGE_MATCH_M).covers(polygon.getBoundary())
  })
}

module.exports = { enclosedRegions, confirmedRegions }
