const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Grid } = require('../cloudfunctions/running/geometry')
const { analyzeRunTrack } = require('../cloudfunctions/running/track')
const { routes } = require('../miniprogram/lib/demo')

const grid = new Grid(31.23, 121.47)
const square = [[0, 0], [200, 0], [200, 200], [0, 200], [0, 0]]

function samples(ring, pace = 360) {
  let timestamp = 1750000000
  const first = { ...grid.toGeo(...ring[0]), accuracy: 5, timestamp }
  const points = [first]
  for (let i = 1; i < ring.length; i++) {
    const a = ring[i - 1], b = ring[i]
    const length = Math.hypot(b[0] - a[0], b[1] - a[1])
    const steps = Math.ceil(length / 20)
    for (let step = 1; step <= steps; step++) {
      const x = a[0] + (b[0] - a[0]) * step / steps, y = a[1] + (b[1] - a[1]) * step / steps
      points.push({ ...grid.toGeo(x, y), accuracy: 5, timestamp: timestamp + length * pace * step / (steps * 1000) })
    }
    timestamp += length * pace / 1000
  }
  return points
}

function analyze(points) {
  return grid.analyze(points[0].timestamp, points[points.length - 1].timestamp, points)
}

function approx(actual, expected) {
  assert.ok(Math.abs(actual - expected) < 0.001, `${actual} vs ${expected}`)
}

function viewport(left, bottom, right, top) {
  const sw = grid.toGeo(left, bottom), ne = grid.toGeo(right, top)
  return { west: sw.longitude, south: sw.latitude, east: ne.longitude, north: ne.latitude }
}

test('投影原点对侧的两个相邻定位点按最短经差计里程，不能使短跑达标', () => {
  const points = [-58.5301, -58.5299].map((longitude, i) =>
    ({ latitude: -34.61, longitude, timestamp: i * 20, accuracy: 2 }))
  const { analysis } = analyzeRunTrack(grid, 0, 20, points)
  approx(analysis.distance_m, 18.303538)
  approx(analysis.closure_distance_m, 18.303538)
  assert.deepEqual(analysis.reasons, ['distance_too_short'])
  assert.deepEqual(analysis.kilometer_marks, [])
  assert.equal(analysis.pace_anomaly, false)
})

test('跨投影边界的补线按最短方向闭合，正反向均不增加里程', () => {
  const x = grid.lngScale * 180
  const route = [[x + 10, 0], [x + 50, 0], [x + 50, 100], [x - 50, 100], [x - 50, 0], [x - 10, 0]]
  for (const path of [route, route.slice().reverse()]) {
    const points = samples(path)
    const { analysis } = analyzeRunTrack(grid, points[0].timestamp, points.at(-1).timestamp, points)
    approx(analysis.distance_m, 380)
    approx(analysis.closure_distance_m, 20)
    approx(analysis.area_m2, 10000)
    approx(analyze(points).area_m2, 10000)
  }
})

test('混合精度按完整边界确认，保留精确重走的小圈并排除浮点交点处的漂移窄条', () => {
  function finish(route) {
    const points = route.map(([x, y, accuracy], i) => ({ ...grid.toGeo(x, y), timestamp: 100 + i * 10, accuracy }))
    return analyzeRunTrack(grid, 100, points.at(-1).timestamp, points).analysis
  }
  // A low-accuracy approach traced the bottom edge before all three sides were measured accurately.
  const repeated = finish([[320, 0, 3], [0, 0, 0.1], [4, 0, 0.1], [0, 4, 0.1], [0, 0, 0.1]])
  approx(repeated.area_m2, 8)
  // The clipped part of the first leg ends at a non-representable intersection coordinate.
  const narrow = finish([[0, 0, 3], [300, 37, 0.1], [90, 10, 0.1], [60, 9, 0.1]])
  assert.equal(narrow.area_m2, 0)
  assert.deepEqual(narrow.reasons, ['uncertain_boundary'])
})

test('整圈均速超过十八公里每小时才标记配速异常，边界两侧均可正常圈地', () => {
  function finish(width) {
    const ring = [[0, 0], [width, 0], [width, 75], [0, 75], [0, 0]]
    const points = ring.map(([x, y], index) => ({ ...grid.toGeo(x, y), timestamp: 100 + index, accuracy: 3 }))
    points.push({ ...grid.toGeo(4000, 0), timestamp: 110, accuracy: 51 })
    return analyzeRunTrack(grid, 100, 160, points.reverse()).analysis
  }
  const limit = finish(75)
  approx(limit.distance_m, 300)
  assert.equal(limit.pace_anomaly, false)
  assert.equal(limit.valid_loop, true)
  assert.deepEqual(limit.reasons, [])
  const fast = finish(75.05)
  approx(fast.distance_m, 300.1)
  assert.equal(fast.pace_anomaly, true)
  assert.equal(fast.valid_loop, true)
  assert.deepEqual(fast.reasons, [])
  assert.deepEqual(fast.reason_messages, [])
  assert.equal(fast.pace_s_per_km, limit.pace_s_per_km)
  approx(fast.area_m2, 75.05 * 75)
})

test('完赛取同一时刻最精确的点；闭合线不计里程，配速包含停留', () => {
  const points = samples([...square.slice(0, 4), [0, 20]])
  const start = points[0].timestamp, end = start + 290
  const alternative = { ...points[2], accuracy: 30, latitude: 31.24 }
  const result = grid.analyze(start, end, [alternative, ...points].reverse())
  approx(result.area_m2, 40000)
  approx(result.distance_m, 780)
  assert.equal(result.pace_s_per_km, 372)
  assert.equal(result.valid_point_count, points.length)
  assert.equal(result.valid_loop, true)
})

test('纯折返不圈地，定位空档只记录时长', () => {
  const back = samples([[0, 0], [200, 0], [0, 0]])
  assert.ok(analyze(back).reasons.includes('degenerate_loop'))
  const points = samples(square)
  const start = points[0].timestamp
  const gap = points.map(p => p.timestamp > start + 20 && p.timestamp < start + 86 ? {...p, accuracy: 51} : p)
  const result = analyze(gap)
  assert.ok(result.max_gap_s >= 60)
  assert.deepEqual(result.reasons, [])
  assert.equal(result.valid_loop, true)
})

test('两条实跑示例只争重叠斜面，同速守住，较快易主', () => {
  const a = analyze(samples(routes.a)), b = analyze(samples(routes.b, 340))
  const first = grid.settle([], 'a', a.pace_s_per_km, a.polygon)
  for (const [pace, expected] of [[340, 'captured'], [360, 'failed'], [370, 'failed']]) {
    const next = grid.settle(first.lands, 'b', pace, b.polygon)
    approx(next.outcomes.find(part => part.outcome === expected).area_m2, 3590.385165)
    approx(next.outcomes.find(part => part.outcome === 'claimed').area_m2, 9193.114835)
    approx(next.lands.reduce((sum, land) => sum + land.area_m2, 0), 25545.614835)
  }
})

test('一圈同时夺下两块在边上相接的领地，空地和夺地合计覆盖整圈', () => {
  function shape(vertices) {
    const ring = vertices.map(([x, y]) => [x - 80000, y + 20000])
    return [[...ring, ring[0]]]
  }
  const first = shape([[-10, 12], [1.36, 1.23], [4.8, -0.43]])
  // The second parcel starts 5% along the edge from (1.36, 1.23) to (4.8, -0.43).
  const second = shape([[1.532, 1.147], [3.7, -0.4], [24, -10]])
  const loop = shape([[-15, -15], [30, -15], [30, 15], [-15, 15]])
  const { lands, outcomes } = grid.settle([
    { owner: 'a', pace_s_per_km: 400, shape: first },
    { owner: 'b', pace_s_per_km: 401, shape: second }
  ], 'c', 350, loop)
  assert.equal(lands.length, 1)
  assert.equal(lands[0].owner, 'c')
  assert.equal(lands[0].shape.length, 1)
  assert.deepEqual(lands[0].shape[0][0], lands[0].shape[0].at(-1))
  approx(lands[0].area_m2, grid.measureArea(loop))
  for (const [owner, parcel] of [['a', first], ['b', second]]) {
    const captured = outcomes.filter(row => row.outcome === 'captured' && row.previous_owner === owner)
    approx(captured.reduce((sum, row) => sum + row.area_m2, 0), grid.measureArea(parcel))
  }
  assert.ok(outcomes.some(row => row.outcome === 'claimed'))
  approx(outcomes.reduce((sum, row) => sum + row.area_m2, 0), grid.measureArea(loop))
})

test('新圈穿过两块领地的斜边接缝时，守住和被夺都能完整结算', () => {
  // The second parcel starts 30% along the first parcel's sloping edge.
  const first = [[[33, 9], [150, 0], [110, 144], [33, 9]]]
  const second = [[[56.1, 49.5], [110, 144], [0, 150], [56.1, 49.5]]]
  const loop = [[[0, 0], [150, 0], [0, 150], [0, 0]]]
  const previous = [first, second].map((shape, i) => ({
    owner: 'owner' + i, pace_s_per_km: 300, shape, area_m2: grid.measureArea(shape)
  }))
  for (const [pace, outcome] of [[400, 'failed'], [200, 'captured']]) {
    const { lands, outcomes } = grid.settle(previous, 'runner', pace, loop)
    const total = rows => rows.reduce((sum, row) => sum + row.area_m2, 0)
    approx(total(outcomes.filter(row => row.outcome === 'claimed')), 5446.8)
    approx(total(outcomes.filter(row => row.outcome === outcome)), 5803.2)
    approx(total(lands.filter(row => row.owner === 'runner')), pace === 200 ? 11250 : 5446.8)
    approx(total(lands), total(previous) + 5446.8)
    for (const { shape } of lands) {
      for (const ring of shape) assert.deepEqual(ring[0], ring.at(-1))
    }
  }
})

test('长边界与小块相交只裁出局部，保留洞和多次进出同一侧的部分', () => {
  function dense(ring) {
    const points = []
    for (let i = 1; i < ring.length; i++) {
      const [x, y] = ring[i - 1], [u, v] = ring[i]
      for (let j = 0; j < 16; j++) points.push([x + (u - x) * j / 16, y + (v - y) * j / 16])
    }
    return [...points, ring[0]]
  }
  const outer = dense([[0, 0], [200, 0], [200, 200], [110, 200], [110, 80], [90, 80],
    [90, 200], [0, 200], [0, 0]])
  const hole = dense([[50, 90], [50, 110], [60, 110], [60, 90], [50, 90]])
  const strip = dense([[40, 85], [160, 85], [160, 115], [40, 115], [40, 85]])
  const { outcomes } = grid.settle([{ owner: 'a', pace_s_per_km: 300, shape: [outer, hole] }], 'b', 400, [strip])
  const failed = outcomes.filter(row => row.outcome === 'failed')
  assert.deepEqual(failed.map(row => row.area_m2).sort((a, b) => a - b), [1300, 1500])
  approx(outcomes.reduce((sum, row) => sum + row.area_m2, 0), 3600)
})

test('洞内视野只包含新领主；面积、地图无洞填色片和标注点一致', () => {
  const first = grid.settle([], 'a', 360, [square])
  const inner = [[40, 40], [150, 40], [150, 150], [40, 150], [40, 40]]
  const { lands } = grid.settle(first.lands, 'b', 340, [inner])
  const outside = lands.find(land => land.owner === 'a')
  assert.equal(grid.visible(outside.shape, viewport(70, 70, 85, 85)), false)
  assert.equal(grid.visible(outside.shape, viewport(200, 200, 230, 230)), true)
  const shape = grid.describe(outside.shape)
  assert.equal(shape.geometry.coordinates.length, 2)
  const local = shape.fill_rings.map(ring => ring.map(([lng, lat]) => grid.toXY(lat, lng)))
  approx(local.reduce((sum, ring) => sum + grid.describe([ring]).area_m2, 0), 27900)
  const [x, y] = grid.toXY(shape.label_point.latitude, shape.label_point.longitude)
  assert.ok(x > 0 && x < 200 && y > 0 && y < 200)
  assert.ok(x < 40 || x > 150 || y < 40 || y > 150)
})

test('同领主同配速只合并碰边地块，端点相接保留原编号', () => {
  const first = grid.settle([], 'a', 360, [square])
  first.lands[0].id = 19
  const touching = [[200, 200], [250, 200], [250, 250], [200, 250], [200, 200]]
  const touchingResult = grid.settle(first.lands, 'a', 360, [touching])
  assert.equal(touchingResult.lands.length, 2)
  assert.ok(touchingResult.lands.includes(first.lands[0]))
  const adjacent = square.map(([x, y]) => [x + 200, y])
  const merged = grid.settle(first.lands, 'a', 360, [adjacent])
  assert.equal(merged.lands.length, 1)
  approx(merged.lands[0].area_m2, 80000)
})

test('相同的东西向经度跨度在高纬度产生更短的里程和更小的地块', () => {
  function at(latitude) {
    const ring = [[120,latitude],[120.01,latitude],[120.01,latitude + 0.001],[120,latitude + 0.001],[120,latitude]]
    const points = ring.map(([lng, lat]) => grid.toXY(lat, lng))
    return { distance: grid.measureDistance(points[0], points[1]), area: grid.measureArea([points]) }
  }
  const south = at(20), north = at(50)
  const ratio = Math.cos(50 * Math.PI / 180) / Math.cos(20 * Math.PI / 180)
  assert.ok(Math.abs(north.distance / south.distance - ratio) < 0.0001)
  assert.ok(Math.abs(north.area / south.area - ratio) < 0.0001)
})
