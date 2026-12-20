import { test } from 'node:test'
import assert from 'node:assert/strict'
import { seed, createRng } from '../src/seed.js'
import { Dataset, Reading, Station, User, REGION_NAMES } from '../src/models/index.js'

// Everything except auto-generated timestamps, in a fixed order.
async function snapshot() {
  const stations = await Station.findAll({ attributes: { exclude: ['createdAt', 'updatedAt'] }, order: [['id', 'ASC']], raw: true })
  const readings = await Reading.findAll({ order: [['id', 'ASC']], raw: true })
  return { stations, readings }
}

test('the PRNG is deterministic per seed', () => {
  const sequence = (seedValue) => Array.from({ length: 5 }, createRng(seedValue).next)
  assert.deepEqual(sequence(42), sequence(42))
  assert.notDeepEqual(sequence(42), sequence(43))
})

test('seeding twice with the same options produces identical rows', async () => {
  await seed({ readings: 1_000 })
  const first = await snapshot()
  await seed({ readings: 1_000 })
  assert.deepEqual(await snapshot(), first)
})

test('seed produces the requested volume and the expected datasets', async () => {
  const summary = await seed({ readings: 4_321 })
  const main = await Dataset.findOne({ where: { status: 'published' } })

  assert.equal(await Reading.count({ where: { datasetId: main.id } }), 4_321)
  assert.equal(await Station.count(), 50)
  assert.equal(await User.count({ where: { role: 'admin' } }), 1)
  assert.deepEqual((await Dataset.findAll({ order: [['id', 'ASC']] })).map((d) => d.status), ['published', 'draft', 'archived'])
  assert.equal(summary.stations, 50)
  const regions = (await Station.findAll()).map((s) => s.region)
  assert.deepEqual([...new Set(regions)].sort(), [...REGION_NAMES].sort(), 'stations cover exactly the 8 regions')
})

test('seeded values look like weather, not uniform noise', async () => {
  await seed({ readings: 10_000 }) // 200 hours × 50 stations
  const stats = await Reading.sequelize.query(
    `SELECT MIN(temperatureC) AS minT, MAX(temperatureC) AS maxT, AVG(temperatureC) AS avgT,
            AVG(precipitationMm > 0) AS rainShare
     FROM Readings r JOIN Datasets d ON d.id = r.datasetId WHERE d.status = 'published'`,
    { plain: true },
  )
  assert.ok(stats.avgT > -8 && stats.avgT < 4, `January mean ${stats.avgT} °C should be around freezing`)
  assert.ok(stats.minT >= -60 && stats.maxT <= 60)
  assert.ok(stats.rainShare > 0.02 && stats.rainShare < 0.3, `rain share ${stats.rainShare}`)
})

test('seed rejects an invalid size', async () => {
  await assert.rejects(seed({ readings: 0 }), RangeError)
  await assert.rejects(seed({ readings: 1.5 }), RangeError)
})
