const clip = require('polygon-clipping')

const METERS_PER_DEGREE = Math.PI / 180 * 6371008.8
const LATITUDE_BAND_M = METERS_PER_DEGREE / 100
const MICRONS_PER_METER = 1e6
const EPSILON_M = 1 / MICRONS_PER_METER
const PACE_ANOMALY_THRESHOLD_M_PER_S = 5
const reasonMessages = {
  no_valid_points: '跑步期间没有精度误差在 50 米以内的定位点',
  finish_too_far: '终点距起点超过 30 米',
  distance_too_short: '有效轨迹不足 300 米',
  degenerate_loop: '轨迹折返或重叠，无法围出单一区域',
  self_intersection: '轨迹与自身相交'
}

function longitude(value) {
  return Math.abs(value) <= 180 ? value : ((value + 180) % 360 + 360) % 360 - 180
}

function distance(a, b) {
  return Math.hypot(b[0] - a[0], b[1] - a[1])
}

function orientation(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
}

function crosses(a, b, c, d) {
  for (const axis of [0, 1]) {
    if (Math.max(a[axis], b[axis]) < Math.min(c[axis], d[axis]) ||
        Math.max(c[axis], d[axis]) < Math.min(a[axis], b[axis])) return false
  }
  return Math.sign(orientation(a, b, c)) * Math.sign(orientation(a, b, d)) <= 0 &&
    Math.sign(orientation(c, d, a)) * Math.sign(orientation(c, d, b)) <= 0
}

function ringArea(ring) {
  let twice = 0
  for (let i = 2; i < ring.length; i++) twice += orientation(ring[0], ring[i - 1], ring[i])
  return Math.abs(twice) / 2
}

function area(shape) {
  return shape.reduce((sum, ring, i) => sum + (i === 0 ? 1 : -1) * ringArea(ring), 0)
}

// Integrate x dy along each edge, splitting the trapezoid at the same
// latitude bands as localScale. Interior edges then cancel even after a cut.
function scaledRingArea(grid, ring) {
  const origin = ring[0][0]
  let sum = 0
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i - 1], b = ring[i]
    if (a[1] === b[1]) continue
    const rising = a[1] < b[1]
    const low = rising ? a : b, high = rising ? b : a
    let x = low[0] - origin, y = low[1]
    for (let band = Math.round(y / LATITUDE_BAND_M); y < high[1]; band++) {
      const end = Math.min(high[1], (band + 0.5) * LATITUDE_BAND_M)
      if (end <= y) continue
      const next = end === high[1] ? high[0] - origin
        : low[0] - origin + (high[0] - low[0]) * ((end - low[1]) / (high[1] - low[1]))
      sum += (rising ? 1 : -1) * (x + next) * (end - y) * grid.localScale(band * LATITUDE_BAND_M)
      x = next
      y = end
    }
  }
  return Math.abs(sum) / 2
}

function mapCoordinates(points, convert) {
  return points.map(value => Array.isArray(value) ? mapCoordinates(value, convert) : convert(value))
}

function microns(meters) {
  return Math.round(meters * MICRONS_PER_METER)
}

// A cut can lie a few floating-point steps off the original sloping edge.
// Bound roundoff in the determinant and reuse the same vertex on both sides.
function onSharedEdge(a, b, p) {
  const x = Math.max(Math.abs(a[0]), Math.abs(b[0]))
  const y = Math.max(Math.abs(a[1]), Math.abs(b[1]))
  const error = x * Math.abs(b[1] - a[1]) + y * Math.abs(b[0] - a[0])
  if (Math.abs(orientation(a, b, p)) > 8 * Number.EPSILON * error) return false

  // Original GPS vertices allow an exact test even far from the origin.
  // Only interpolated cuts need the roundoff allowance above.
  const coords = [...a, ...b, ...p]
  const units = coords.map(microns)
  if (units.some((v, i) => v / MICRONS_PER_METER !== coords[i])) return true
  const [ax, ay, bx, by, px, py] = units.map(BigInt)
  return (bx - ax) * (py - ay) === (by - ay) * (px - ax)
}

function alignSharedEdges(parts) {
  if (parts.length < 2) return
  const vertices = []
  for (const part of parts) {
    for (const ring of part.shape) {
      for (let i = 1; i < ring.length; i++) vertices.push({ part, point: ring[i] })
    }
  }
  const sorted = []
  function cutsAlong(part, a, b) {
    // Horizontal and vertical edges already share an exact coordinate.
    if (a[0] === b[0] || a[1] === b[1]) return
    // Search the shorter span so a long, almost horizontal edge does not
    // scan the whole route. Build each sorted index only if needed.
    const k = Math.abs(a[0] - b[0]) < Math.abs(a[1] - b[1]) ? 0 : 1
    const other = 1 - k
    if (!sorted[k]) sorted[k] = vertices.slice().sort((u, v) =>
      u.point[k] - v.point[k] || u.point[other] - v.point[other])
    const index = sorted[k]
    const start = Math.min(a[k], b[k]), end = Math.max(a[k], b[k])
    const low = Math.min(a[other], b[other]), high = Math.max(a[other], b[other])
    let lo = 0, hi = index.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (index[mid].point[k] <= start) lo = mid + 1
      else hi = mid
    }
    let cuts
    for (let i = lo; i < index.length; i++) {
      const { part: source, point: p } = index[i]
      if (p[k] >= end) break
      if (source === part || p[other] <= low || p[other] >= high || !onSharedEdge(a, b, p)) continue
      if (!cuts) cuts = []
      const last = cuts[cuts.length - 1]
      if (!last || last[0] !== p[0] || last[1] !== p[1]) cuts.push(p)
    }
    return a[k] < b[k] ? cuts : cuts?.reverse()
  }

  // Copy only rings that need splits. The map index hashes the original lands.
  for (const part of parts) {
    part.shape = part.shape.map(ring => {
      let result
      for (let i = 1; i < ring.length; i++) {
        const cuts = cutsAlong(part, ring[i - 1], ring[i])
        if (cuts) {
          if (!result) result = ring.slice(0, i)
          for (const p of cuts) result.push(p)
        }
        if (result) result.push(ring[i])
      }
      return result || ring
    })
  }
}

function clipShapes(operation, ...shapes) {
  try {
    return operation(...shapes)
  } catch (error) {
    // A shared edge split by previous claims can yield two almost identical
    // intersections. Retry once with integer inputs on the GPS grid.
    if (!/^Unable to (complete output ring|find segment #)/.test(error.message)) throw error
    const scaled = mapCoordinates(shapes, microns)
    return mapCoordinates(operation(...scaled), value => value / MICRONS_PER_METER)
  }
}

// Each clipping result already consists of disjoint, normalized polygons.
function mergeClipResults(groups) {
  if (groups.length < 2) return groups[0] || []
  return clipShapes(clip.union, groups.flat())
}

function bounds(shape) {
  let left = Infinity, bottom = Infinity, right = -Infinity, top = -Infinity
  for (const [x, y] of shape[0]) {
    left = Math.min(left, x)
    bottom = Math.min(bottom, y)
    right = Math.max(right, x)
    top = Math.max(top, y)
  }
  return [left, bottom, right, top]
}

function rectangle(left, bottom, right, top) {
  return [[[left, bottom], [right, bottom], [right, top], [left, top], [left, bottom]]]
}

// Only for intersection: a chain strictly beyond one side of the other
// polygon's box can be replaced by its chord. Both lie in the same open
// half-plane, so neither crossings nor winding inside the box change.
function forIntersection(shape, [left, bottom, right, top]) {
  function outside([x, y]) {
    return (x < left ? 1 : x > right ? 2 : 0) | (y < bottom ? 4 : y > top ? 8 : 0)
  }
  return shape.map(ring => {
    if (ring.length < 32) return ring
    const kept = [ring[0]]
    let side = outside(ring[0])
    let previous = outside(ring[1])
    for (let i = 2; i < ring.length; i++) {
      const current = outside(ring[i])
      side &= previous
      if (!(side & current)) {
        kept.push(ring[i - 1])
        side = previous
      }
      previous = current
    }
    kept.push(ring[ring.length - 1])
    return kept.length >= 4 ? kept : ring
  })
}

// Collect intersections with a horizontal scanline. Its interior spans are
// consecutive pairs under the even-odd rule, including for polygons with holes.
function crossings(shape, y) {
  const xs = []
  for (const ring of shape) {
    for (let i = 1; i < ring.length; i++) {
      const [a, b] = [ring[i - 1], ring[i]]
      if ((a[1] > y) !== (b[1] > y)) xs.push(a[0] + (y - a[1]) * (b[0] - a[0]) / (b[1] - a[1]))
    }
  }
  return xs.sort((a, b) => a - b)
}

function insidePoint(shape) {
  const [, bottom, , top] = bounds(shape)
  const mid = (bottom + top) / 2
  let low = bottom, high = top
  for (const ring of shape) {
    for (const [, y] of ring) {
      if (y <= mid) low = Math.max(low, y)
      else high = Math.min(high, y)
    }
  }
  const y = (low + high) / 2
  const xs = crossings(shape, y)
  let widest = 0
  for (let i = 2; i + 1 < xs.length; i += 2) {
    if (xs[i + 1] - xs[i] > xs[widest + 1] - xs[widest]) widest = i
  }
  return [(xs[widest] + xs[widest + 1]) / 2, y]
}

function withoutHoles(shape) {
  const pieces = []
  const pending = [shape]
  while (pending.length) {
    const piece = pending.pop()
    if (piece.length === 1) {
      pieces.push(piece[0])
      continue
    }
    const [left, bottom, right, top] = bounds(piece)
    const cut = insidePoint([piece[1]])[1]
    for (const slab of [rectangle(left, bottom, right, cut), rectangle(left, cut, right, top)]) {
      for (const polygon of clipShapes(clip.intersection, piece, slab)) pending.push(polygon)
    }
  }
  return pieces
}

function loopProblem(ring) {
  const n = ring.length - 1
  if (n < 3) return 'degenerate_loop'
  const segments = []
  for (let i = 0; i < n; i++) {
    const a = ring[(i + n - 1) % n], b = ring[i], c = ring[i + 1]
    const dot = (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1])
    if (dot < 0 && Math.abs(orientation(a, b, c)) <= EPSILON_M * distance(a, b)) return 'degenerate_loop'
    segments.push({ a: b, b: c, i, left: Math.min(b[0], c[0]), right: Math.max(b[0], c[0]) })
  }
  segments.sort((a, b) => a.left - b.left)
  let active = []
  for (const segment of segments) {
    active = active.filter(other => other.right >= segment.left)
    for (const other of active) {
      const separation = Math.abs(segment.i - other.i)
      if (separation !== 1 && separation !== n - 1 && crosses(segment.a, segment.b, other.a, other.b)) {
        return 'self_intersection'
      }
    }
    active.push(segment)
  }
  return ringArea(ring) > 0 ? null : 'degenerate_loop'
}

function intersectsView(shape, box, extent = bounds(shape)) {
  const [left, bottom, right, top] = box
  const [xmin, ymin, xmax, ymax] = extent
  if (xmax < left || xmin > right || ymax < bottom || ymin > top) return false
  if (xmin >= left && xmax <= right && ymin >= bottom && ymax <= top) return true
  const boundary = rectangle(left, bottom, right, top)[0]
  for (const ring of shape) {
    for (let i = 1; i < ring.length; i++) {
      const [x, y] = ring[i]
      if (x >= left && x <= right && y >= bottom && y <= top) return true
      for (let j = 1; j < boundary.length; j++) {
        if (crosses(ring[i - 1], ring[i], boundary[j - 1], boundary[j])) return true
      }
    }
  }
  // Without a boundary crossing, the viewport lies completely inside or outside.
  return crossings(shape, (bottom + top) / 2).filter(x => x > (left + right) / 2).length % 2 === 1
}

class Grid {
  constructor(latitude = 31.23, longitude = 121.47) {
    if (!(latitude > -90 && latitude < 90 && longitude >= -180 && longitude <= 180)) {
      throw new Error('invalid grid origin')
    }
    this.origin = { latitude, longitude }
    this.lngScale = METERS_PER_DEGREE * Math.cos(latitude * Math.PI / 180)
    this.xLimit = Math.max(1, microns(this.lngScale * 180)) / MICRONS_PER_METER
  }

  toXY(latitude, lng) {
    const x = longitude(lng - this.origin.longitude) * this.lngScale
    const y = (latitude - this.origin.latitude) * METERS_PER_DEGREE
    return [microns(x) / MICRONS_PER_METER, microns(y) / MICRONS_PER_METER]
  }

  toGeo(x, y) {
    const delta = Math.abs(x) === this.xLimit ? Math.sign(x) * 180 : x / this.lngScale
    return { latitude: this.origin.latitude + y / METERS_PER_DEGREE,
      longitude: longitude(this.origin.longitude + delta) }
  }

  // Keep each step on the closest copy of the world. Only routes that
  // cross the projection seam need a new array.
  unwrapRoute(route) {
    const width = 2 * this.xLimit
    let result, offset = 0
    for (let i = 1; i < route.length; i++) {
      const [x, y] = route[i]
      const dx = x - route[i - 1][0]
      if (Math.abs(dx) > this.xLimit) {
        if (!result) result = route.slice(0, i)
        offset -= Math.sign(dx) * width
      }
      if (result) result.push(offset ? [microns(x + offset) / MICRONS_PER_METER, y] : route[i])
    }
    return result || route
  }

  // Confirm the continuous outline first. The map index and all other
  // runs use the original world, so cut and translate only for storage.
  splitAtWrap(shape) {
    const [left, bottom, right, top] = bounds(shape)
    const limit = this.xLimit, width = 2 * limit
    if (left >= -limit && right <= limit) return [shape]
    const parts = []
    const first = Math.floor((left + limit) / width)
    const last = Math.ceil((right + limit) / width) - 1
    for (let turn = first; turn <= last; turn++) {
      const shift = turn * width
      const strip = rectangle(shift - limit, bottom, shift + limit, top)
      const pieces = first === last ? [shape] : clipShapes(clip.intersection, shape, strip)
      for (const piece of pieces) {
        parts.push(turn ? piece.map(ring => ring.map(([x, y]) => [x - shift, y])) : piece)
      }
    }
    return parts
  }

  defaultBounds() {
    const sw = this.toGeo(-750, -750), ne = this.toGeo(750, 750)
    return { west: sw.longitude, south: sw.latitude, east: ne.longitude, north: ne.latitude }
  }

  viewportBoxes({ west, south, east, north }) {
    const [left, bottom] = this.toXY(south, west)
    const [right, top] = this.toXY(north, east)
    const limit = this.xLimit
    if (east - west === 360) return [[-limit, bottom, limit, top]]
    if (left > right) {
      return [[left, bottom, limit, top], [-limit, bottom, right, top]]
    }
    return [[left, bottom, right, top]]
  }

  visible(shape, viewport, boxes = this.viewportBoxes(viewport)) {
    return boxes.some(box => intersectsView(shape, box))
  }

  // XY is the common frame for intersecting shapes. Convert its east-west axis
  // to local metres on a nearby standard parallel (within 0.005 degrees).
  localScale(y) {
    const latitude = Math.min(90, Math.max(-90, this.origin.latitude + Math.round(y / LATITUDE_BAND_M) / 100))
    return METERS_PER_DEGREE * Math.cos(latitude * Math.PI / 180) / this.lngScale
  }

  measureDistance(a, b) {
    let dx = b[0] - a[0]
    if (Math.abs(dx) > this.xLimit) dx -= Math.round(dx / (2 * this.xLimit)) * 2 * this.xLimit
    return Math.hypot(dx * this.localScale((a[1] + b[1]) / 2), b[1] - a[1])
  }

  planarArea(shape) {
    return area(shape)
  }

  measureArea(shape) {
    const [, bottom, , top] = bounds(shape)
    if (Math.round(bottom / LATITUDE_BAND_M) === Math.round(top / LATITUDE_BAND_M)) {
      return area(shape) * this.localScale((bottom + top) / 2)
    }
    return shape.reduce((sum, ring, i) => sum + (i ? -1 : 1) * scaledRingArea(this, ring), 0)
  }

  validFixes(start, end, points) {
    const samples = new Map()
    for (const p of points) {
      if (p.timestamp < start || p.timestamp > end || p.accuracy < 0 || p.accuracy > 50) continue
      const old = samples.get(p.timestamp)
      if (!old || p.accuracy < old.accuracy || (p.accuracy === old.accuracy &&
          (p.latitude < old.latitude || (p.latitude === old.latitude && p.longitude < old.longitude)))) {
        samples.set(p.timestamp, p)
      }
    }
    return Array.from(samples.values()).sort((a, b) => a.timestamp - b.timestamp)
  }

  analyze(start, end, points) {
    return this.analyzeFixes(start, end, this.validFixes(start, end, points))
  }

  analyzeFixes(start, end, samples, checkLoop = true) {
    const ring = []
    let previousTime = start, maxGap = 0, meters = 0
    for (const sample of samples) {
      const t = sample.timestamp
      maxGap = Math.max(maxGap, t - previousTime)
      previousTime = t
      const point = this.toXY(sample.latitude, sample.longitude)
      if (ring.length) meters += this.measureDistance(ring[ring.length - 1], point)
      if (!ring.length || distance(ring[ring.length - 1], point) > 0) ring.push(point)
    }
    maxGap = Math.max(maxGap, end - previousTime)
    const closure = ring.length ? this.measureDistance(ring[0], ring[ring.length - 1]) : null
    const reasons = []
    if (!samples.length) reasons.push('no_valid_points')
    const duration = end - start
    if (closure !== null && closure > 30 + EPSILON_M) reasons.push('finish_too_far')
    if (meters < 300 - EPSILON_M) reasons.push('distance_too_short')
    let polygon = null
    if (checkLoop && !reasons.length) {
      if (closure > 0 || ring.length === 1) ring.push(ring[0])
      const continuous = this.unwrapRoute(ring)
      const issue = loopProblem(continuous)
      if (issue) reasons.push(issue)
      else polygon = [continuous]
    }
    return { distance_m: meters, duration_s: duration, pace_s_per_km: meters ? Math.round(duration * 1000 / meters) : null,
      pace_anomaly: meters > PACE_ANOMALY_THRESHOLD_M_PER_S * duration + EPSILON_M,
      valid_point_count: samples.length, max_gap_s: maxGap, closure_distance_m: closure,
      valid_loop: !!polygon, reasons, reason_messages: reasons.map(r => reasonMessages[r]),
      area_m2: polygon ? this.measureArea(polygon) : 0, polygon }
  }

  describe(shape) {
    const geoRing = ring => ring.map(([x, y]) => {
      const p = this.toGeo(x, y)
      return [p.longitude, p.latitude]
    })
    const result = { area_m2: this.measureArea(shape), geometry: { type: 'Polygon', coordinates: shape.map(geoRing) },
      label_point: this.toGeo(...insidePoint(shape)) }
    if (shape.length > 1) result.fill_rings = withoutHoles(shape).map(geoRing)
    return result
  }

  settle(lands, player, pace, loop, placements) {
    const remaining = [], occupied = [], defended = [], sameScore = []
    const events = new Map()
    const loopBox = bounds(loop)
    const [left, bottom, right, top] = loopBox
    const record = (outcome, previousOwner, oldPace, owner, score, parts) => {
      const key = JSON.stringify([outcome, previousOwner, oldPace, owner, score])
      if (!events.has(key)) events.set(key, { info: {outcome, previous_owner: previousOwner,
        previous_pace_s_per_km: oldPace, owner, pace_s_per_km: score}, parts: [] })
      events.get(key).parts.push(parts)
    }
    const addLand = (owner, score, shape, source) => {
      const land = { owner, pace_s_per_km: score, shape, area_m2: this.measureArea(shape) }
      remaining.push(land)
      if (placements) placements.set(land, source)
    }
    const subject = { shape: loop }
    const shared = [subject]
    const candidates = lands.map(land => {
      const box = bounds(land.shape)
      const [xmin, ymin, xmax, ymax] = box
      if (xmin > right || ymin > top || xmax < left || ymax < bottom) return { land }
      const touches = xmin === right || ymin === top || xmax === left || ymax === bottom
      const part = { land, shape: land.shape, box, touches }
      if (!touches) shared.push(part)
      return part
    })
    alignSharedEdges(shared)
    const aligned = subject.shape
    for (const candidate of candidates) {
      const { land, shape, box, touches } = candidate
      if (!shape) {
        remaining.push(land)
        continue
      }
      const { owner, pace_s_per_km: score } = land
      // A shared side may merge same-pace lands, but has no area to contest.
      const overlap = touches ? [] : clipShapes(clip.intersection, forIntersection(aligned, box), forIntersection(shape, loopBox))
      const own = owner === player, wins = pace < score
      if (overlap.length) {
        occupied.push(shape)
        record(own ? 'defended' : wins ? 'captured' : 'failed', owner, score,
          wins ? player : owner, Math.min(score, pace), overlap)
        if (wins) {
          for (const part of clipShapes(clip.difference, shape, aligned)) addLand(owner, score, part, land)
          continue
        }
        defended.push(shape)
      }
      if (own && pace === score) sameScore.push(candidate)
      else remaining.push(land)
    }
    // A whole run region already has its final contour. Keep temporary
    // vertices only when another overlay (subtraction or merge) needs them.
    const subtract = shapes => shapes.length ? clipShapes(clip.difference, aligned, ...shapes)
      : [sameScore.length ? aligned : loop]
    const empty = subtract(occupied)
    if (empty.length) record('claimed', null, null, player, pace, empty)
    let acquired = defended.length === occupied.length ? empty : subtract(defended)
    for (const { land, shape } of sameScore) {
      if (acquired.length) {
        const merged = clipShapes(clip.union, acquired, shape)
        // Sharing a boundary segment merges components; touching at one vertex does not.
        if (merged.length < acquired.length + 1) {
          acquired = merged
          continue
        }
      }
      remaining.push(land)
      if (placements) placements.set(land, null)
    }
    for (const part of acquired) addLand(player, pace, part)
    const outcomes = []
    for (const { info, parts } of events.values()) {
      for (const shape of mergeClipResults(parts)) {
        outcomes.push({ ...info, ...this.describe(shape) })
      }
    }
    return { lands: remaining, outcomes }
  }
}

module.exports = { Grid, insidePoint, bounds, withoutHoles, intersectsView }
