const test = require('node:test')
const assert = require('node:assert/strict')
const { Grid } = require('../cloudfunctions/running/geometry')
const { settleInBounds } = require('../cloudfunctions/running/land-settlement')
const { queryLandIndex } = require('../cloudfunctions/running/land-index')
const { AREA_UNITS, addLand, claimedProvinceUnits } = require('../cloudfunctions/running/score-totals')

const grid = new Grid()
const rectangle = (x, y, u, v) => [[[x, y], [u, y], [u, v], [x, v], [x, y]]]

function settlement() {
  const docs = new Map(), totals = new Map()
  const repo = {
    set: (key, value) => docs.set(key, structuredClone(value)),
    getDocuments: keys => new Map(keys.map(key => [key, structuredClone(docs.get(key))]))
  }
  const pack = (_, value) => ({ value }), unpack = (_, ref) => ref.value
  let map = { revision: 0, viewRoot: null, next_id: 1 }
  return async (player, pace, ...regions) => {
    const changes = new Map()
    const result = await settleInBounds(repo, grid, map, regions, player, pace, changes, pack, unpack)
    map = result.nextMap || map
    const claimed = claimedProvinceUnits(grid, result.outcomes)
    const provinces = {}
    for (const [key, row] of changes) {
      if (row.board === 'province' && row.area_units) provinces[row.subject] = row.area_units
      totals.set(key, (totals.get(key) || 0) + row.area_units)
    }
    assert.deepEqual(provinces, claimed, '只有新覆盖的面积才计入省榜')
    const lands = await queryLandIndex(repo, map.viewRoot, [map.viewRoot.bbox], unpack)
    const rebuilt = new Map()
    for (const land of lands) addLand(rebuilt, grid, land, 1)
    for (const [key, units] of totals) assert.equal(rebuilt.get(key)?.area_units ?? 0, units, '地图与成绩对账')
    return { ...result, lands, provinces }
  }
}

test('上海地块跨纬带切分和合并，守地、夺地均不增加总面积', async () => {
  const run = settlement()
  const whole = rectangle(0, 0, 1000, 1200)
  const half = rectangle(0, 0, 1000, 600)
  const first = await run('A', 400, whole)
  const initial = first.holdings.get('A').area
  assert.equal(first.provinces['310000'], Math.round(initial * AREA_UNITS))
  const defended = await run('A', 350, half)
  assert.equal(defended.outcomes[0].outcome, 'defended')
  assert.ok(Math.abs(defended.holdings.get('A').area) < 1e-8)
  const captured = await run('B', 300, half)
  assert.equal(captured.outcomes[0].outcome, 'captured')
  assert.ok(Math.abs(captured.holdings.get('B').area + captured.holdings.get('A').area) < 1e-8)
  const merged = await run('B', 300, whole)
  assert.equal(merged.lands.length, 1)
  assert.equal(merged.lands[0].area_m2, initial)
})

test('跨多个纬带的斜边、洞与反向外环按相同尺度测量', () => {
  const whole = rectangle(-300, -2000, 1200, 1800)
  const [a, b, c, d] = whole[0]
  const lower = [[a, b, c, a]], upper = [[a, d, c, a]]
  const hole = rectangle(0, -900, 800, 1000)
  const sum = grid.measureArea(lower) + grid.measureArea(upper)
  assert.ok(Math.abs(sum - grid.measureArea(whole)) < 1e-8)
  assert.ok(Math.abs(sum - grid.measureArea([...whole, ...hole]) - grid.measureArea(hole)) < 1e-8)
})

test('三等分后保留百分之一平方米尾差，夺地双方计分相抵，整块夺回后可对账', async () => {
  const run = settlement()
  const whole = rectangle(0, 0, 100, 100)
  await run('A', 380, whole)
  const split = await run('B', 340, rectangle(33.333333, 0, 66.666667, 100))
  assert.equal(split.lands.length, 3)
  assert.equal(split.lands.reduce((sum, land) => sum + land.area_units, 0), 10000 * AREA_UNITS)
  const merged = await run('A', 290, whole)
  assert.equal(merged.lands[0].area_units, 10000 * AREA_UNITS)
  assert.equal(merged.lands[0].province_area_units['310000'], 10000 * AREA_UNITS)
})

test('同趟多块新占按整场取整，反复分割、转手和合并保持原得分', async () => {
  const run = settlement()
  const width = 100.00004
  const near = rectangle(0, 0, width, 100), far = rectangle(-width, -100, 0, 0)
  const first = await run('A', 380, near, far)
  const units = Math.round(first.holdings.get('A').area * AREA_UNITS)
  assert.equal(units, 2000001)
  assert.equal(first.provinces['310000'], units)
  for (const result of [
    first,
    await run('B', 350, rectangle(1, 0, 30, 100), rectangle(40, 0, 60, 100)),
    await run('C', 320, rectangle(10, 0, 70, 100)),
    await run('A', 290, near, far)
  ]) {
    assert.equal(result.lands.reduce((sum, land) => sum + land.area_units, 0), units)
    assert.equal(result.lands.reduce((sum, land) => sum + land.province_area_units['310000'], 0), units)
  }
})

test('只刷新部分领地配速时，浮点尾差不会把历史峰值推高百分之一平方米', async () => {
  const run = settlement()
  const first = await run('A', 400, rectangle(0, 0, 100.00075, 100))
  const peak = first.holdings.get('A').area
  const defence = await run('A', 300, rectangle(0, 0, 100.00075, 50.12))
  assert.deepEqual(defence.holdings.get('A'), { count: 1, area: 0 })
  assert.equal(Math.round((peak + defence.holdings.get('A').area) * AREA_UNITS), Math.round(peak * AREA_UNITS))
})

test('沪苏跨界地块分割时两省分别守恒，夺地同时扩建只增加空地得分', async () => {
  const run = settlement()
  const [x, y] = grid.toXY(31.724751, 121.151915)
  const first = await run('A', 380, rectangle(x - 500, y - 600, x + 500, y + 600))
  assert.deepEqual(Object.keys(first.provinces), ['310000', '320000'])
  const captured = await run('B', 330, rectangle(x - 300, y - 600, x + 200, y + 600))
  assert.deepEqual(captured.provinces, {})
  const expanded = await run('C', 280, rectangle(x - 600, y - 300, x + 600, y + 300))
  assert.ok(expanded.outcomes.some(row => row.outcome === 'captured'))
  assert.ok(expanded.outcomes.some(row => row.outcome === 'claimed'))
  assert.ok(Object.values(expanded.provinces).some(units => units > 0))
})
