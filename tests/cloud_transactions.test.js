const test = require('node:test')
const assert = require('node:assert/strict')
const { createRepository } = require('../cloudfunctions/running/repository')

function repository(runTransaction) {
  return createRepository({ collection: () => ({}), runTransaction })
}

test('文档写入和提交先后冲突时重新读事务快照，只入账一次', async () => {
  let attempts = 0, total = 100
  const repo = repository(async (work, retries) => {
    assert.equal(retries, 0, '禁用 SDK 额外重试')
    attempts++
    let pending
    const doc = {
      get: async () => ({ data: { value: total } }),
      async set({ data }) {
        pending = data.value
        if (attempts === 1) throw { errCode: -501001,
          errMsg: 'document.set:fail -501001 resource system error. database transaction conflict' }
      }
    }
    const result = await work({ collection: () => ({ doc: () => doc }) })
    if (attempts === 2) {
      total += 10 // A concurrent transaction committed first.
      throw { code: 'DATABASE_TRANSACTION_CONFLICT' }
    }
    total = pending
    return result
  })
  const updated = await repo.transaction(async tx => {
    const next = await tx.get('area') + 20
    await tx.set('area', next)
    return next
  })
  assert.equal(attempts, 3)
  assert.equal(updated, 130)
  assert.equal(total, 130)
})

test('持续冲突只重试两次，保留最后一次错误', async () => {
  let attempts = 0
  const repo = repository(async () => {
    throw { code: 'DATABASE_TRANSACTION_CONFLICT', attempt: ++attempts }
  })
  await assert.rejects(repo.transaction(() => {}), { code: 'DATABASE_TRANSACTION_CONFLICT', attempt: 3 })
})

test('提交结果不明、一般系统错误和业务版本变化都不在仓储层重试', async () => {
  for (const error of [
    { code: 'ETIMEDOUT', message: 'commit timed out' },
    { errCode: -501001, errMsg: 'document.update:fail -501001 resource system error' },
    { errCode: -501001, errMsg: 'transaction.commit:fail unknown result after database transaction conflict' }
  ]) {
    let attempts = 0
    const repo = repository(async () => { attempts++; throw error })
    await assert.rejects(repo.transaction(() => {}), e => e === error)
    assert.equal(attempts, 1)
  }
  let attempts = 0
  const repo = repository(async work => {
    attempts++
    return work({ collection: () => ({}) })
  })
  assert.equal(await repo.transaction(() => false), false)
  assert.equal(attempts, 1)
})

test('修正或舍弃轨迹块时，SDK 包装的删除冲突由仓储重试', async () => {
  let attempts = 0
  const repo = repository(work => work({ collection: () => ({ doc: () => ({
    async remove() {
      if (!attempts++) throw { errCode: -501001,
        errMsg: 'document.remove:fail -501001 resource system error. database transaction conflict' }
    }
  }) }) }))
  await repo.transaction(tx => tx.remove('old-block'))
  assert.equal(attempts, 2)
})
