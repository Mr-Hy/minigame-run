const { test } = require('node:test')
const assert = require('node:assert/strict')
const { achievements, recordShare, runPerformance, publishAchievements, publishLandAchievements } =
  require('../cloudfunctions/running/achievements')

function memoryRepo() {
  const docs = new Map()
  const repo = {
    get: async key => structuredClone(docs.get(key)),
    set: async (key, value) => docs.set(key, structuredClone(value)),
    transaction: work => work(repo)
  }
  return repo
}

test('多块夺地合计不足 0.005 平方米也按每场一次累计并解锁首次夺地', async () => {
  const repo = memoryRepo()
  const outcomes = [{ outcome: 'captured', area_m2: 0.0025 }, { outcome: 'captured', area_m2: 0.001 }]
  const first = { player_id: 'A', run_id: 'first', ended_at: 100, outcomes }
  const updates = await publishLandAchievements(repo, first, 0.0035)
  assert.deepEqual(updates.milestones, [{ key: 'capture_runs', threshold: 1 }])
  const next = await publishLandAchievements(repo, { ...first, run_id: 'next', ended_at: 200 }, 0.0035)
  assert.deepEqual(next.milestones, [])
  const { milestones } = await achievements(repo, 'A')
  assert.equal(milestones.capture_runs.value, 2)
  assert.equal(milestones.total_gain.value, 0)
})

test('跨周补算上场领地时保留后续跑步与分享成就，只结算本场的领地纪录和里程碑', async () => {
  const repo = memoryRepo()
  const monday = Date.parse('2026-11-23T00:00:00+08:00') / 1000
  const first = { player_id: 'A', run_id: 'first', ended_at: monday - 1, distance_m: 4000, outcomes: [] }
  const next = { player_id: 'A', run_id: 'next', ended_at: monday + 3600, distance_m: 6000, outcomes: [] }
  await publishAchievements(repo, first, runPerformance(first, { fastest_1k: 300, fastest_5k: null }))
  await publishAchievements(repo, next, runPerformance(next, { fastest_1k: 290, fastest_5k: 1500 }))
  await recordShare(repo, 'A')
  await publishLandAchievements(repo, { ...next, outcomes: [{ outcome: 'claimed', area_m2: 4000 }] }, 4000)
  const updates = await publishLandAchievements(repo, { ...first, outcomes: [
    { outcome: 'captured', area_m2: 3000 }, { outcome: 'claimed', area_m2: 2000 },
    { outcome: 'captured', area_m2: 1000 }, { outcome: 'defended', area_m2: 2000 }
  ] }, 10000)
  assert.deepEqual(updates, {
    records: [
      { key: 'largest_gain', value: 6000, previous: 4000 },
      { key: 'largest_capture', value: 4000, previous: null },
      { key: 'peak_area', value: 10000, previous: 4000 }
    ],
    milestones: [{ key: 'total_gain', threshold: 10000 }, { key: 'capture_runs', threshold: 1 }]
  })
  const { records, milestones } = await achievements(repo, 'A')
  assert.equal(records.largest_capture.run_id, 'first')
  assert.equal(records.largest_capture.ended_at, first.ended_at)
  assert.equal(records.longest_distance.run_id, 'next')
  assert.equal(records.fastest_1k.value, 290)
  assert.equal(records.best_week.value, 6000)
  assert.equal(milestones.total_distance.value, 10000)
  assert.equal(milestones.running_days.value, 2)
  assert.equal(milestones.first_share.value, 1)
  assert.equal(milestones.capture_runs.value, 1)
  assert.equal(milestones.total_gain.value, 10000)
})
