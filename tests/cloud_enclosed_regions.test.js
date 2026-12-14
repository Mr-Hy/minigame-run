'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Grid } = require('../cloudfunctions/running/geometry')
const { buildLandIndex, queryLandIndex } = require('../cloudfunctions/running/land-index')
const { enclosedRegions } = require('../cloudfunctions/running/enclosed-regions')
const { analyzeRunTrack } = require('../cloudfunctions/running/track')

const grid = new Grid()

function analyze(route, interval) {
  const fixes = route.map(([x, y], i) => ({ ...grid.toGeo(x, y), accuracy: 8, timestamp: i * interval }))
  return analyzeRunTrack(grid, 0, fixes.at(-1).timestamp, fixes)
}

test('混合精度按实际边段留出误差范围，只有短边精度差时仍可确认长条内部', () => {
  function finish(route) {
    const points = route.map(([x, y, accuracy], i) => ({ ...grid.toGeo(x, y), accuracy, timestamp: i * 40 }))
    return analyzeRunTrack(grid, 0, points.at(-1).timestamp, points).analysis
  }
  const route = [[0, 0, 1], [200, 0, 1], [200, 2, 3], [200, 4, 1], [0, 4, 1], [0, 0, 1]]
  for (const path of [route, route.slice().reverse()]) {
    const result = finish(path)
    assert.equal(result.distance_m, 408)
    assert.equal(result.area_m2, 800)
  }
  // The noisy observation now covers the long upper edge. Its 3 m band
  // meets the lower 1 m band, leaving no point clear of both.
  route[3][2] = 3
  assert.deepEqual(finish(route).reasons, ['uncertain_boundary'])
  // A second traversal measures only the middle of that edge accurately.
  const retraced = [...route, [0, 4, 1], [50, 4, 1], [100, 4, 1]]
  assert.equal(finish(retraced).area_m2, 800)
})

test('跨投影边界的窄圈先按完整宽度确认，切分后的两侧可分别查询', async () => {
  const x = grid.lngScale * 180
  const route = [[x - 4, 0], [x + 4, 0], [x + 4, 150], [x - 4, 150], [x - 4, 0]]
  const { analysis, regions } = analyze(route, 30)
  assert.equal(analysis.distance_m, 316)
  assert.equal(analysis.area_m2, 1200)
  assert.equal(regions.length, 2)
  assert.deepEqual(regions.map(shape => grid.measureArea(shape)), [600, 600])

  const docs = new Map()
  const repo = {
    set: async (key, value) => docs.set(key, value),
    getDocuments: async keys => new Map(keys.map(key => [key, docs.get(key)]))
  }
  const lands = regions.map((shape, id) => ({ shape, id, settlementOrder: [1, id] }))
  const root = await buildLandIndex(repo, [], lands, (_, value) => ({ value }))
  async function view(from, to) {
    const sw = grid.toGeo(from, 10), ne = grid.toGeo(to, 20)
    const box = { west: sw.longitude, south: sw.latitude, east: ne.longitude, north: ne.latitude }
    const found = await queryLandIndex(repo, root, grid.viewportBoxes(box), (_, ref) => ref.value)
    return found.filter(land => grid.visible(land.shape, box)).length
  }
  assert.equal(await view(x - 3, x - 1), 1)
  assert.equal(await view(x + 1, x + 3), 1)
  assert.equal(await view(x - 3, x + 3), 2)
  assert.equal(await view(-5, 5), 0)
})

test('六点开放路线三条边交于同一分数坐标，正反向均保留完整地块', () => {
  // Three segments pass through (100/3, 200/3). Rounding the intersections
  // separately used to make this valid track fail before settlement.
  const route = [[100, 100], [0, 50], [50, 100], [0, 0], [0, 100], [100, 0]]
  const expected = [[[[0, 0], [50, 100], [25, 75], [0, 100], [0, 0]]]]
  for (const path of [route, route.slice().reverse()]) {
    const { analysis, regions } = analyze(path, 40)
    assert.equal(analysis.valid_point_count, 6)
    assert.equal(analysis.area_m2, 1875)
    assert.deepEqual(regions, expected)
  }
})

test('部分重叠、原路折返和重复边不合并桥两侧的独立地块', () => {
  const route = [[0, 0], [0, 100], [100, 100], [100, 0], [50, 0], [60, 0], [20, 0], [80, 0],
    [0, 0], [-200, 0], [-100, 0], [-100, -10], [-110, -10], [-110, 0], [0, 0]]
  const projected = route.map(([x, y]) => [x - 1234567.789012, y + 1523456.123456])
  const reverse = projected.slice().reverse()
  const regions = enclosedRegions(projected)
  assert.deepEqual(regions.map(shape => grid.planarArea(shape)), [100, 10000])
  assert.deepEqual(enclosedRegions(reverse), regions)
  assert.deepEqual(enclosedRegions([...projected, ...reverse]), regions)
})

test('五千个带定位偏差的点绕行二十五圈，完整累计里程且只占一块地', () => {
  let seed = 1
  function jitter() {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return 2 * seed / 2 ** 32 - 1
  }
  const route = Array.from({ length: 5000 }, (_, i) => {
    const angle = 2 * Math.PI * i / 200
    return [-80000 + 60 * Math.cos(angle) + jitter(), 20000 + 60 * Math.sin(angle) + jitter()]
  })
  const { analysis, regions } = analyze(route, 1)
  assert.equal(analysis.valid_point_count, route.length)
  assert.ok(analysis.distance_m > 10000)
  assert.equal(regions.length, 1)
  assert.ok(analysis.area_m2 > Math.PI * 58 ** 2 && analysis.area_m2 < Math.PI * 62 ** 2)
})
