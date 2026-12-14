const cloud = require('wx-server-sdk')
const { Grid } = require('./geometry')
const { createRepository } = require('./repository')
const { createAccounts } = require('./accounts')
const { createRuns } = require('./runs')
const { createHandler } = require('./api')
const { createLossNotices } = require('./loss-notices')

cloud.init({ env: cloud.DYNAMIC_CURRENT_ENV })
const db = cloud.database({ throwOnNotFound: false })
const repo = createRepository(db)
const grid = new Grid(Number(process.env.PARK_LATITUDE || 31.23), Number(process.env.PARK_LONGITUDE || 121.47))
const notices = createLossNotices(repo, cloud)
const runs = createRuns(repo, grid)
const accounts = createAccounts(repo, cloud)
const handle = createHandler(grid, runs, accounts, notices)

async function dispatch() {
  const [notifications, land, avatars] = await Promise.allSettled([
    notices.dispatch(), runs.dispatchLandSettlements(), accounts.dispatchAvatarCleanup()
  ])
  if (notifications.status === 'rejected') throw notifications.reason
  if (land.status === 'rejected') throw land.reason
  if (avatars.status === 'rejected') throw avatars.reason
  return { ...notifications.value, land: land.value, avatars: avatars.value }
}

exports.main = event => {
  const context = cloud.getWXContext()
  if (context.SOURCE === 'wx_trigger' || process.env.TRIGGER_SRC === 'timer') return dispatch()
  return handle(event, context)
}
