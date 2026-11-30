'use strict'

// FNV-1a 64 over the three ordered float64 fields used to draw a replay.
// The two 32-bit halves avoid BigInt on older mini program runtimes.
function trackChecksum(points) {
  const data = new DataView(new ArrayBuffer(24))
  let high = 0xcbf29ce4, low = 0x84222325
  for (const { timestamp, latitude, longitude } of points) {
    data.setFloat64(0, timestamp)
    data.setFloat64(8, latitude)
    data.setFloat64(16, longitude)
    for (let i = 0; i < data.byteLength; i++) {
      const word = (low ^ data.getUint8(i)) >>> 0
      // FNV's prime is 2^40 + 435. All partial products are exact JS integers.
      const product = word * 435
      high = (high * 435 + word * 256 + Math.floor(product / 0x100000000)) >>> 0
      low = product >>> 0
    }
  }
  return high.toString(16).padStart(8, '0') + low.toString(16).padStart(8, '0')
}

module.exports = { trackChecksum }
