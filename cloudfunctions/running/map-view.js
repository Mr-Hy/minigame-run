'use strict'

const { performance } = require('node:perf_hooks')
const { queryLandRefs, readLands } = require('./land-index')
const { unpack } = require('./value-storage')

// Branches and lands use distinct content-hashed keys and share one budget.
// Every request still selects its own map root, session and profiles.
const CACHE_BYTES = 4 * 1024 * 1024
const CACHE_ENTRIES = 2048

function createMapView(repo, grid) {
  const cache = new Map()
  let bytes = 0

  function recall(key) {
    const hit = cache.get(key)
    if (!hit) return
    cache.delete(key)
    cache.set(key, hit)
    return hit.value
  }

  function remember(key, value, size) {
    if (cache.has(key) || !(size <= CACHE_BYTES)) return
    while (bytes + size > CACHE_BYTES || cache.size >= CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      bytes -= cache.get(oldest).bytes
      cache.delete(oldest)
    }
    cache.set(key, { value, bytes: size })
    bytes += size
  }

  const branchCache = {
    get: recall,
    set(key, children) {
      remember(key, children, Buffer.byteLength(JSON.stringify(children)))
    }
  }

  async function load(refs, timing) {
    const lands = [], missing = []
    for (const ref of refs) {
      const land = recall(ref.key)
      if (land) lands.push(land)
      else missing.push(ref)
    }
    timing.cached = lands.length
    const fetched = await readLands(repo, missing, unpack)
    for (const [i, land] of fetched.entries()) {
      const { key, bytes } = missing[i]
      remember(key, land, bytes)
      lands.push(land)
    }
    return lands
  }

  return async function view(map, bounds, profileLookup, timing = {}) {
    const start = performance.now()
    const boxes = grid.viewportBoxes(bounds)
    const head = new Map(Object.entries(map.viewHead || {}))
    const refs = await queryLandRefs(repo, map.viewRoot, boxes, undefined, head, branchCache)
    const players = [...new Set(refs.map(ref => ref.owner))]
    const io = performance.now()
    timing.index_ms = Math.round(io - start)
    timing.candidates = refs.length
    timing.owners = players.length
    const [lands, lookup] = await Promise.all([
      load(refs, timing).then(rows => {
        timing.land_ms = Math.round(performance.now() - io)
        return rows
      }),
      profileLookup && players.length ? profileLookup(players).then(profiles => {
        timing.profile_ms = Math.round(performance.now() - io)
        return profiles
      }) : null
    ])
    const render = performance.now()
    const profiles = new Map()
    const territories = []
    for (const land of lands) {
      if (!grid.visible(land.shape, bounds, boxes)) continue
      const { id, owner, pace_s_per_km } = land
      if (lookup && !profiles.has(owner)) profiles.set(owner, lookup(owner))
      territories.push({ id, owner, pace_s_per_km, ...grid.describe(land.shape), ...profiles.get(owner) })
    }
    territories.sort((a, b) => a.id - b.id)
    timing.geometry_ms = Math.round(performance.now() - render)
    return { territories }
  }
}

module.exports = { createMapView }
