const stroke = { color: '#BE542A', width: 5, borderColor: '#FFFDF3', borderWidth: 1 }
const FRAME_SAMPLES = 384
const MAX_FIX_ACCURACY_M = 50

function coordinate({ latitude, longitude }) {
  return { latitude, longitude }
}

function trackLine(points, start = -Infinity, end = Infinity, project = coordinate) {
  const path = []
  for (const p of points) {
    if (p.accuracy < 0 || p.accuracy > MAX_FIX_ACCURACY_M || p.timestamp < start || p.timestamp > end) continue
    path.push(project(p))
  }
  return { ...stroke, points: path }
}

function trackEnds(first, last) {
  return [
    { ...coordinate(first), radius: 9, fillColor: '#245740', color: '#FFFFFF', strokeWidth: 2 },
    { ...coordinate(last), radius: 6, fillColor: stroke.color, color: '#FFFFFF', strokeWidth: 2 }
  ]
}

function wrapLongitude(degrees) {
  return Math.abs(degrees) <= 180 ? degrees : degrees - Math.sign(degrees) * 360
}

// Angular distances suffice here because only their relative lengths affect the animation.
function legLength(a, b) {
  const longitudeScale = Math.cos((a.latitude + b.latitude) * Math.PI / 360)
  return Math.hypot(b.latitude - a.latitude, wrapLongitude(b.longitude - a.longitude) * longitudeScale)
}

function createTrackPlayback(points, start, end) {
  const path = trackLine(points, start, end, p => p).points
  const legs = []
  let total = 0, movingSeconds = 0
  for (let i = 1; i < path.length; i++) {
    const from = path[i - 1], to = path[i]
    const length = legLength(from, to)
    if (!length) continue
    legs.push({ from, to, length, traveled: total })
    total += length
    movingSeconds += to.timestamp - from.timestamp
  }
  if (!total) return null
  const averagePace = movingSeconds / total
  let weight = 0
  for (const leg of legs) {
    const relativePace = averagePace > 0 ? (leg.to.timestamp - leg.from.timestamp) / (leg.length * averagePace) : 1
    // Keep slower stretches perceptible without making the short replay stall.
    weight += leg.length * Math.max(0.75, Math.min(1.25, relativePace))
    leg.finish = weight
  }
  return { legs, total, weight, first: path[0], last: path[path.length - 1],
    stride: Math.ceil(legs.length / FRAME_SAMPLES) }
}

function playbackFrame(playback, fraction) {
  const { legs, total, weight, stride, first, last } = playback
  if (fraction <= 0) return { lines: [], circles: trackEnds(first, first).slice(0, 1), percent: 0 }
  const target = Math.min(1, fraction) * weight
  let low = 0, high = legs.length - 1
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (legs[middle].finish < target) low = middle + 1
    else high = middle
  }
  const active = legs[low]
  const begin = low === 0 ? 0 : legs[low - 1].finish
  const portion = (target - begin) / (active.finish - begin)
  const tip = fraction >= 1 ? last : {
    latitude: active.from.latitude + (active.to.latitude - active.from.latitude) * portion,
    longitude: wrapLongitude(active.from.longitude + wrapLongitude(active.to.longitude - active.from.longitude) * portion)
  }

  const points = [coordinate(first)]
  function appendPoint(point) {
    const tail = points[points.length - 1]
    if (tail.latitude !== point.latitude || tail.longitude !== point.longitude) points.push(coordinate(point))
  }
  // Only the animated trail is sampled. Its tip and progress use every original leg.
  for (let i = 0; i < low; i += stride) appendPoint(legs[i].to)
  appendPoint(active.from)
  appendPoint(tip)
  const percent = fraction >= 1 ? 100 : Math.min(99, Math.round(100 * (active.traveled + active.length * portion) / total))
  return { lines: [{ ...stroke, points }], circles: trackEnds(first, tip), percent }
}

module.exports = { trackLine, trackEnds, createTrackPlayback, playbackFrame }
