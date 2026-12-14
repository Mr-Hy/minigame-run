'use strict'

const { performance } = require('node:perf_hooks')

// The timer can take over even if a function is killed without executing catch/finally.
const FIRST_DELAY_MS = 5000
const RETRY_DELAY_MS = [120000, 240000, 480000, 960000, 1800000]
const DEFER = Symbol('defer land')
const MAX_INLINE_FIXES = 4096
const MAX_INLINE_CLIP_EDGES = 50000

function reportFailure(key, attempt, error) {
  // Geometry errors can contain the entire GPS contour.
  const code = error?.code || error?.errCode || error?.name
  console.warn('land_settlement_retry', key, attempt, /^[\w-]{1,64}$/.test(code) ? code : 'unknown')
}

function createLandJobs(repo, settle, inlineMs = 2500) {
  const active = new Map()

  async function tryInline(key, run, track, receipt, started) {
    const deadline = started + inlineMs
    if (track.fixes.length > MAX_INLINE_FIXES || performance.now() >= deadline) return receipt
    let timer, expired = false
    function check(work = 0) {
      if (expired || performance.now() >= deadline || work > MAX_INLINE_CLIP_EDGES) throw DEFER
    }
    try {
      const timeout = new Promise(resolve => {
        timer = setTimeout(() => { expired = true; resolve(receipt) }, deadline - performance.now())
      })
      // A published map is final even when its remaining owner debits have to
      // be materialized by the timer. Keep the latest durable receipt on timeout.
      const settled = settle(key, run, track, receipt, check, committed => { receipt = committed })
      return await Promise.race([settled, timeout])
    } catch (error) {
      if (error !== DEFER) reportFailure(key, 0, error)
      return receipt
    } finally {
      clearTimeout(timer)
    }
  }

  function finish(key, run, track, receipt, started) {
    const job = tryInline(key, run, track, receipt, started).finally(() => active.delete(key))
    active.set(key, job)
    return job
  }

  function claim(key) {
    return repo.transaction(async tx => {
      const run = await tx.get(key)
      const now = Date.now()
      if (run?.land_due_at == null || run.land_due_at > now) return null
      const attempts = run.land_attempts || 0
      // Reserve the next retry before starting any expensive computation. A later
      // claim changes the revision and fences off a stalled worker.
      const delay = RETRY_DELAY_MS[Math.min(attempts, RETRY_DELAY_MS.length - 1)]
      const claimed = { ...run, revision: run.revision + 1, land_attempts: attempts + 1, land_due_at: now + delay }
      await tx.set(key, claimed)
      return claimed
    })
  }

  async function dispatch() {
    const stopStartingAt = performance.now() + 30000
    const keys = await repo.dueLandSettlements(Date.now(), 10)
    const counts = { completed: 0, retry: 0 }
    for (const key of keys) {
      if (performance.now() >= stopStartingAt) break
      let run
      try {
        run = await claim(key)
        if (!run) continue
        const result = await settle(key, run)
        if (!result.land_pending) counts.completed++
      } catch (error) {
        counts.retry++
        reportFailure(key, run?.land_attempts, error)
      }
    }
    return counts
  }

  return { finish, dispatch, pending: key => active.get(key) }
}

module.exports = { FIRST_DELAY_MS, createLandJobs }
