'use strict'

const { performance } = require('node:perf_hooks')
const { queryLandRefs, readLands } = require('./land-index')
const { unpack } = require('./value-storage')

// A land key hashes its complete payload. Never cache the current root,
// credentials or profiles. Bound warm-instance memory even on a world view.
const CACHE_BYTES = 4 * 1024 * 1024
const CACHE_ENTRIES = 2048

function createMapView(repo, grid) {
  const cache = new Map()
  let bytes = 0

  function remember(ref, land) {
    if (cache.has(ref.key) || !(ref.bytes <= CACHE_BYTES)) return
    while (bytes + ref.bytes > CACHE_BYTES || cache.size >= CACHE_ENTRIES) {
      const oldest = cache.keys().next().value
      bytes -= cache.get(oldest).bytes
      cache.delete(oldest)
    }
    cache.set(ref.key, { land, bytes: ref.bytes })
    bytes += ref.bytes
  }

  async function load(refs, timing) {
    const lands = [], missing = []
    for (const ref of refs) {
      const hit = cache.get(ref.key)
      if (!hit) missing.push(ref)
      else {
        cache.delete(ref.key)
        cache.set(ref.key, hit)
        lands.push(hit.land)
      }
    }
    timing.cached = lands.length
    const fetched = await readLands(repo, missing, unpack)
    for (const [i, land] of fetched.entries()) {
      remember(missing[i], land)
      lands.push(land)
    }
    return lands
  }

  return async function view(map, bounds, profileLookup, timing = {}) {
    const start = performance.now()
    const boxes = grid.viewportBoxes(bounds)
    const head = new Map(Object.entries(map.viewHead || {}))
    const refs = await queryLandRefs(repo, map.viewRoot, boxes, undefined, head)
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
