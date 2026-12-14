const { AREA_UNITS, DISTANCE_UNITS, NATIONAL_LIMIT, periodBoard, scoreKey } = require('./score-totals')
const COLLECTION = 'running_state'
const SCORES = 'running_scores'
const PROFILE_BATCH_SIZE = 100
const CONFLICT_BACKOFF_MS = [10, 20]
const METRICS = {
  area: { property: 'area_units', reachedAt: 'area_reached_at', scale: AREA_UNITS },
  distance: { property: 'distance_units', reachedAt: 'distance_reached_at', scale: DISTANCE_UNITS }
}

function transactionConflict(error) {
  if (error?.code === 'DATABASE_TRANSACTION_CONFLICT') return true
  // wx-server-sdk 4.0.2 drops the conflict code when a document operation fails.
  // A generic system error or an unknown commit result is unsafe to replay.
  const message = error?.errMsg || error?.message || ''
  return error?.errCode === -501001 && /^document\.(get|set|update|remove):fail\b/.test(message) &&
    /\bdatabase[ _]transaction[ _]conflict\b/i.test(message)
}

function documents(database, command) {
  const collection = database.collection(COLLECTION)
  return {
    async get(key) {
      const { data } = await collection.doc(key).get()
      return data ? data.value : null
    },
    async set(key, value) {
      await collection.doc(key).set({ data: { value } })
    },
    async remove(key) {
      await collection.doc(key).remove()
    },
    async getScore(key) {
      const { data } = await database.collection(SCORES).doc(key).get()
      return data || null
    },
    async setScore(key, row) {
      await database.collection(SCORES).doc(key).set({ data: row })
    },
    async incrementScore(key, delta, runId, reachedAt) {
      const doc = database.collection(SCORES).doc(key)
      const data = { last_run_id: runId }
      if (delta.area_units) {
        data.area_units = command.inc(delta.area_units)
        data.area_reached_at = reachedAt
      }
      if (delta.distance_units) {
        data.distance_units = command.inc(delta.distance_units)
        data.distance_reached_at = reachedAt
      }
      const { stats } = await doc.update({ data })
      if (stats.updated === 0) {
        await doc.set({ data: { ...delta, last_run_id: runId,
          area_reached_at: delta.area_units ? reachedAt : null,
          distance_reached_at: delta.distance_units ? reachedAt : null } })
      }
    }
  }
}

function createRepository(db) {
  const records = documents(db, db.command)
  const scores = db.collection(SCORES)

  async function dueKeys(field, now, limit) {
    const { data } = await db.collection(COLLECTION).where({ [field]: db.command.lte(now) })
      .orderBy(field, 'asc').limit(limit).field({ _id: true }).get()
    return data.map(row => row._id)
  }

  return {
    ...records,
    async appendTail(key, revision, count, points) {
      // The revision also changes on finish, corrections and block rollover.
      const { stats } = await db.collection(COLLECTION).where({ _id: key, 'value.revision': revision })
        .update({ data: {
          'value.points.tail': db.command.push(points),
          'value.point_count': count,
          'value.revision': revision + 1
        } })
      return stats.updated === 1
    },
    async getMapView(key, includeHead = false) {
      const { data } = await db.collection(COLLECTION).doc(key).field({
        'value.origin': true, 'value.revision': true, 'value.next_id': true,
        'value.viewRoot': true, 'value.viewRevision': true, 'value.settlementRevision': true,
        'value.transfer': true, 'value.last_transfer': true,
        ...(includeHead && { 'value.viewHead': true })
      }).get()
      return data ? data.value : null
    },
    async getDocuments(keys) {
      const { data } = await db.collection(COLLECTION).where({ _id: db.command.in(keys) })
        .limit(keys.length).get()
      return new Map(data.map(row => [row._id, row.value]))
    },
    async getRunResult(key) {
      const { data } = await db.collection(COLLECTION).doc(key).field({
        'value.player_id': true, 'value.run_id': true, 'value.started_at': true,
        'value.ended_at': true, 'value.discarded_at': true, 'value.point_count': true, 'value.result': true
      }).get()
      return data ? data.value : null
    },
    async getRunShareSummary(key) {
      const { data } = await db.collection(COLLECTION).doc(key).field({
        'value.player_id': true, 'value.started_at': true, 'value.ended_at': true, 'value.discarded_at': true,
        'value.province_distances': true, 'value.city_distances': true, 'value.province_area_units': true,
        'value.province_progress.offset': true, 'value.result.value.land_pending': true
      }).get()
      return data ? data.value : null
    },
    async inlineRunTotals(player, boundaries) {
      const $ = db.command.aggregate
      const metrics = '$value.result.value.'
      // Count missing summaries in the same pass. A packed result can also
      // have inline metrics, so the block list alone cannot identify them.
      const missing = $.eq([$.ifNull([metrics + 'distance_m', null]), null])
      const output = { rows: $.sum(1), count: $.sum($.cond([missing, 0, 1])), distance_m: $.sum(metrics + 'distance_m'),
        duration_s: $.sum(metrics + 'duration_s'), longest_distance_m: $.max(metrics + 'distance_m'),
        best_pace_s_per_km: $.min(metrics + 'pace_s_per_km') }
      const query = db.collection(COLLECTION).aggregate().match({
        'value.player_id': player, 'value.ended_at': db.command.gte(0)
      })
      // The outside bucket contributes to the lifetime total without returning individual runs.
      const grouped = boundaries ? query.bucket({ groupBy: '$value.ended_at', boundaries, default: 'outside', output })
        : query.group({ _id: null, ...output })
      const { list } = await grouped.end()
      return list
    },
    async personalRunRows(player, { from = 0, until, packedOnly = false }, before, limit) {
      const cmd = db.command
      const range = cmd.gte(from)
      const filter = { 'value.player_id': player, 'value.ended_at': until == null ? range : range.and(cmd.lt(until)) }
      if (packedOnly) {
        filter['value.result.blocks'] = cmd.exists(true)
        filter['value.result.value.distance_m'] = cmd.exists(false)
      }
      const query = before ? cmd.and([filter, cmd.or([
        { 'value.ended_at': cmd.lt(before.ended_at) },
        { 'value.ended_at': before.ended_at, 'value.run_id': cmd.lt(before.run_id) }
      ])]) : filter
      const { data } = await db.collection(COLLECTION).where(query)
        .orderBy('value.ended_at', 'desc').orderBy('value.run_id', 'desc').limit(limit)
        .field({ 'value.run_id': true, 'value.ended_at': true, 'value.result.blocks': true,
          'value.result.value.distance_m': true, 'value.result.value.duration_s': true,
          'value.result.value.pace_s_per_km': true, 'value.result.value.best_split_s_per_km': true,
          'value.result.value.land_pending': true, 'value.result.value.valid_loop': true, 'value.result.value.pace_anomaly': true }).get()
      return data.map(doc => doc.value)
    },
    async lossReportRows(player, before, limit) {
      const filter = { 'value.report.recipient': player }
      if (before != null) filter['value.loss_revision'] = db.command.lt(before)
      const { data } = await db.collection(COLLECTION).where(filter)
        .orderBy('value.loss_revision', 'desc').limit(limit).field({ 'value.report': true, 'value.loss_revision': true }).get()
      return data.map(row => row.value)
    },
    async reportBoundaryRef(player, id, index) {
      const { data } = await db.collection(COLLECTION).where({ _id: id, 'value.report.recipient': player }).limit(1)
        .field({ 'value.report.id': true, 'value.boundaries.count': true, ['value.boundaries.r' + index]: true }).get()
      return data.length ? (data[0].value.boundaries || {}) : null
    },
    dueLossNotices: (now, limit) => dueKeys('value.notice_due_at', now, limit),
    dueLandSettlements: (now, limit) => dueKeys('value.land_due_at', now, limit),
    dueAvatarCleanups: (now, limit) => dueKeys('value.avatar_due_at', now, limit),
    async getProfiles(keys) {
      const batches = []
      for (let i = 0; i < keys.length; i += PROFILE_BATCH_SIZE) {
        const ids = keys.slice(i, i + PROFILE_BATCH_SIZE)
        batches.push(db.collection(COLLECTION).where({ _id: db.command.in(ids) })
          .field({ _id: true, 'value.runner_number': true, 'value.display_name': true, 'value.avatar_url': true })
          .limit(ids.length).get())
      }
      const results = await Promise.all(batches)
      return new Map(results.flatMap(({ data }) => data.map(row => [row._id, row.value])))
    },

    async scoreBoard(metric, scope, periodKey, pending, viewer) {
      const { property, reachedAt, scale } = METRICS[metric]
      const national = scope === 'national'
      const board = periodBoard(scope, periodKey)
      const $ = db.command.aggregate
      let query = scores.aggregate().match({ board, [property]: db.command.gt(0) })
        .sort({ [property]: -1, [reachedAt]: 1, subject: 1 })
      // Each pending debit can displace at most one runner at the cutoff.
      const limit = NATIONAL_LIMIT + (pending?.losses.size || 0)
      if (national) query = query.limit(limit)
      const fields = { subject: '$subject', units: '$' + property }
      if (pending) fields.reached = '$' + reachedAt
      query = query.group({ _id: null, entries: $.push(fields) })
      // Join at most one score by primary key after applying the indexed limit.
      // A short list or an existing candidate already determines the viewer's score.
      if (national && viewer) {
        const known = $.or([$.lt([$.size('$entries'), limit]), $.in([viewer, '$entries.subject'])])
        query = query.addFields({ viewerKey: $.cond([known, null, scoreKey(board, viewer)]) })
          .lookup({ from: SCORES, localField: 'viewerKey', foreignField: '_id', as: 'outside' })
      }
      const { list } = await query.end()
      let rows = list[0]?.entries || []
      // Keep the candidate even if its pending debit moves it below the cutoff.
      const own = viewer && rows.find(row => row.subject === viewer)
      if (pending) {
        for (const row of rows) {
          const loss = pending.losses.get(row.subject)
          if (!loss) continue
          row.units += loss
          row.reached = pending.at
        }
        rows = rows.filter(row => row.units > 0).sort((a, b) =>
          b.units - a.units || a.reached - b.reached || (a.subject < b.subject ? -1 : 1)).slice(0, NATIONAL_LIMIT)
      }
      const entries = rows.map(({ subject, units }, i) => ({ rank: i + 1, subject, value: units / scale }))
      if (!national) return { metric, entries }
      const result = { metric, rank_limit: NATIONAL_LIMIT, entries }
      if (viewer) {
        const rank = own ? rows.indexOf(own) + 1 : 0
        const units = own ? own.units : (list[0]?.outside?.[0]?.[property] || 0) + (pending?.losses.get(viewer) || 0)
        result.self = { rank: rank || null, value: Math.max(0, units) / scale }
        if (!rank && units > 0) result.self.outside_limit = true
      }
      return result
    },

    async *finishedRuns(withTrack = false) {
      const pageSize = 100
      const fields = { _id: true, 'value.player_id': true, 'value.result.value.distance_m': true, 'value.result.blocks': true }
      if (withTrack) Object.assign(fields, { 'value.province_distances': true, 'value.city_distances': true })
      let after
      for (;;) {
        const filter = { 'value.ended_at': db.command.gte(0) }
        if (after) filter._id = db.command.gt(after)
        // Inline results only need distance; larger results have immutable block references.
        const { data } = await db.collection(COLLECTION).where(filter)
          .orderBy('_id', 'asc').limit(pageSize).field(fields).get()
        if (withTrack) {
          // Settlements without a city breakdown use the original GPS fixes. Read only those tracks.
          const missing = data.filter(d => !d.value.province_distances && !d.value.city_distances)
          for (let i = 0; i < missing.length; i += 25) {
            const group = missing.slice(i, i + 25)
            const docs = new Map(group.map(doc => [doc._id, doc.value]))
            const tracks = await db.collection(COLLECTION).where({ _id: db.command.in([...docs.keys()]) })
              .limit(group.length).field({ _id: true, 'value.points': true, 'value.started_at': true, 'value.ended_at': true }).get()
            for (const track of tracks.data) Object.assign(docs.get(track._id), track.value)
          }
        }
        for (const doc of data) yield doc.value
        if (data.length < pageSize) return
        after = data[data.length - 1]._id
      }
    },
    async transaction(work) {
      for (let attempt = 0; ; attempt++) {
        try {
          // One retry budget for both raw and wrapped conflicts. A revision miss
          // returns false and must go back to the caller to recompute the result.
          return await db.runTransaction(tx => work(documents(tx, db.command)), 0)
        } catch (error) {
          if (attempt >= CONFLICT_BACKOFF_MS.length || !transactionConflict(error)) throw error
          const delay = CONFLICT_BACKOFF_MS[attempt]
          await new Promise(resolve => setTimeout(resolve, delay + Math.random() * delay))
        }
      }
    }
  }
}

module.exports = { createRepository }
