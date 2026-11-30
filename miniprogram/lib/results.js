const api = require('./api')
const { trackChecksum } = require('./generated/track-checksum')
let latest = null
let pendingCelebration = null
const finishedTracks = new WeakMap()

function rememberTrack(result, draft, path) {
  if (!result.track_checksum || result.player_id !== draft.playerId || result.run_id !== draft.id ||
      result.started_at !== draft.startedAt || result.ended_at !== draft.endedAt) return
  // The live path is already sorted and deduplicated; late device timestamps can exceed the finish time.
  const points = path.filter(point => point.timestamp <= result.ended_at)
  if (points.length === result.valid_point_count && trackChecksum(points) === result.track_checksum) {
    finishedTracks.set(result, points)
  }
}

function getTrack(result) {
  return result && result.player_id === api.playerId() ? finishedTracks.get(result) : undefined
}

function path(player) {
  return wx.env.USER_DATA_PATH + '/last-territory-run-' + player + '.json'
}

function save(result) {
  const player = api.playerId()
  if (!player || result.player_id !== player) return
  if (latest?.run_id !== result.run_id || latest?.player_id !== player) {
    const updates = result.achievement_updates
    pendingCelebration = updates && (updates.records.length || updates.milestones.length)
      ? { player, runId: result.run_id } : null
  }
  latest = result
  try {
    const fs = wx.getFileSystemManager()
    const file = path(player)
    fs.writeFileSync(file + '.tmp', JSON.stringify(result), 'utf8')
    fs.renameSync(file + '.tmp', file)
  } catch (err) {
    console.warn('本次成绩已结算，设备未能保存副本', err.errMsg || err.message)
  }
}

function get() {
  const player = api.playerId()
  if (!player) return null
  if (!latest || latest.player_id !== player) {
    try { latest = JSON.parse(wx.getFileSystemManager().readFileSync(path(player), 'utf8')) } catch (_) { return null }
  }
  return latest && latest.player_id === player ? latest : null
}

function takeCelebration(result) {
  if (!pendingCelebration || pendingCelebration.player !== api.playerId() ||
      pendingCelebration.player !== result.player_id || pendingCelebration.runId !== result.run_id) return false
  pendingCelebration = null
  return true
}

module.exports = { get, save, takeCelebration, rememberTrack, getTrack }
