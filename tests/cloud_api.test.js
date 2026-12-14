const test = require('node:test')
const assert = require('node:assert/strict')
const { createHandler } = require('../cloudfunctions/running/api')
const { createAccounts, playerId } = require('../cloudfunctions/running/accounts')
const { createLossNotices } = require('../cloudfunctions/running/loss-notices')
const { scoreKey } = require('../cloudfunctions/running/score-totals')
const { createRepository } = require('../cloudfunctions/running/repository')
const { createRuns } = require('../cloudfunctions/running/runs')
const { Grid } = require('../cloudfunctions/running/geometry')

function database() {
  const collections = { running_state: new Map(), running_scores: new Map() }
  const fields = (row, path) => path.split('.').reduce((value, prop) => value?.[prop], row)
  const matchesFilter = (row, filter) => typeof filter === 'function' ? filter(row) :
    Object.entries(filter).every(([path, expected]) => {
      const value = fields(row, path)
      return typeof expected === 'function' ? expected(value) : value === expected
    })
  function projected(row, spec) {
    if (!spec || !row) return structuredClone(row)
    const selected = { _id: row._id }
    for (const path of Object.keys(spec)) {
      const value = fields(row, path)
      if (value === undefined) continue
      const keys = path.split('.'), last = keys.pop()
      const dest = keys.reduce((parent, key) => parent[key] ||= {}, selected)
      dest[last] = structuredClone(value)
    }
    return selected
  }
  const accumulator = op => expr => ({ [op]: expr })
  function update(row, data) {
    for (const [path, value] of Object.entries(data)) {
      const keys = path.split('.'), field = keys.pop()
      const target = keys.reduce((object, key) => object[key], row)
      target[field] = typeof value === 'function' ? value(target[field]) : value
    }
  }
  function evaluate(expr, doc) {
    if (typeof expr === 'function') return expr(doc)
    if (expr === '$entries.subject') return doc.entries.map(entry => entry.subject)
    return typeof expr === 'string' && expr.startsWith('$') ? fields(doc, expr.slice(1)) : expr
  }
  const reads = []
  let pendingLosses = 0
  const db = {
    command: {
      inc: amount => value => (value || 0) + amount,
      push: items => array => array.concat(structuredClone(items)),
      aggregate: {
        push: accumulator('$push'), sum: accumulator('$sum'), max: accumulator('$max'), min: accumulator('$min'),
        size: expr => doc => evaluate(expr, doc).length,
        ifNull: ([expr, fallback]) => doc => evaluate(expr, doc) ?? fallback,
        eq: ([a, b]) => doc => evaluate(a, doc) === evaluate(b, doc),
        lt: ([a, b]) => doc => evaluate(a, doc) < evaluate(b, doc),
        in: ([val, arr]) => doc => evaluate(arr, doc).includes(evaluate(val, doc)),
        or: terms => doc => terms.some(term => evaluate(term, doc)),
        cond: ([condition, yes, no]) => doc => evaluate(evaluate(condition, doc) ? yes : no, doc)
      },
      and: terms => row => terms.every(term => matchesFilter(row, term)),
      or: terms => row => terms.some(term => matchesFilter(row, term)),
      exists: exists => value => (value !== undefined) === exists,
      gte: min => Object.assign(value => value != null && value >= min, {
        and: condition => value => value != null && value >= min && condition(value)
      }),
      gt: min => value => value > min,
      lt: max => value => value < max,
      lte: max => value => value <= max,
      in: ids => value => ids.includes(value)
    },
    collection(name) {
      const documents = collections[name]
      assert.ok(documents, name)
      const select = filter => [...documents.values()].filter(row => matchesFilter(row, filter))
      return {
        doc: key => ({
          remove: async () => documents.delete(key),
          update: async ({ data }) => {
            const doc = documents.get(key)
            if (!doc) return { stats: { updated: 0 } }
            update(doc, data)
            return { stats: { updated: 1 } }
          },
          get: async () => {
            reads.push(name + ':doc')
            return { data: structuredClone(documents.get(key)) ?? null }
          },
          field: spec => ({ get: async () => ({ data: projected(documents.get(key), spec) ?? null }) }),
          set: async ({ data }) => documents.set(key, structuredClone({ _id: key, ...data }))
        }),
        aggregate() {
          let rows, scope, cap, group, bucket, added, join
          return {
            match(filter) { rows = select(filter); scope = filter.board; return this },
            sort(order) {
              rows.sort((a, b) => {
                for (const [path, direction] of Object.entries(order)) {
                  const x = fields(a, path), y = fields(b, path)
                  if (x !== y) return direction * (x > y ? 1 : -1)
                }
                return 0
              })
              return this
            },
            limit(n) { cap = n; rows = rows.slice(0, n); return this },
            group(spec) { group = spec; return this },
            bucket(spec) { bucket = spec; return this },
            addFields(spec) { added = spec; return this },
            lookup(spec) { join = spec; return this },
            async end() {
              if (name === 'running_state') {
                const groups = new Map()
                for (const row of rows) {
                  const timestamp = row.value.ended_at
                  const boundary = bucket?.boundaries.find((val, i) => val <= timestamp && timestamp < bucket.boundaries[i + 1])
                  const id = bucket ? (boundary ?? bucket.default) : group._id
                  if (!groups.has(id)) groups.set(id, { _id: id })
                  const target = groups.get(id)
                  for (const [prop, expr] of Object.entries(bucket?.output || group)) {
                    if (prop === '_id') continue
                    const [[op, arg]] = Object.entries(expr)
                    const value = evaluate(arg, row)
                    if (op === '$sum') target[prop] = (target[prop] || 0) + (value ?? 0)
                    if (op === '$max') target[prop] = Math.max(target[prop] || 0, value ?? 0)
                    if (op === '$min') target[prop] = value == null ? (target[prop] ?? null) : Math.min(target[prop] ?? Infinity, value)
                  }
                }
                return { list: [...groups.values()] }
              }
              assert.equal(name, 'running_scores')
              if (scope.split(':')[0] === 'national') assert.equal(cap, 500 + (group.entries.$push.reached ? pendingLosses : 0))
              reads.push(scope)
              const doc = { _id: group._id }
              for (const [field, accumulator] of Object.entries(group)) {
                if (field === '_id') continue
                doc[field] = rows.map(row => Object.fromEntries(Object.entries(accumulator.$push)
                  .map(([key, expr]) => [key, fields(row, expr.slice(1))])))
              }
              if (rows.length && join) {
                assert.equal(join.from, 'running_scores')
                assert.equal(join.foreignField, '_id')
                for (const [field, expr] of Object.entries(added)) doc[field] = evaluate(expr, doc)
                const key = doc[join.localField]
                if (key != null) reads.push('running_scores:lookup')
                const hit = collections[join.from].get(key)
                doc[join.as] = hit ? [structuredClone(hit)] : []
              }
              return { list: rows.length ? [doc] : [] }
            }
          }
        },
        where(filter) {
          const matches = select(filter)
          const orders = []
          let limit = 100, projection
          return {
            async update({ data }) {
              for (const row of matches) update(row, data)
              return { stats: { updated: matches.length } }
            },
            orderBy(path, direction) {
              orders.push([path, direction === 'asc' ? 1 : -1])
              return this
            },
            field(pick) { projection = pick; return this },
            limit(count) { limit = count; return this },
            async get() {
              assert.equal(name, 'running_state', '成绩聚合应在数据库内截取前 500 人')
              assert.ok(limit <= 100, '公开资料需分批读取')
              reads.push(limit)
              matches.sort((a, b) => {
                for (const [path, order] of orders) {
                  const x = fields(a, path), y = fields(b, path)
                  if (x !== y) return x > y ? order : -order
                }
                return 0
              })
              return { data: matches.slice(0, limit).map(row => projected(row, projection)) }
            }
          }
        }
      }
    },
    runTransaction(work) { return work(this) }
  }
  return { repo: createRepository(db), reads, expectLosses(n) { pendingLosses = n } }
}

test('成绩在事务内直接累加，夺地和仅增加里程时分别保留另一项的达成时间', async () => {
  const { repo, reads } = database()
  const base = { board: 'national', subject: 'runner' }
  const add = (area_units, distance_units, run, time) => repo.transaction(tx =>
    tx.incrementScore('score', { ...base, area_units, distance_units }, run, time))
  await add(100, 0, 'first', 10)
  await add(0, 600, 'second', 20)
  await add(-30, 0, 'third', 30)
  assert.deepEqual(reads, [])
  assert.deepEqual(await repo.getScore('score'), { _id: 'score', ...base, last_run_id: 'third',
    area_units: 70, distance_units: 600, area_reached_at: 30, distance_reached_at: 20 })
})

test('running routes use the WeChat caller, preserve map ownership and keep tracks private', async () => {
  const { repo } = database()
  const grid = new Grid()
  const accounts = createAccounts(repo, {
    uploadFile: async ({ cloudPath }) => ({ fileID: 'cloud://test/' + cloudPath }),
    deleteFile: async ({ fileList }) => ({ fileList: fileList.map(fileID => ({ fileID, status: 0 })) })
  })
  const handle = createHandler(grid, createRuns(repo, grid), accounts, undefined, () => 1120)
  const alice = { APPID: 'demo', OPENID: 'alice' }
  const bob = { APPID: 'demo', OPENID: 'bob' }
  const avatar_base64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgaGAAAAEEAIFw9selAAAAAElFTkSuQmCC'
  const call = (action, fields, identity = alice) => handle({ action, ...fields }, identity)
  for (const identity of [{}, alice]) {
    for (const [action, fields] of [['map', {}], ['leaderboard', {}], ['leaderboard', { scope: 'province' }], ['me', {}]]) {
      const { error } = await call(action, { ...fields, ...alice }, identity)
      assert.equal(error.status, 401, action)
      assert.equal(error.code, 'login_required', action)
    }
  }
  assert.equal((await call('signIn', alice, {})).error.code, 'login_required')
  const account = await call('signIn', bob)
  assert.ok(account.player_id, JSON.stringify(account))
  assert.equal(account.player_id, playerId(alice))
  assert.equal(account.avatar_url, '')
  const other = await call('login', { avatar_base64 }, bob)
  const expected = { expected_player: account.player_id }
  for (const action of ['signIn', 'login', 'map', 'leaderboard', 'me', 'start', 'append', 'finish', 'getRun', 'logout', 'updateAvatar', 'updateNickname',
    'achievements', 'recordShare', 'lossReports', 'lossReportBoundary', 'subscribeLossNotice', 'shareStandings']) {
    const { error } = await call(action, expected, bob)
    assert.equal(error.status, 409, action)
    assert.equal(error.code, 'account_changed', action)
  }
  assert.equal((await call('me', expected, {})).error.code, 'login_required')
  assert.equal((await call('me', expected)).player_id, account.player_id)
  assert.equal((await call('me', {}, bob)).avatar_url, other.avatar_url)
  assert.deepEqual((await call('map', expected)).territories, [])
  assert.deepEqual(await call('leaderboard', expected), { period: 'day', metric: 'area', rank_limit: 500, entries: [] })
  const points = [[0,0], [100,0], [100,100], [0,100], [0,0]].map(([x,y], i) =>
    ({ ...grid.toGeo(x, y), accuracy: 3, timestamp: 1000 + i * 30 }))
  const run_id = 'native-demo'
  const run = await call('start', { run_id, first_point: points[0], player_id: 'other' })
  assert.equal(run.player_id, account.player_id)
  assert.equal((await call('getRun', { run_id, ...alice }, bob)).error.code, 'run_not_found')
  assert.equal((await call('append', { run_id, points: points.slice(1) })).point_count, 5)
  const result = await call('finish', { run_id, ended_at: 1120 })
  assert.equal(result.area_m2, 10000)
  assert.equal((await call('shareStandings', { run_id }, {})).error.code, 'login_required')
  assert.equal((await call('shareStandings', { run_id, player_id: account.player_id }, bob)).error.code, 'run_not_found')
  assert.equal((await call('shareStandings', { run_id: '$bad' })).error.code, 'invalid_run_id')
  const standings = await call('shareStandings', { run_id, ...expected })
  assert.deepEqual(standings.national.area, { rank: 1, value: 10000 })
  assert.deepEqual(standings.national.distance, { rank: 1, value: Math.round(result.distance_m * 1000) / 1000 })
  assert.equal(standings.provinces[0].display_name, '上海市')
  assert.equal(standings.provinces[0].area_m2, 10000)
  assert.equal(standings.provinces[0].total_area_m2, 10000)
  assert.ok(standings.provinces[0].distance_m > 399)
  assert.equal(standings.provinces[0].total_distance_m, standings.provinces[0].distance_m)
  assert.equal((await call('achievements', {}, {})).error.code, 'login_required')
  assert.equal((await call('recordShare', {}, {})).error.code, 'login_required')
  assert.deepEqual(await call('recordShare', { player_id: other.player_id }), { unlocked: true })
  assert.equal((await call('achievements')).milestones.first_share.value, 1)
  assert.equal((await call('achievements', {}, bob)).milestones.first_share.value, 0)
  assert.equal((await call('achievements', { player_id: other.player_id })).records.peak_area.run_id, run_id)
  assert.equal((await call('achievements', { player_id: account.player_id }, bob)).records.peak_area, null)
  assert.deepEqual((await call('getRun', { run_id, include_points: false })).result.achievement_updates,
    result.achievement_updates)
  assert.deepEqual((await call('getRun', { run_id })).result, result)
  assert.equal((await call('me', {})).area_m2, 10000)
  const [land] = (await call('map', {})).territories
  assert.equal(land.owner_display_name, account.display_name)
  assert.equal(land.owner_avatar_url, account.avatar_url)
  const renamed = await call('updateNickname', { ...expected, player_id: other.player_id, nickname: ' 河边跑者 ' })
  assert.deepEqual(renamed, { ...account, display_name: '河边跑者' })
  assert.equal((await call('me')).display_name, renamed.display_name)
  assert.equal((await call('me', {}, bob)).display_name, other.display_name)
  assert.equal((await call('map', {})).territories[0].owner_display_name, renamed.display_name)
  assert.deepEqual(await call('leaderboard', {}), {
    period: 'day', metric: 'area', rank_limit: 500, entries: [{
      rank: 1, player_id: account.player_id, display_name: renamed.display_name,
      avatar_url: account.avatar_url, value: 10000
    }]
  })
  assert.deepEqual(await call('leaderboard', {scope:'province'}), {
    period: 'day', metric: 'area', entries: [{ rank:1, region_code:'310000', display_name:'上海市', value:10000 }]
  })
  assert.equal((await call('leaderboard', {scope:'province',region_code:'310000'})).error.code, 'invalid_region')
  assert.equal((await call('leaderboard', {scope:'city'})).error.code, 'invalid_scope')
  assert.equal((await call('leaderboard', {period:'year'})).error.code, 'invalid_period')
  assert.equal((await call('map', { bounds: {} })).error.code, 'invalid_region')
  await call('logout')
  for (const action of ['login', 'map', 'leaderboard']) {
    assert.equal((await call(action, expected)).error.code, 'login_required')
  }
  assert.deepEqual(await call('signIn'), renamed)
  assert.equal((await call('me')).area_m2, 10000)
})

test('补传失地战报和微信提醒都按易主时间发送给原领主，重试完赛后各一条', async t => {
  const published = Date.parse('2026-05-02T08:15:37.123+08:00')
  t.mock.method(Date, 'now', () => published)
  const { repo } = database()
  const grid = new Grid()
  const first = { APPID: 'demo', OPENID: 'first' }, second = { APPID: 'demo', OPENID: 'second' }
  for (const [context, name] of [[first, '甲'], [second, '乙']]) {
    await repo.set('a' + playerId(context).slice(3, 34), { avatar_url: 'cloud://avatar', display_name: name, runner_number: 1 })
  }
  const delivered = []
  const env = { LOSS_NOTICE_TEMPLATE_ID: 'test-template' }
  const notices = createLossNotices(repo, {
    openapi: () => ({ subscribeMessage: { send: message => { delivered.push(message); return { errCode: 0 } } } })
  }, { env })
  const handle = createHandler(grid, createRuns(repo, grid, { env }), createAccounts(repo, {}), notices)
  const call = (context, action, fields) => handle({ action, ...fields }, context)
  assert.equal((await call({}, 'lossReports')).error.code, 'login_required')
  const grant = { template_id: 'test-template', grant_id: 'approved-once', env_version: 'trial', openid: second.OPENID }
  assert.equal((await call(first, 'subscribeLossNotice', grant)).subscribed, true)
  async function run(context, run_id, step) {
    const points = [[0,0], [100,0], [100,100], [0,100], [0,0]].map(([x,y], i) =>
      ({ ...grid.toGeo(x, y), accuracy: 3, timestamp: 1000 + i * step }))
    const ended_at = points.at(-1).timestamp
    await call(context, 'start', { run_id, first_point: points[0] })
    return call(context, 'finish', { run_id, ended_at, points })
  }
  await run(first, 'first-claim', 30)
  const win = await run(second, 'next-claim', 25)
  await call(second, 'finish', { run_id: 'next-claim', ended_at: 1100 })
  const inbox = await call(first, 'lossReports')
  assert.equal(inbox.reports.length, 1)
  assert.equal(inbox.reports[0].challenger_name, '乙')
  assert.equal(inbox.reports[0].area_m2, 10000)
  assert.equal(inbox.reports[0].ended_at, 1100)
  assert.equal(inbox.reports[0].settled_at, published / 1000)
  assert.equal(inbox.notification.subscribed, false)
  assert.equal(inbox.next_cursor, null)
  assert.deepEqual((await call(second, 'lossReports', { player_id: playerId(first) })).reports, [])
  const selected = { report_id: inbox.reports[0].id, region_index: 0 }
  const query = (who, changes) => call(who, 'lossReportBoundary', { ...selected, ...changes })
  const expected = { geometry: win.outcomes.find(part => part.outcome === 'captured').geometry }
  assert.deepEqual(await query(first), expected)
  assert.deepEqual(Object.keys((await repo.lossReportRows(playerId(first), null, 20))[0]).sort(), ['loss_revision', 'report'])
  assert.equal((await query({}, {})).error.code, 'login_required')
  assert.equal((await query(second, { player_id: playerId(first) })).error.code, 'report_not_found')
  assert.equal((await query(first, { region_index: 1 })).error.code, 'invalid_region_index')
  assert.equal((await query(first, { region_index: -1 })).error.code, 'invalid_region_index')
  assert.equal((await query(first, { report_id: 'park-map' })).error.code, 'invalid_report_id')
  await run(first, 'recapture', 20)
  assert.deepEqual(await query(first), expected)
  const old = await repo.get(selected.report_id)
  delete old.boundaries
  await repo.set(selected.report_id, old)
  assert.deepEqual(await query(first), { geometry: null })
  assert.deepEqual(await notices.dispatch(), { sent: 1 })
  assert.equal(delivered[0].touser, first.OPENID)
  assert.equal(delivered[0].miniprogramState, 'trial')
  assert.equal(delivered[0].data.time3.value, '2026-05-02 08:15')
})


test('全国和省份榜按精确成绩、该指标的达成时间以及主体编号排出连续名次', async () => {
  const { repo } = database()
  for (const board of ['national', 'province']) {
    for (const [subject, units, areaTime, distanceTime] of [
      ['330000', 1000, 1000, 1001], ['310000', 1000, 1000, 1001],
      ['320000', 1000, 1001, 1000], ['340000', 1001, 2000, 2000], ['350000', 0, 900, 900]
    ]) {
      await repo.setScore(scoreKey(board, subject), {
        board, subject, area_units: units, distance_units: units, area_reached_at: areaTime, distance_reached_at: distanceTime
      })
    }
  }
  for (const scope of ['national', 'province']) {
    const area = await repo.scoreBoard('area', scope)
    const distance = await repo.scoreBoard('distance', scope)
    assert.deepEqual(area.entries.map(row => [row.rank, row.subject, row.value]), [
      [1, '340000', 10.01], [2, '310000', 10], [3, '330000', 10], [4, '320000', 10]
    ])
    assert.deepEqual(distance.entries.map(row => [row.rank, row.subject, row.value]), [
      [1, '340000', 1.001], [2, '320000', 1], [3, '310000', 1], [4, '330000', 1]
    ])
  }
})

test('北京时间零点、周一和月初换榜，跨期完赛的距离和领地净增归入结束周期', async () => {
  const { repo } = database()
  const grid = new Grid()
  const runs = createRuns(repo, grid)
  const monday = Date.parse('2024-04-01T00:00:00+08:00') / 1000
  let now = monday - 0.25
  const handle = createHandler(grid, runs, createAccounts(repo, {}), undefined, () => now)
  const first = { APPID: 'periods', OPENID: 'first' }, later = { APPID: 'periods', OPENID: 'later' }
  for (const context of [first, later]) {
    await repo.set('a' + playerId(context).slice(3, 34), {
      runner_number: 1, display_name: context.OPENID, avatar_url: 'cloud://avatar'
    })
  }
  async function finish(context, runId, endedAt, offset, step) {
    const path = [[0, 0], [100, 0], [100, 100], [0, 100], [0, 0]]
    const points = path.map(([x, y], i) => ({
      ...grid.toGeo(x + offset, y), accuracy: 3, timestamp: endedAt - (4 - i) * step
    }))
    await runs.start(playerId(context), runId, points[0].timestamp, points[0])
    await runs.finish(playerId(context), runId, endedAt, points)
  }
  function board(period, metric, scope = 'national') {
    return handle({ action: 'leaderboard', period, metric, scope, include_self: true }, first)
  }

  await finish(first, 'sunday', now, 0, 30)
  assert.equal((await board('day', 'area')).self.value, 10000)
  now = monday
  for (const period of ['day', 'week', 'month']) {
    assert.deepEqual((await board(period, 'distance')).entries, [])
  }
  // 乙在午夜结束，夺得甲的半块地并新占另一半。省内覆盖只增加新占的部分。
  await finish(later, 'monday', now, 50, 20)
  await runs.finish(playerId(later), 'monday', now)
  for (const period of ['day', 'week', 'month']) {
    const area = await board(period, 'area')
    assert.equal(area.period, period)
    assert.deepEqual(area.entries.map(row => [row.display_name, row.value]), [['later', 10000]])
    assert.deepEqual(area.self, { player_id: playerId(first), rank: null, value: 0 })
    assert.equal((await board(period, 'area', 'province')).entries[0].value, 5000)
    assert.equal((await board(period, 'distance', 'province')).entries[0].value, 400)
  }
  now += 86400
  await finish(first, 'tuesday', now, 250, 30)
  assert.equal((await board('day', 'area')).self.value, 10000)
  assert.deepEqual((await board('week', 'area')).self, { player_id: playerId(first), rank: 2, value: 5000 })
  now = monday + 7 * 86400
  assert.deepEqual((await board('week', 'area')).entries, [])
  assert.equal((await board('month', 'area')).self.value, 5000)
  assert.equal((await board('month', 'distance', 'province')).entries[0].value, 800)
})

test('全国榜未满时复用榜单判断名次和零分，未登录请求在读榜前拦截', async () => {
  const { repo, reads } = database()
  const grid = new Grid()
  const handle = createHandler(grid, createRuns(repo, grid), createAccounts(repo, {}), undefined, () => 1120)
  const board = 'national:day:1970-01-01'
  const context = name => ({ APPID: 'test', OPENID: name })
  async function seed(name, distance, loggedIn = true, reachedAt = 1000) {
    const subject = playerId(context(name))
    await repo.set('a' + subject.slice(3, 34), { runner_number: 1, avatar_url: loggedIn ? 'cloud://avatar' : '' })
    await repo.setScore(scoreKey(board, subject), { board, subject, distance_units: distance, area_units: 0, distance_reached_at: reachedAt })
    return subject
  }
  const viewer = await seed('viewer', 750)
  const tied = await seed('tied', 750, true, 1001)
  const top = await seed('top', 100000)
  for (let i = 0; i < 49; i++) await seed('runner' + i, 1000)
  await seed('logged-out', 500, false)
  await seed('zero', 0)
  async function call(identity, fields = {}) {
    reads.length = 0
    return handle({ action: 'leaderboard', metric: 'distance', include_self: true, ...fields }, identity)
  }
  const own = await call(context('viewer'), { expected_player: viewer })
  assert.deepEqual(own.self, { player_id: viewer, rank: 51, value: 0.75 })
  assert.deepEqual(reads, ['running_state:doc', board, 53])
  assert.deepEqual((await call(context('tied'))).self, { player_id: tied, rank: 52, value: 0.75 })
  assert.deepEqual(await call(context('viewer'), { offset: 999999 }), own)
  assert.deepEqual((await call(context('top'))).self, { player_id: top, rank: 1, value: 100 })
  assert.deepEqual((await call(context('viewer'), { metric: 'area' })).self, { player_id: viewer, rank: null, value: 0 })
  assert.deepEqual(reads, ['running_state:doc', board])
  assert.equal((await call(context('zero'))).self.rank, null)
  assert.deepEqual(reads, ['running_state:doc', board, 53])
  assert.equal((await call(context('logged-out'))).error.code, 'login_required')
  assert.deepEqual(reads, ['running_state:doc'])
  assert.equal((await call({}, { expected_player: viewer })).error.code, 'login_required')
  assert.deepEqual(reads, [])
  assert.equal((await call(context('top'), { expected_player: viewer })).error.code, 'account_changed')
  assert.deepEqual(reads, [])
  assert.equal((await call(context('top'), { scope: 'province' })).self, undefined)
  assert.deepEqual(reads, ['running_state:doc', 'province:day:1970-01-01'])
})

test('榜单读取资料期间本人刚好完赛，名次和榜单使用同一次查询的成绩', async t => {
  const { repo } = database()
  const grid = new Grid(), runs = createRuns(repo, grid), accounts = createAccounts(repo, {})
  const context = { APPID: 'cap', OPENID: 'viewer' }
  const { player_id } = await accounts.signIn(context)
  const board = 'national:day:1970-01-01'
  for (let i = 0; i < 500; i++) {
    const subject = playerId({ APPID: 'cap', OPENID: 'runner' + i })
    await repo.set('a' + subject.slice(3, 34), { runner_number: i + 2, avatar_url: '' })
    await repo.setScore(scoreKey(board, subject), { board, subject, distance_units: 500000, distance_reached_at: 1000 })
  }
  const handle = createHandler(grid, runs, accounts, undefined, () => 1400)
  const query = () => handle({ action: 'leaderboard', metric: 'distance', include_self: true }, context)
  await runs.start(player_id, 'concurrent', 1000, { ...grid.origin, accuracy: 5, timestamp: 1000 })
  const profiles = accounts.publicProfiles
  t.mock.method(accounts, 'publicProfiles', async players => {
    await runs.finish(player_id, 'concurrent', 1400, [{ ...grid.toGeo(1000, 0), accuracy: 5, timestamp: 1400 }])
    return profiles(players)
  }, { times: 1 })
  const before = await query()
  assert.equal(before.entries[0].value, 500)
  assert.deepEqual(before.self, { player_id, value: 0, rank: null })
  const after = await query()
  assert.equal(after.entries[0].player_id, player_id)
  assert.deepEqual(after.self, { player_id, value: 1000, rank: 1 })
})

test('榜满时只关联榜外本人成绩，待扣面积影响排名和榜外数值', async () => {
  const { repo, reads, expectLosses } = database()
  const grid = new Grid()
  const now = Date.parse('2024-04-03T12:00:00+08:00') / 1000
  const handle = createHandler(grid, createRuns(repo, grid), createAccounts(repo, {}), undefined, () => now)
  const weekly = 'national:week:2024-04-01'
  const context = name => ({ APPID: 'cap', OPENID: name })
  async function add(name, units, areaTime = 1000, distanceTime = 1000) {
    const subject = playerId(context(name))
    await repo.set('a' + subject.slice(3, 34), { runner_number: 1, display_name: name, avatar_url: 'cloud://avatar' })
    await repo.setScore(scoreKey(weekly, subject), {
      board: weekly, subject, area_units: units, distance_units: units, area_reached_at: areaTime, distance_reached_at: distanceTime
    })
    return { name, subject }
  }
  for (let i = 0; i < 499; i++) await add('leading' + i, 1000)
  const earlyArea = await add('earlyArea', 500, 1000, 1001)
  const earlyDistance = await add('earlyDistance', 500, 1001, 1000)
  const outside = await add('outside', 100)
  const zero = await add('zero', 0)
  for (const metric of ['area', 'distance']) {
    async function call(runner) {
      reads.length = 0
      return handle({ action: 'leaderboard', metric, period: 'week', include_self: true }, context(runner.name))
    }
    const [earlier, later] = metric === 'area' ? [earlyArea, earlyDistance] : [earlyDistance, earlyArea]
    const board = await call(earlier)
    assert.equal(board.entries.length, 500)
    assert.equal(board.rank_limit, 500)
    assert.equal('has_more' in board, false)
    assert.deepEqual(reads, ['running_state:doc', weekly, 100, 100, 100, 100, 100])
    const ids = new Set(board.entries.map(row => row.player_id))
    assert.equal(ids.size, 500)
    assert.equal(ids.has(later.subject), false)
    assert.equal(board.entries[498].rank, 499)
    const last = board.entries[499]
    assert.equal(last.player_id, earlier.subject)
    assert.equal(last.display_name, earlier.name)
    assert.equal(last.rank, 500)
    assert.deepEqual(board.self, { player_id: earlier.subject, rank: 500, value: last.value })
    const extraRead = ['running_state:doc', weekly, 'running_scores:lookup', 100, 100, 100, 100, 100]
    assert.deepEqual((await call(later)).self, { player_id: later.subject, rank: null, outside_limit: true, value: last.value })
    assert.deepEqual(reads, extraRead)
    assert.deepEqual((await call(outside)).self, {
      player_id: outside.subject, rank: null, value: metric === 'area' ? 1 : 0.1, outside_limit: true
    })
    assert.deepEqual(reads, extraRead)
    assert.deepEqual((await call(zero)).self, { player_id: zero.subject, rank: null, value: 0 })
    assert.deepEqual(reads, extraRead)
  }

  expectLosses(1)
  async function afterLoss(viewer) {
    reads.length = 0
    const pending = { losses: new Map([[viewer.subject, -50]]), at: 2000 }
    return repo.scoreBoard('area', 'national', 'week:2024-04-01', pending, viewer.subject)
  }
  const demoted = await afterLoss(earlyArea)
  assert.equal(demoted.entries.at(-1).subject, earlyDistance.subject)
  assert.deepEqual(demoted.self, { rank: null, value: 4.5, outside_limit: true })
  assert.deepEqual(reads, [weekly])
  const below = await afterLoss(outside)
  assert.deepEqual(below.self, { rank: null, value: 0.5, outside_limit: true })
  assert.deepEqual(reads, [weekly, 'running_scores:lookup'])
})

test('个人跑步从有效里程满 300 米起记，按北京时间归档并汇总跨年周、闰月和分块结算', async () => {
  const { repo } = database()
  const grid = new Grid()
  const owner = { APPID: 'diary', OPENID: 'owner' }, other = { APPID: 'diary', OPENID: 'other' }
  const player = playerId(owner), stranger = playerId(other)
  for (const id of [player, stranger]) {
    await repo.set('a' + id.slice(3, 34), { runner_number: 1, avatar_url: 'cloud://avatar', display_name: '跑者' })
  }
  let now = Date.parse('2025-01-01T00:00:01+08:00') / 1000
  const handle = createHandler(grid, createRuns(repo, grid), createAccounts(repo, {}), undefined, () => now)
  const call = (action, fields = {}, ctx = owner) => handle({ action, ...fields }, ctx)
  const epoch = time => Date.parse(time + '+08:00') / 1000
  const empty = await call('runStats')
  assert.equal(empty.lifetime.count, 0)
  assert.equal(empty.lifetime.avg_pace_s_per_km, null)
  assert.equal(empty.buckets.length, 7)

  async function seed(run_id, date, distance_m, duration_s, { packed, player_id = player, best_split_s_per_km = null } = {}) {
    const ended_at = epoch(date)
    const value = { distance_m, duration_s, pace_s_per_km: distance_m ? Math.round(1000 * duration_s / distance_m) : null,
      best_split_s_per_km, valid_loop: false }
    const result = packed ? { blocks: ['blob-' + run_id] } : { value }
    if (packed) await repo.set(result.blocks[0], { bytes: Buffer.from(JSON.stringify(value)).toString('base64') })
    await repo.set(run_id, { run_id, player_id, ended_at, started_at: ended_at - duration_s, result })
  }
  await seed('leap', '2024-02-29T23:59:59', 500, 125)
  await seed('sunday', '2024-12-29T23:59:59.999', 700, 420)
  await seed('monday', '2024-12-30T00:00:00', 1200, 540, { packed: true, best_split_s_per_km: 420 })
  const endedAt = epoch('2024-12-31T23:59:59')
  const cases = [['standing', 0, 60], ['short', 299.99, 60], ['fast-short', 200, 20], ['boundary', 300, 60], ['too-fast', 400, 60]]
  for (const [run_id, meters, seconds] of cases) {
    const first = { ...grid.toGeo(0, 0), accuracy: 5, timestamp: endedAt - seconds }
    const points = [{ ...grid.toGeo(meters, 0), accuracy: 5, timestamp: endedAt }]
    await call('start', { run_id, first_point: first })
    await call('append', { run_id, points })
    const result = await call('finish', { run_id, ended_at: endedAt })
    if (meters >= 300) {
      assert.equal(result.distance_m, meters)
      assert.equal(result.valid_loop, false)
      assert.equal(result.pace_anomaly, run_id === 'too-fast')
      assert.deepEqual((await call('getRun', { run_id, include_points: false })).result, result)
    } else {
      const expected = { recorded: false, run_id, player_id: player }
      if (run_id === 'fast-short') expected.pace_anomaly = true
      assert.deepEqual(result, expected)
      assert.equal((await call('start', { run_id, first_point: first })).status, 'finished')
      assert.equal((await call('append', { run_id, points })).error.code, 'run_finished')
      for (const include_points of [false, true]) {
        assert.equal((await call('getRun', { run_id, include_points })).error.code, 'run_not_found')
      }
    }
    assert.deepEqual(await call('finish', { run_id, ended_at: endedAt + 100 }), result)
  }
  assert.equal((await call('achievements')).milestones.total_distance.value, 700)
  assert.equal((await call('leaderboard', { metric: 'distance', period: 'week' })).entries[0].value, 700)
  await seed('new-year', '2025-01-01T00:00:00', 3000, 900, { best_split_s_per_km: 285 })
  await seed('unrelated', '2025-01-01T00:00:00', 8000, 100, { player_id: stranger })
  await repo.set('live', { run_id: 'live', player_id: player, ended_at: null, result: null })

  const weekly = await call('runStats', { player_id: stranger })
  assert.deepEqual([weekly.start, weekly.end], ['2024-12-30', '2025-01-05'])
  assert.deepEqual(weekly.summary, { count: 4, distance_m: 4900, duration_s: 1560,
    avg_distance_m: 1225, longest_distance_m: 3000, best_pace_s_per_km: 150, avg_pace_s_per_km: 318 })
  assert.deepEqual(weekly.buckets.map(b => b.count), [1,2,1,0,0,0,0])
  assert.deepEqual(weekly.buckets[0], { key: '2024-12-30', count: 1, distance_m: 1200, duration_s: 540 })
  assert.equal(weekly.lifetime.count, 6)
  assert.equal(weekly.lifetime.distance_m, 6100)
  assert.deepEqual((await call('me')).running_summary, weekly.lifetime)
  const monthly = await call('runStats', { period: 'month', offset: -11 })
  assert.equal(monthly.end, '2024-02-29')
  assert.equal(monthly.buckets.length, 29)
  assert.equal(monthly.buckets[28].count, 1)
  const annual = await call('runStats', { period: 'year', offset: -1 })
  assert.equal(annual.buckets.length, 12)
  assert.equal(annual.buckets[11].key, '2024-12')
  assert.equal(annual.buckets[11].count, 4)
  const december = await call('runHistory', { period: 'year', start: annual.start, bucket: '2024-12' })
  assert.deepEqual(december.runs.map(r => r.run_id), ['too-fast', 'boundary', 'monday', 'sunday'])
  assert.equal(december.runs[0].pace_anomaly, true)
  assert.equal(december.runs[1].pace_anomaly, false)
  assert.equal(december.runs[1].best_split_s_per_km, null)
  const { pace_anomaly, ...mondayRun } = december.runs[2]
  assert.equal(pace_anomaly, undefined)
  assert.deepEqual(mondayRun, { run_id: 'monday', ended_at: epoch('2024-12-30T00:00:00'),
    distance_m: 1200, duration_s: 540, pace_s_per_km: 450, best_split_s_per_km: 420, valid_loop: false })
  assert.equal(december.next_cursor, null)
  now += 7 * 86400
  const weekRuns = (await call('runHistory', { period: 'week', start: weekly.start })).runs
  assert.equal(weekRuns.length, 4)
  assert.deepEqual([weekRuns[0].pace_s_per_km, weekRuns[0].best_split_s_per_km], [300, 285])
  assert.equal((await call('runStats', { offset: 1 })).error.code, 'invalid_offset')
  assert.equal((await call('runStats', { period: 'day' })).error.code, 'invalid_period')
  assert.equal((await call('runHistory', { bucket: '2025-02-30' })).error.code, 'invalid_bucket')
  assert.equal((await call('runHistory', { start: '2025-01-01' })).error.code, 'invalid_start')
  assert.equal((await call('runHistory', { cursor: '{}' })).error.code, 'invalid_cursor')
  for (const action of ['runStats', 'runHistory']) {
    assert.equal((await call(action, {}, {})).error.code, 'login_required')
    assert.equal((await call(action, { expected_player: player }, other)).error.code, 'account_changed')
  }
})

test('同一完赛时间按编号稳定翻页，明细查询可以省略轨迹并保留完整分块结算', async t => {
  const { createHash } = require('node:crypto')
  const { repo } = database()
  const grid = new Grid()
  const who = { APPID: 'diary', OPENID: 'runner' }, player = playerId(who)
  await repo.set('a' + player.slice(3, 34), { runner_number: 1, avatar_url: 'cloud://avatar', display_name: '跑者' })
  const ended_at = Date.parse('2026-11-24T10:00:00+08:00') / 1000
  const run = { player_id: player, ended_at, started_at: ended_at - 960, point_count: 3,
    points: { blocks: [{ id: 'unread-track', count: 3, last: ended_at }], tail: [] } }
  const stats = { distance_m: 2000, duration_s: 960, pace_s_per_km: 480, best_split_s_per_km: 445, valid_loop: false }
  const full = { ...stats, reason_messages: ['轨迹未闭合'], outcomes: [] }
  await repo.set('result-block', { bytes: Buffer.from(JSON.stringify(full)).toString('base64') })
  const key = id => 'r' + createHash('sha256').update(id).digest('hex').slice(0, 31)
  for (let i = 0; i < 23; i++) {
    const id = 'tie-' + String(i).padStart(2, '0')
    await repo.set(key(id), { ...run, run_id: id, result: { value: stats, blocks: ['result-block'] } })
  }
  const handle = createHandler(grid, createRuns(repo, grid), createAccounts(repo, {}), undefined, () => ended_at)
  const call = (action, fields) => handle({ action, ...fields }, who)
  const history = t.mock.method(repo, 'personalRunRows')
  const week = await call('runStats')
  assert.equal(week.summary.count, 23)
  assert.deepEqual((await call('me')).running_summary, week.lifetime)
  assert.equal(history.mock.callCount(), 0, '分块结算已有统计摘要，无需再查历史明细')
  const first = await call('runHistory', { bucket: '2026-11-24' })
  assert.equal(first.runs.length, 20)
  assert.equal(first.runs[0].run_id, 'tie-22')
  await repo.set(key('newer'), { ...run, run_id: 'newer', ended_at: ended_at + 1, result: { value: stats } })
  const next = await call('runHistory', { bucket: '2026-11-24', cursor: first.next_cursor })
  assert.deepEqual(next.runs.map(r => r.run_id), ['tie-02', 'tie-01', 'tie-00'])
  assert.ok([...first.runs, ...next.runs].every(row => row.pace_s_per_km === 480 && row.best_split_s_per_km === 445))
  assert.equal(next.next_cursor, null)
  const record = await call('getRun', { run_id: 'tie-01', include_points: false })
  assert.equal('points' in record, false)
  assert.deepEqual(record.result, full)
  assert.equal((await call('getRun', { run_id: 'tie-01' })).error.code, 'storage_unavailable')
})

test('个人资料只为微信登录账号的当前头像签发 COS 地址，签名失败仍可读取资料和统计', async () => {
  const { repo } = database()
  const grid = new Grid()
  const alice = { APPID: 'profile', OPENID: 'a' }, bob = { APPID: 'profile', OPENID: 'b' }
  const ownFile = 'cloud://env.bucket/running-avatars/alice.jpg'
  const otherFile = 'cloud://env.bucket/running-avatars/bob.jpg'
  for (const [context, file] of [[alice, ownFile], [bob, otherFile]]) {
    await repo.set('a' + playerId(context).slice(3, 34), { runner_number: 1, display_name: '跑者', avatar_url: file })
  }

  const url = 'https://bucket.cos.example/running-avatars/alice.jpg?signature=test'
  const signed = []
  let response = { fileList: [{ fileID: ownFile, status: 0, tempFileURL: url }] }
  const cloud = { async getTempFileURL(options) {
    signed.push(options)
    if (response instanceof Error) throw response
    return response
  } }
  const handle = createHandler(grid, createRuns(repo, grid), createAccounts(repo, cloud))
  const call = (context, fields) => handle({ action: 'me', ...fields }, context)
  assert.equal((await call({}, { fileID: ownFile })).error.code, 'login_required')
  assert.equal((await call(bob, { expected_player: playerId(alice) })).error.code, 'account_changed')
  assert.equal(signed.length, 0)
  const account = await call(alice, { fileID: otherFile, avatar_url: otherFile, player_id: playerId(bob) })
  assert.deepEqual(signed, [{ fileList: [{ fileID: ownFile, maxAge: 600, urlType: 'COS_URL' }] }])
  assert.equal(account.avatar_url, ownFile)
  assert.equal(account.avatar_display_url, url)
  assert.equal(account.running_summary.count, 0)

  for (const failure of [
    { fileList: [{ fileID: ownFile, status: 1, tempFileURL: '' }] },
    { fileList: [{ fileID: otherFile, status: 0, tempFileURL: url }] },
    new Error('云存储超时')
  ]) {
    response = failure
    assert.deepEqual(await call(alice), { ...account, avatar_display_url: '' })
  }
  const empty = { APPID: 'profile', OPENID: 'empty' }
  await handle({ action: 'signIn' }, empty)
  const previousCalls = signed.length
  assert.equal((await call(empty)).avatar_display_url, '')
  assert.equal(signed.length, previousCalls)
})

test('完赛接口在领地计算中断后仍可查到轨迹、统计和历史，后台恢复只刷新领地', async t => {
  let now = 1740000000000
  t.mock.method(Date, 'now', () => now)
  t.mock.method(console, 'warn', () => {})
  const { repo } = database()
  const grid = new Grid()
  const runs = createRuns(repo, grid)
  const handle = createHandler(grid, runs, createAccounts(repo, {}))
  const run_id = 'finish-after-map-failure'
  const call = (action, fields) => handle({ action, run_id, ...fields }, { APPID: 'demo', OPENID: 'runner' })
  await call('signIn')
  const points = [[0,0], [100,0], [100,100], [0,100], [0,0]].map(([x,y], i) =>
    ({ ...grid.toGeo(x, y), accuracy: 3, timestamp: now / 1000 - 120 + i * 30 }))
  await call('start', { first_point: points[0] })
  t.mock.method(grid, 'measureArea', () => { throw Error('polygon error') }, { times: 1 })
  const pending = await call('finish', { points, ended_at: now / 1000 })
  assert.ok(pending.land_pending)
  assert.equal(pending.distance_m, 400)
  assert.equal(pending.duration_s, 120)
  assert.equal(pending.pace_s_per_km, 300)
  assert.deepEqual((await call('getRun')).points, points)
  assert.deepEqual((await call('getRun', { include_points: false })).result, pending)
  assert.equal((await call('runHistory')).runs[0].land_pending, true)
  const summary = (await call('me')).running_summary
  assert.equal(summary.count, 1)
  assert.equal(summary.distance_m, 400)
  now += 60000
  assert.equal((await call('dispatchLandSettlements')).error.code, 'not_found')
  assert.deepEqual(await createRuns(repo, new Grid()).dispatchLandSettlements(), { completed: 1, retry: 0 })
  const complete = await call('finish', { ended_at: now / 1000 })
  assert.equal(complete.land_pending, undefined)
  assert.equal(complete.area_m2, 10000)
  assert.equal(complete.ended_at, pending.ended_at)
  assert.deepEqual((await call('getRun', { include_points: false })).result, complete)
  assert.deepEqual((await call('me')).running_summary, summary)
  const history = await call('runHistory')
  assert.equal(history.runs.length, 1)
  assert.equal(history.runs[0].valid_loop, true)
  assert.equal(history.runs[0].land_pending, undefined)
})

async function runApi(run_id, options) {
  const { repo, reads } = database()
  const grid = new Grid()
  const runs = createRuns(repo, grid, options)
  const handle = createHandler(grid, runs, createAccounts(repo, {}))
  const call = (action, fields) => handle({ action, run_id, ...fields }, { APPID: 'demo', OPENID: 'runner' })
  const { player_id } = await call('signIn')
  reads.length = 0
  return { repo, reads, grid, runs, call, player_id }
}

test('增量轨迹分批上传 3600 点，修正后清理旧块，舍弃后清空全部轨迹块', async t => {
  const { repo, reads, call } = await runApi('stationary')
  const key = 'r' + require('node:crypto').createHash('sha256').update('stationary').digest('hex').slice(0, 31)
  const points = Array.from({ length: 3600 }, (_, timestamp) => ({ latitude: 31, longitude: 121, accuracy: 5, timestamp }))
  await call('start', { first_point: points[0] })
  const transactions = t.mock.method(repo, 'transaction')
  for (let i = 0; i < points.length; i += 120) {
    assert.equal((await call('append', { points: points.slice(i, i + 120) })).point_count, i + 120)
  }
  assert.deepEqual(reads.filter(Number.isInteger), [])
  assert.ok(transactions.mock.callCount() <= 4, '顺序追加只在合并重复起点或封块时需要事务')
  const ids = async () => (await repo.get(key)).points.blocks.map(block => block.id)
  const before = await ids()
  points[123].accuracy = 1
  await call('append', { points: [points[123]] })
  const after = await ids()
  assert.notEqual(after[0], before[0])
  assert.deepEqual(after.slice(1), before.slice(1))
  assert.equal(await repo.get(before[0]), null)
  assert.deepEqual((await call('getRun')).points, points)
  assert.equal((await call('finish', { ended_at: 3600 })).recorded, false)
  assert.equal((await repo.getDocuments(after)).size, 0)
  assert.equal((await repo.get(key)).points, undefined)
})

test('顺序追加遇到并发补点会重新合并，遇到已完赛的版本不会再写轨迹', async t => {
  const { repo, grid, call } = await runApi('tail-race')
  const point = (timestamp, x, accuracy = 5) => ({ ...grid.toGeo(x, 0), timestamp, accuracy })
  const first = point(0, 0), better = point(60, 200, 2), last = point(120, 400)
  await call('start', { first_point: first })
  const append = repo.appendTail
  t.mock.method(repo, 'appendTail', async (...args) => {
    await call('append', { points: [better] })
    return append(...args)
  }, { times: 1 })
  const batch = [point(60, 215), last]
  assert.equal((await call('append', { points: batch })).point_count, 3)
  assert.equal((await call('append', { points: batch })).point_count, 3)
  t.mock.method(repo, 'appendTail', async (...args) => {
    assert.equal((await call('finish', { ended_at: 120 })).distance_m, 400)
    return append(...args)
  }, { times: 1 })
  assert.equal((await call('append', { points: [point(130, 440)] })).error.code, 'run_finished')
  assert.deepEqual((await call('getRun')).points, [first, better, last])
})

test('长跑分页逐页还原 14400 点和超大结算，拒绝失效、非法或错用的游标', async () => {
  const run_id = 'paged'
  const { runs, call, player_id, reads } = await runApi(run_id)
  // A long jump per sample produces enough distinct kilometre marks to page the receipt.
  const points = Array.from({ length: 14400 }, (_, timestamp) =>
    ({ latitude: 0, longitude: timestamp % 2 ? 0.021 : 0, timestamp, accuracy: 3 }))
  await call('start', { first_point: points[0] })
  await call('append', { points })
  const live = await call('getRun')
  assert.ok(live.next_cursor)
  const receipt = await call('finish', { ended_at: 14400 })
  assert.ok(receipt.result_cursor)
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 1024 * 1024)
  reads.length = 0
  assert.deepEqual(await call('finish', { ended_at: 14400 }), receipt)
  assert.deepEqual(reads.filter(Number.isInteger), [], '重复完赛直接读摘要，不加载结算明细块')
  for (const fields of [{ cursor: live.next_cursor }, { cursor: 'bad' }]) {
    assert.equal((await call('getRun', fields)).error.code, 'invalid_cursor')
  }
  async function collect(cursor, include_points) {
    const pages = []
    do {
      const page = await call('getRun', { cursor, include_points })
      assert.ok(Buffer.byteLength(JSON.stringify(page)) < 1024 * 1024)
      pages.push(page)
      assert.ok(pages.length < 10)
      cursor = page.next_cursor
    } while (cursor)
    assert.ok(pages.length > 1)
    return pages
  }
  const track = await collect(undefined, true)
  assert.deepEqual(track[0].result, receipt)
  assert.deepEqual(track.flatMap(page => page.points), points)
  const wrong = await call('getRun', { cursor: track[0].next_cursor, include_points: false })
  assert.equal(wrong.error.code, 'invalid_cursor')
  const chunks = await collect(receipt.result_cursor, false)
  const result = Buffer.concat(chunks.map(page => Buffer.from(page.result_chunk, 'base64')))
  assert.deepEqual(JSON.parse(result.toString()), await runs.finish(player_id, run_id, 14400))
})

test('地图查询对 250 位领主去重分三批读取，重复领主与地块顺序保持一致', async () => {
  const { buildLandIndex } = require('../cloudfunctions/running/land-index')
  const { repo, reads, grid, call } = await runApi('map')
  const owners = Array.from({ length: 250 }, (_, i) => playerId({ APPID: 'demo', OPENID: 'owner' + i }))
  for (let i = owners.length - 1; i >= 0; i--) {
    await repo.set('a' + owners[i].slice(3, 34), { runner_number: i + 1, display_name: '领主' + i, avatar_url: '' })
  }
  const lands = [...owners, owners[3], owners[198]].map((owner, id) => {
    const x = id * 2
    return { id, owner, pace_s_per_km: 400, shape: [[[x, 0], [x + 1, 0], [x + 1, 1], [x, 1], [x, 0]]] }
  })
  const viewRoot = await buildLandIndex(repo, [], lands, (_, value) => ({ value }))
  await repo.set('park-map', { origin: grid.origin, revision: 1, viewRevision: 1, viewRoot })
  const { territories } = await call('map')
  assert.deepEqual(reads.slice(-3), [100, 100, 50])
  assert.equal(reads[0], 2, '账号和地图版本合并查询')
  assert.ok(!reads.includes('running_state:doc'))
  assert.deepEqual(territories.map(t => [t.id, t.owner, t.owner_display_name]),
    lands.map(({ id, owner }) => [id, owner, '领主' + owners.indexOf(owner)]))
})

test('地图 153 块地只需两轮读取，复用实例后改名、易主、退出和地图清空立即生效', async t => {
  const { updateLandIndex, indexHead } = require('../cloudfunctions/running/land-index')
  const { repo, grid, call, player_id } = await runApi('map-read')
  const owners = [player_id, playerId({ APPID: 'demo', OPENID: 'other' })]
  await repo.set('a' + owners[1].slice(3, 34), { runner_number: 2, display_name: '乙', avatar_url: 'cloud://test/b.jpg' })
  const lands = Array.from({ length: 227 }, (_, id) => {
    const x = id % 17 * 25 + (id >= 153 ? 10000 : 0), y = Math.floor(id / 17) * 25
    return { id, owner: owners[id % 2], pace_s_per_km: 300, settlementOrder: [1, id],
      shape: [[[x, y], [x+20, y], [x+20, y+20], [x, y+20], [x, y]]] }
  })
  const branches = new Map(), pack = (_, value) => ({ value })
  async function publish(previous, removed, added, revision) {
    const viewRoot = await updateLandIndex(repo, previous, removed, added, pack, branches)
    const viewHead = indexHead(viewRoot, branches)
    await repo.set('park-map', { origin: grid.origin, revision, viewRevision: revision, viewRoot, viewHead })
    return viewRoot
  }
  const root = await publish(null, [], lands, 1)
  const events = []
  for (const name of ['getDocuments', 'getProfiles']) {
    const original = repo[name]
    t.mock.method(repo, name, async keys => {
      const label = name === 'getProfiles' ? 'profiles' : keys.includes('park-map') ? 'session' : keys[0][0] + keys.length
      events.push(label)
      await new Promise(resolve => setImmediate(resolve))
      events.push('done')
      return original(keys)
    })
  }
  const cold = await call('map')
  assert.equal(cold.territories.length, 153)
  assert.deepEqual(events.slice(0, 2), ['session', 'done'])
  assert.deepEqual(events.slice(2, 5).sort(), ['profiles', 't100', 't53'])
  assert.deepEqual(events.slice(5), ['done', 'done', 'done'])
  assert.deepEqual(repo.getProfiles.mock.calls[0].arguments[0], ['a' + owners[1].slice(3, 34)])
  events.length = 0
  await call('updateNickname', { nickname: '新昵称' })
  const corner = grid.toGeo(21, 21)
  const mine = await call('map', { bounds: { west: grid.origin.longitude, south: grid.origin.latitude,
    east: corner.longitude, north: corner.latitude } })
  assert.deepEqual(mine.territories.map(land => land.owner_display_name), ['新昵称'])
  assert.deepEqual(events, ['session', 'done'])
  events.length = 0
  const warm = await call('map')
  assert.equal(warm.territories[0].owner_display_name, '新昵称')
  assert.deepEqual(warm.territories.map(row => row.geometry), cold.territories.map(row => row.geometry))
  assert.deepEqual(events, ['session', 'done', 'profiles', 'done'])
  const changed = { ...lands[0], owner: owners[1], pace_s_per_km: 270 }
  await publish(root, [lands[0]], [changed], 2)
  events.length = 0
  const after = await call('map')
  assert.equal(after.territories[0].owner_avatar_url, 'cloud://test/b.jpg')
  assert.equal(after.territories[0].pace_s_per_km, 270)
  assert.deepEqual(events.filter(x => x.startsWith('t')), ['t1'])
  await repo.remove('park-map')
  assert.deepEqual((await call('map')).territories, [])
  await publish(null, [], [changed], 1)
  assert.equal((await call('map')).territories.length, 1)
  await call('logout')
  events.length = 0
  assert.equal((await call('map')).error.code, 'login_required')
  assert.deepEqual(events, ['session', 'done'])
})

test('分享成绩在省榜和领地补算完成前返回两项待处理标记，补算后返回完整贡献', async t => {
  let now = 1740000000000
  t.mock.method(Date, 'now', () => now)
  const { call, grid, runs } = await runApi('share-pending', { inlineProvinceMs: 0 })
  const points = [[0,0], [100,0], [100,100], [0,100], [0,0]].map(([x, y], i) =>
    ({ ...grid.toGeo(x, y), accuracy: 3, timestamp: now / 1000 - 120 + i * 30 }))
  await call('start', { first_point: points[0] })
  await call('finish', { points, ended_at: now / 1000 })
  const pending = await call('shareStandings')
  assert.equal(pending.province_pending, true)
  assert.equal(pending.land_pending, true)
  assert.equal(pending.national.distance.value, 400)
  assert.deepEqual(pending.provinces, [])
  now += 60000
  await runs.dispatchLandSettlements()
  const final = await call('shareStandings')
  assert.equal(final.province_pending, undefined)
  assert.equal(final.land_pending, undefined)
  assert.deepEqual(final.provinces.map(row => [row.region_code, row.distance_m, row.area_m2]), [['310000', 400, 10000]])
})

test('128 人同时失地时分批记账，中断期间查榜、持地、战报与恢复后相同', async t => {
  let now = 1740000000000
  t.mock.method(Date, 'now', () => now)
  t.mock.method(console, 'warn', () => {})
  const { repo, expectLosses } = database()
  const grid = new Grid(), runs = createRuns(repo, grid)
  const start = now / 1000
  async function rectangle(player, x, y, w, h, step) {
    const points = [[x,y], [x+w,y], [x+w,y+h], [x,y+h], [x,y]].map(([a, b], i) =>
      ({ ...grid.toGeo(a, b), accuracy: 3, timestamp: start + i * step }))
    await runs.start(player, player, start, points[0])
    return runs.finish(player, player, start + 4 * step, points)
  }
  for (let i = 0; i < 128; i++) {
    await rectangle('p' + i, i % 16 * 60, Math.floor(i / 16) * 100, 60, 100, 30)
  }
  for (let i = 0; i < 501; i++) {
    const subject = 'other' + i
    await repo.setScore(scoreKey('national', subject), { board: 'national', subject, area_units: 1000 - i, area_reached_at: now })
  }
  // Lose the response after one committed batch. Replaying it would double-debit the owners.
  const transact = repo.transaction
  const calls = []
  let lost = false
  repo.transaction = async work => {
    let n = 0, cursor
    const result = await transact(tx => work(Object.fromEntries(Object.entries(tx).map(([name, fn]) =>
      [name, (...args) => {
        n++
        if (name === 'set' && args[0] === 'park-map') cursor = args[1].transfer?.offset
        return fn(...args)
      }]))))
    calls.push(n)
    if (!lost && cursor) {
      lost = true
      throw Error('commit reply lost')
    }
    return result
  }
  const first = await rectangle('winner', 0, 0, 960, 800, 200)
  assert.equal(first.land_pending, undefined)
  assert.equal(first.outcomes.filter(part => part.outcome === 'captured').length, 128)
  assert.deepEqual(await runs.finish('winner', 'winner', start + 800), first)
  const map = await repo.getMapView('park-map')
  const job = await repo.get(map.transfer.key)
  assert.equal(job.transfers.length, 128)
  assert.equal(map.transfer.offset, 6)
  const { owner, report } = job.transfers.at(-1)
  expectLosses(122)
  const board = await runs.leaderboard('area', 'national', undefined, owner)
  assert.equal(board.entries.length, 500)
  assert.equal(board.entries[0].subject, 'winner')
  assert.equal(board.entries.at(-1).subject, 'other498')
  assert.deepEqual(board.self, { rank: null, value: 0 })
  const holdings = await runs.playerSummary(owner)
  assert.equal(holdings.area_m2, 0)
  const inbox = await runs.lossReports(owner)
  assert.deepEqual(inbox.reports.map(r => r.id), [report.id])
  assert.equal(inbox.reports[0].settled_at, map.transfer.at / 1000)
  assert.equal(inbox.reports[0].ended_at, first.ended_at)
  const boundary = await runs.lossReportBoundary(owner, report.id, 0)
  assert.equal(boundary.geometry.type, 'Polygon')
  await assert.rejects(runs.lossReportBoundary('winner', report.id, 0), { code: 'report_not_found' })
  now += 60000
  const worker = createRuns(repo, grid)
  const status = await worker.dispatchLandSettlements()
  assert.equal(status.completed, 1)
  assert.equal((await repo.getMapView('park-map')).transfer, undefined)
  assert.equal((await repo.get(map.transfer.key)).transfers, undefined)
  assert.ok(Math.max(...calls) <= 52)
  assert.deepEqual(await worker.leaderboard('area', 'national', undefined, owner), board)
  assert.deepEqual(await worker.playerSummary(owner), holdings)
  assert.deepEqual(await worker.lossReports(owner), inbox)
  assert.deepEqual(await worker.lossReportBoundary(owner, report.id, 0), boundary)
  for (const entry of job.transfers) {
    const score = await repo.getScore(scoreKey('national', entry.owner))
    assert.equal(score.area_units, 0)
    assert.equal(score.area_reached_at, map.transfer.at)
    assert.equal((await repo.lossReportRows(entry.owner, null, 2)).length, 1)
  }
})
