import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import express from 'express'
import request from 'supertest'
import { sequelize, User, Station, Dataset, Reading } from '../src/models/index.js'
import { errorHandler } from '../src/middleware/errors.js'

// A throwaway app whose routes trigger real database errors, so the mapping is tested against
// the errors Sequelize actually produces rather than hand-made imitations.
const app = express()
let ids
app.get('/check', async () => {
  await Reading.create({ ...ids, recordedAt: new Date(), temperatureC: 99, humidityPct: 50, windSpeedMs: 1, precipitationMm: 0 }, { validate: false })
})
app.get('/validation', async () => {
  await Reading.create({ ...ids, recordedAt: new Date(), temperatureC: 99, humidityPct: 50, windSpeedMs: 1, precipitationMm: 0 })
})
app.get('/unique', async () => {
  await User.create({ username: 'taken', passwordHash: 'x' })
})
app.get('/foreign-key', async () => {
  await Reading.create({ ...ids, stationId: 9999, recordedAt: new Date(), temperatureC: 1, humidityPct: 50, windSpeedMs: 1, precipitationMm: 0 })
})
app.get('/crash', () => {
  throw new Error('secret internal detail')
})
app.use(errorHandler)

before(async () => {
  await sequelize.sync({ force: true })
  const user = await User.create({ username: 'taken', passwordHash: 'x' })
  const station = await Station.create({ code: 'S1', name: 'S', region: 'Vest', latitude: 45, longitude: 21 })
  const dataset = await Dataset.create({ name: 'D', createdById: user.id })
  ids = { datasetId: dataset.id, stationId: station.id }
})

for (const [path, status, code] of [
  ['/check', 400, 'VALIDATION_ERROR'], // CHECK violation: Sequelize calls it a unique error; must still be 400
  ['/validation', 400, 'VALIDATION_ERROR'],
  ['/unique', 409, 'CONFLICT'],
  ['/foreign-key', 409, 'CONFLICT'],
]) {
  test(`database error on ${path} → ${status} ${code}`, async () => {
    const res = await request(app).get(path)
    assert.equal(res.status, status)
    assert.equal(res.body.error.code, code)
  })
}

test('unexpected errors → 500 without internal details', async (t) => {
  t.mock.method(console, 'error', () => {}) // keep the expected stack trace out of the test output
  const res = await request(app).get('/crash')
  assert.equal(res.status, 500)
  assert.deepEqual(res.body, { error: { code: 'INTERNAL', message: 'Internal server error' } })
})
