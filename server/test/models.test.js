import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { sequelize, User, Station, Dataset, Reading, SavedAnalysis } from '../src/models/index.js'

let admin, station, dataset
const reading = (overrides = {}) => ({
  datasetId: dataset.id,
  stationId: station.id,
  recordedAt: new Date('2026-01-01T00:00:00Z'),
  temperatureC: 1.5,
  humidityPct: 80,
  windSpeedMs: 3,
  precipitationMm: 0,
  ...overrides,
})

// `validate: false` skips Sequelize's own checks, so the INSERT reaches SQLite and only the
// database constraint can stop it. That is what proves invariant I5 holds below the app.
const insertRaw = (Model, values) => Model.create(values, { validate: false })

// Sequelize wraps SQLite errors as "Validation error" (CHECK violations even become
// SequelizeUniqueConstraintError); SQLite's own message is on err.parent.
const sqliteError = (pattern) => (err) => pattern.test(err.parent?.message)
const checkFailed = sqliteError(/CHECK constraint failed/)

before(async () => {
  await sequelize.sync({ force: true })
  admin = await User.create({ username: 'admin', passwordHash: 'x', role: 'admin' })
  station = await Station.create({ code: 'RO-T01', name: 'Test', region: 'Vest', latitude: 45, longitude: 21 })
  dataset = await Dataset.create({ name: 'Test dataset', createdById: admin.id })
})

test('a valid reading is stored', async () => {
  const row = await Reading.create(reading({ recordedAt: new Date('2026-01-01T05:00:00Z') }))
  assert.equal(row.temperatureC, 1.5)
})

test('model validation rejects out-of-range values before reaching the database', async () => {
  await assert.rejects(Reading.create(reading({ temperatureC: 61 })), { name: 'SequelizeValidationError' })
})

for (const [field, value] of [
  ['temperatureC', 60.1],
  ['temperatureC', -60.1],
  ['humidityPct', 100.1],
  ['humidityPct', -1],
  ['windSpeedMs', -0.1],
  ['precipitationMm', -0.1],
]) {
  test(`database CHECK rejects ${field} = ${value} (I5)`, async () => {
    await assert.rejects(insertRaw(Reading, reading({ [field]: value })), checkFailed)
  })
}

test('range boundaries are accepted', async () => {
  const hour = (h) => new Date(Date.UTC(2026, 0, 2, h))
  await insertRaw(Reading, reading({ recordedAt: hour(1), temperatureC: -60, humidityPct: 0 }))
  await insertRaw(Reading, reading({ recordedAt: hour(2), temperatureC: 60, humidityPct: 100 }))
})

test('database rejects two readings for the same dataset, station and time (I5)', async () => {
  const at = new Date('2026-01-03T00:00:00Z')
  await Reading.create(reading({ recordedAt: at }))
  await assert.rejects(insertRaw(Reading, reading({ recordedAt: at })), sqliteError(/UNIQUE constraint failed/))
})

test('database rejects a reading for a station that does not exist', async () => {
  await assert.rejects(insertRaw(Reading, reading({ stationId: 9999 })), { name: 'SequelizeForeignKeyConstraintError' })
})

test('database rejects unknown roles and dataset statuses', async () => {
  await assert.rejects(insertRaw(User, { username: 'eve', passwordHash: 'x', role: 'superuser' }), checkFailed)
  await assert.rejects(insertRaw(Dataset, { name: 'Bad', status: 'deleted', createdById: admin.id }), checkFailed)
})

test('saved analysis names are unique per owner, not globally', async () => {
  const other = await User.create({ username: 'analyst1', passwordHash: 'x' })
  const analysis = (ownerId) => ({ ownerId, datasetId: dataset.id, name: 'Monthly averages', definition: {} })
  await SavedAnalysis.create(analysis(admin.id))
  await SavedAnalysis.create(analysis(other.id))
  await assert.rejects(SavedAnalysis.create(analysis(admin.id)), { name: 'SequelizeUniqueConstraintError' })
})

test('deleting a dataset deletes its readings', async () => {
  const temp = await Dataset.create({ name: 'Temporary', createdById: admin.id })
  await Reading.create(reading({ datasetId: temp.id }))
  await temp.destroy()
  assert.equal(await Reading.count({ where: { datasetId: temp.id } }), 0)
})

test('a station that has readings cannot be deleted', async () => {
  await assert.rejects(station.destroy(), { name: 'SequelizeForeignKeyConstraintError' })
})
