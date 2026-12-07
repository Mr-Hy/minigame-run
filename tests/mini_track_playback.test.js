const test = require('node:test')
const assert = require('node:assert/strict')
const { trackLines, recordedTrackMap, createTrackPlayback, playbackFrame } = require('../miniprogram/lib/map')

function fix(longitude, timestamp, accuracy = 5) {
  return { latitude: 31, longitude, timestamp, accuracy }
}

test('回放用位置表示里程进度，较慢的一段占用稍长时间，完成时到达终点', () => {
  const playback = createTrackPlayback([fix(1, 0), fix(2, 10), fix(3, 50)], 0, 50)
  const start = playbackFrame(playback, 0)
  assert.equal(start.percent, 0)
  assert.deepEqual(start.lines, [])
  assert.equal(start.circles[0].longitude, 1)
  const middle = playbackFrame(playback, 0.5)
  assert.equal(middle.percent, 60)
  assert.ok(Math.abs(middle.circles[1].longitude - 2.2) < 1e-8)
  assert.deepEqual(middle.lines[0].points.at(-1), { latitude: 31, longitude: middle.circles[1].longitude })
  const finish = playbackFrame(playback, 1)
  assert.equal(finish.percent, 100)
  assert.deepEqual(finish.lines[0].points.map(p => p.longitude), [1, 2, 3])
  assert.equal(finish.circles[1].longitude, 3)
})

test('等灯及原地停留后，实时地图、历史路线和回放都接回同一条线', () => {
  const points = [fix(121.47, 0), fix(121.472, 50), fix(121.49, 80, 51),
    fix(121.47205, 110), fix(121.47205, 410), fix(121.474, 460)]
  const expected = [121.47, 121.472, 121.47205, 121.47205, 121.474]
  for (const lines of [trackLines(points), recordedTrackMap(points).lines]) {
    assert.deepEqual(lines.map(line => line.points.map(p => p.longitude)), [expected])
  }
  const finish = playbackFrame(createTrackPlayback(points), 1)
  assert.deepEqual(finish.lines.map(line => line.points.map(p => p.longitude)),
    [[121.47, 121.472, 121.47205, 121.474]])
  assert.equal(finish.percent, 100)
})

test('停驻和远距离定位空档后，回放沿相邻有效点之间的连线前进', () => {
  const points = [fix(-90, -3), fix(1, 0), fix(77, 3, 51), fix(2, 10),
    fix(2, 45), fix(10, 3645), fix(11, 3655), fix(60, 3659)]
  const playback = createTrackPlayback(points, 0, 3655)
  const middle = playbackFrame(playback, 0.5)
  assert.equal(middle.percent, 50)
  assert.equal(middle.lines.length, 1)
  assert.ok(Math.abs(middle.circles[1].longitude - 6) < 1e-8)
  const finish = playbackFrame(playback, 1)
  assert.deepEqual(finish.lines.map(line => line.points.map(p => p.longitude)), [[1, 2, 10, 11]])
  assert.equal(createTrackPlayback([fix(1, 1), fix(1, 3601)]), null)
})

test('长轨迹即便有数千个定位空档也只画一条线，保持帧大小和当前位置', () => {
  for (const gaps of [false, true]) {
    const points = Array.from({ length: 22000 }, (_, i) => ({
      ...fix(100 + i * 0.000001, i + (gaps ? Math.floor(i / 2) * 60 : 0)),
      latitude: 31 + (gaps && Math.floor(i / 2) % 2 ? 0.002 : 0)
    }))
    const playback = createTrackPlayback(points)
    const frame = playbackFrame(playback, 0.9)
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) < 160 * 1024)
    assert.equal(frame.percent, 90)
    assert.ok(Math.abs(frame.circles[1].longitude - 100.0198) < 0.000002)
    assert.equal(frame.lines.length, 1)
    assert.equal(frame.lines[0].points[0].longitude, points[0].longitude)
    assert.equal(frame.lines[0].points.at(-1).longitude, frame.circles[1].longitude)
  }
})
