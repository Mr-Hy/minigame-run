'use strict'

const jsts = require('jsts')

// Grid.toXY stores integer micrometres. Keep intersections as exact ratios
// until the outline is known so three lines meeting at 1/3 share one vertex.
const MICRONS_PER_METER = 1e6
const point = ([x, y]) => ({ x: BigInt(Math.round(x * MICRONS_PER_METER)), y: BigInt(Math.round(y * MICRONS_PER_METER)), w: 1n })
const vector = (a, b) => ({ x: b.x - a.x, y: b.y - a.y })
const cross = (u, v) => u.x * v.y - u.y * v.x
const equal = (p, end) => p.x === end.x * p.w && p.y === end.y * p.w

// Convert whole micrometres separately, keeping axis-aligned edges aligned
// even when a large intersection numerator would lose low bits as a Number.
function meters(value, w) {
  return (Number(value / w) + Number(value % w) / Number(w)) / MICRONS_PER_METER
}

function gcd(a, b) {
  while (b) [a, b] = [b, a % b]
  return a < 0n ? -a : a
}

function key(p) {
  return [p.x, p.y, p.w].join(',')
}

// Choose the next ray counterclockwise from the edge we arrived on. Reversing
// along the same edge is the last choice (a dead end).
function nextRay(p, edges, back) {
  let best
  for (const edge of edges) {
    for (const end of [edge.a, edge.b]) {
      if (equal(p, end)) continue
      const from = end === edge.b ? edge.a : edge.b
      const dir = vector(from, end)
      const side = cross(back, dir)
      const half = side > 0n || side === 0n && back.x * dir.x + back.y * dir.y < 0n ? 0 : 1
      if (!best || half < best.half || half === best.half && cross(dir, best.dir) > 0n) {
        best = { edge, end, dir, half }
      }
    }
  }
  return best
}

function advance(tree, p, { edge, end, dir }) {
  // Order intersections along a nonconstant axis of this ray. An intersection
  // is usable only if it lies strictly ahead, at or before the nearest one.
  const axis = dir.x ? 'x' : 'y'
  const sign = dir[axis] > 0n ? 1n : -1n
  let target = end, edges = [edge], radius = edge.radius
  function consider(q, other) {
    if (sign * (q[axis] * p.w - p[axis] * q.w) <= 0n) return
    const order = sign * (q[axis] * target.w - target[axis] * q.w)
    if (order < 0n) {
      target = q
      edges = [edge, other]
    } else if (order === 0n) edges.push(other)
  }

  for (const other of tree.query(edge.box).toArray()) {
    if (edge === other) continue
    const offset = vector(edge.a, other.a)
    let w = cross(edge.dir, other.dir)
    if (!w) {
      if (cross(offset, edge.dir)) continue
      // Every overlap is split at its endpoints. A collinear observation
      // covering the start and extending ahead covers this entire step.
      if (other.radius < radius) {
        const a = sign * (other.a[axis] * p.w - p[axis])
        const b = sign * (other.b[axis] * p.w - p[axis])
        if (a <= 0n && b > 0n || b <= 0n && a > 0n) radius = other.radius
      }
      // Collinear overlap. We can leave the shared edge at either endpoint.
      consider(other.a, other)
      consider(other.b, other)
      if ((other.a[axis] - end[axis]) * (other.b[axis] - end[axis]) < 0n) consider(end, other)
      continue
    }
    // Solve edge.a + (t/w) * edge.dir = other.a + (u/w) * other.dir.
    let t = cross(offset, other.dir), u = cross(offset, edge.dir)
    if (w < 0n) {
      w = -w
      t = -t
      u = -u
    }
    if (t < 0n || t > w || u < 0n || u > w) continue
    consider({ x: edge.a.x * w + edge.dir.x * t, y: edge.a.y * w + edge.dir.y * t, w }, other)
  }
  if (target.w !== 1n) {
    const d = gcd(gcd(target.w, target.x), target.y)
    target = { x: target.x / d, y: target.y / d, w: target.w / d }
  }
  return { target, edges, radius }
}

function comparePoint(a, b) {
  return a[0] - b[0] || a[1] - b[1]
}

function closedRing(path, from) {
  // Keep accuracy changes even where the stored outline can omit a vertex.
  const ring = [], boundary = []
  let previous = path[path.length - 1].dir, first = 0
  let previousRadius = path[path.length - 1].radius
  for (let i = from; i < path.length; i++) {
    const { p, dir, radius } = path[i]
    const turn = cross(previous, dir) !== 0n
    if (turn || radius !== previousRadius) {
      const point = [meters(p.x, p.w), meters(p.y, p.w)]
      boundary.push({ point, radius })
      if (turn) {
        if (ring.length && comparePoint(point, ring[first]) < 0) first = ring.length
        ring.push(point)
      }
    }
    previous = dir
    previousRadius = radius
  }
  return { shape: [[...ring.slice(first), ...ring.slice(0, first), ring[first]]], boundary }
}

function traceRegions(route, check, radii) {
  if (route.length < 4) return []
  // A run is one connected line. Walking around its unbounded face visits
  // every exterior boundary without constructing all interior intersections.
  const tree = new jsts.index.strtree.STRtree()
  const vertices = route.map(point)
  const start = vertices.reduce((a, b) => a.x < b.x || a.x === b.x && a.y < b.y ? a : b)
  const second = vertices.find(p => !equal(p, start))
  if (!second) return []
  const baseline = vector(start, second)
  if (vertices.every(p => !cross(baseline, vector(start, p)))) return []

  const initial = [], unique = new Map()
  for (let i = 1; i < vertices.length; i++) {
    const a = vertices[i - 1], b = vertices[i]
    if (equal(a, b)) continue
    const id = [key(a), key(b)].sort().join(':')
    const radius = radii ? Math.max(radii[i - 1], radii[i]) : 0
    const found = unique.get(id)
    if (found) {
      found.radius = Math.min(found.radius, radius)
      continue
    }
    const box = new jsts.geom.Envelope(Number(a.x), Number(b.x), Number(a.y), Number(b.y))
    const edge = { a, b, box, dir: vector(a, b), radius }
    unique.set(id, edge)
    tree.insert(box, edge)
    if (equal(a, start) || equal(b, start)) initial.push(edge)
  }
  if (unique.size < 3) return []

  let p = start, ray = nextRay(start, initial, { x: -1n, y: 0n })
  const visited = new Set()
  const path = [], positions = new Map(), rings = []
  while (true) {
    // A timer cannot interrupt a synchronous walk through overlapping edges.
    check?.()
    const { target, edges, radius } = advance(tree, p, ray)
    // Overlapping segments can describe the same directed edge.
    const startKey = key(p), endKey = key(target)
    const step = startKey + ':' + endKey
    if (visited.has(step)) break
    visited.add(step)
    positions.set(startKey, path.length)
    path.push({ p, dir: ray.dir, key: startKey, radius })
    // Repeated vertices close a ring. A bridge walked in both directions
    // closes only two edges and contributes no area.
    const old = positions.get(endKey)
    if (old !== undefined) {
      if (path.length - old >= 3) rings.push(closedRing(path, old))
      while (path.length > old) positions.delete(path.pop().key)
    }
    p = target
    ray = nextRay(p, edges, { x: -ray.dir.x, y: -ray.dir.y })
  }
  // These exterior rings can touch only at vertices. They already form the
  // union of the bounded faces of the connected line.
  return rings.sort((a, b) => comparePoint(a.shape[0][0], b.shape[0][0]))
}

function enclosedRegions(route, check) {
  return traceRegions(route, check).map(region => region.shape)
}

module.exports = { enclosedRegions, traceRegions }
