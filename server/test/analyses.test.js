import { test, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { app } from '../src/app.js'
import { SavedAnalysis, User } from '../src/models/index.js'
import { seed } from '../src/seed.js'
import { loginAs, DATASETS } from './helpers.js'

let alice, bob, admin, aliceId

const valid = (overrides = {}) => ({
  name: 'Warm afternoons',
  datasetId: DATASETS.published,
  definition: { query: { minTemp: 10, sort: '-temperatureC' }, chartType: 'table' },
  ...overrides,
})

before(async () => {
  await seed({ readings: 500 })
  ;[alice, bob, admin] = await Promise.all([loginAs('analyst01'), loginAs('analyst02'), loginAs('admin')])
  aliceId = (await User.findOne({ where: { username: 'analyst01' } })).id
})

describe('own analyses', () => {
  test('create → 201; numbers in the query are stored as strings', async () => {
    const res = await alice.post('/api/analyses').send(valid())
    assert.equal(res.status, 201)
    assert.deepEqual(res.body.analysis.definition, { query: { minTemp: '10', sort: '-temperatureC' }, chartType: 'table' })
    assert.ok(!('ownerId' in res.body.analysis))
  })

  test('list shows only the caller\'s analyses: the 3 seeded ones plus their own', async () => {
    const names = (await alice.get('/api/analyses')).body.items.map((a) => a.name)
    assert.equal(names.length, 4)
    assert.ok(names.includes('Warm afternoons'))
    assert.equal((await bob.get('/api/analyses')).body.items.length, 3)
  })

  test('open, rename, change the definition, delete', async () => {
    const { id } = (await alice.post('/api/analyses').send(valid({ name: 'Draft idea' }))).body.analysis
    assert.equal((await alice.get(`/api/analyses/${id}`)).body.analysis.name, 'Draft idea')

    const renamed = await alice.patch(`/api/analyses/${id}`).send({ name: '  Final idea  ' })
    assert.equal(renamed.status, 200)
    assert.equal(renamed.body.analysis.name, 'Final idea', 'name is trimmed')

    const changed = await alice.patch(`/api/analyses/${id}`).send({ definition: { query: { region: 'Vest' }, chartType: 'bar' } })
    assert.deepEqual(changed.body.analysis.definition, { query: { region: 'Vest' }, chartType: 'bar' })

    assert.equal((await alice.delete(`/api/analyses/${id}`)).status, 204)
    assert.equal((await alice.get(`/api/analyses/${id}`)).status, 404)
  })

  test('a saved query runs unchanged on the readings endpoint', async () => {
    for (const analysis of (await alice.get('/api/analyses')).body.items) {
      const query = new URLSearchParams(analysis.definition.query)
      const res = await alice.get(`/api/datasets/${analysis.datasetId}/readings?${query}`)
      assert.equal(res.status, 200, `${analysis.name}: ${JSON.stringify(res.body)}`)
    }
  })

  test('names are unique per user: duplicate → 409, same name for another user is fine', async () => {
    const res = await alice.post('/api/analyses').send(valid({ name: 'Heaviest rain' })) // seeded name
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'CONFLICT')
    assert.equal((await bob.post('/api/analyses').send(valid({ name: 'Warm afternoons' }))).status, 201)
  })

  test('renaming onto an existing name → 409', async () => {
    const { id } = (await alice.post('/api/analyses').send(valid({ name: 'To rename' }))).body.analysis
    assert.equal((await alice.patch(`/api/analyses/${id}`).send({ name: 'Heaviest rain' })).status, 409)
  })
})

describe('other users\' analyses (invariant I3)', () => {
  let bobsAnalysis

  before(async () => {
    bobsAnalysis = (await bob.post('/api/analyses').send(valid({ name: 'Bob only' }))).body.analysis
  })

  for (const [method, body] of [['get'], ['patch', { name: 'Hijacked' }], ['delete']]) {
    test(`${method.toUpperCase()} on another user's analysis → 404, same as a missing one`, async () => {
      const theirs = await alice[method](`/api/analyses/${bobsAnalysis.id}`).send(body)
      const missing = await alice[method]('/api/analyses/99999').send(body)
      assert.equal(theirs.status, 404)
      assert.deepEqual(theirs.body, missing.body)
    })
  }

  test('after those attempts, the analysis is unchanged in the database', async () => {
    const stored = await SavedAnalysis.findByPk(bobsAnalysis.id)
    assert.ok(stored, 'not deleted')
    assert.equal(stored.name, 'Bob only')
  })

  test('admins cannot read analysts\' analyses either', async () => {
    assert.equal((await admin.get(`/api/analyses/${bobsAnalysis.id}`)).status, 404)
    assert.ok((await admin.get('/api/analyses')).body.items.every((a) => a.name !== 'Bob only'))
  })

  test('anonymous → 401', async () => {
    assert.equal((await request(app).get('/api/analyses')).status, 401)
    assert.equal((await request(app).post('/api/analyses').send(valid())).status, 401)
  })
})

describe('datasets the analysis refers to', () => {
  test('analysts cannot save an analysis on a draft dataset (it does not exist for them)', async () => {
    const res = await alice.post('/api/analyses').send(valid({ name: 'On draft', datasetId: DATASETS.draft }))
    assert.equal(res.status, 404)
  })

  test('a nonexistent dataset → 404', async () => {
    assert.equal((await alice.post('/api/analyses').send(valid({ name: 'Nowhere', datasetId: 999 }))).status, 404)
  })

  test('archived dataset: cannot create or edit, but can open, run and delete', async () => {
    assert.equal((await alice.post('/api/analyses').send(valid({ name: 'New on archive', datasetId: DATASETS.archived }))).status, 409)

    // An analysis created while the dataset was still published.
    const old = await SavedAnalysis.create({ ownerId: aliceId, datasetId: DATASETS.archived, name: 'From last year', definition: { query: {}, chartType: 'table' } })
    const edit = await alice.patch(`/api/analyses/${old.id}`).send({ name: 'Renamed' })
    assert.equal(edit.status, 409)
    assert.equal(edit.body.error.code, 'DATASET_ARCHIVED')
    assert.equal((await alice.get(`/api/analyses/${old.id}`)).status, 200)
    assert.equal((await alice.get(`/api/datasets/${DATASETS.archived}/readings`)).status, 200)
    assert.equal((await alice.delete(`/api/analyses/${old.id}`)).status, 204)
  })
})

describe('invalid input → 400 naming the field', () => {
  for (const [label, body, field] of [
    ['missing name', valid({ name: undefined }), 'name'],
    ['blank name', valid({ name: '   ' }), 'name'],
    ['name too long', valid({ name: 'x'.repeat(101) }), 'name'],
    ['name not a string', valid({ name: 123 }), 'name'],
    ['datasetId not an integer', valid({ datasetId: '1' }), 'datasetId'],
    ['unknown top-level field', { ...valid(), ownerId: 1 }, 'ownerId'],
    ['missing definition', valid({ definition: undefined }), 'definition.chartType'],
    ['unknown chart type', valid({ definition: { query: {}, chartType: 'pie' } }), 'definition.chartType'],
    ['unknown definition field', valid({ definition: { query: {}, chartType: 'table', colour: 'red' } }), 'colour'],
    ['query not an object', valid({ definition: { query: 'region=Vest', chartType: 'table' } }), 'definition.query'],
    ['unknown query parameter', valid({ definition: { query: { colour: 'red' }, chartType: 'table' } }), 'definition.query.colour'],
    ['invalid query value', valid({ definition: { query: { region: 'Atlantis' }, chartType: 'table' } }), 'definition.query.region'],
    ['nested query value', valid({ definition: { query: { region: { $ne: null } }, chartType: 'table' } }), 'definition.query.region'],
    ['cursor in a saved query', valid({ definition: { query: { cursor: 'abc' }, chartType: 'table' } }), 'definition.query.cursor'],
    ['limit in a saved query', valid({ definition: { query: { limit: 10 }, chartType: 'table' } }), 'definition.query.limit'],
  ]) {
    test(label, async () => {
      const res = await alice.post('/api/analyses').send(body)
      assert.equal(res.status, 400)
      assert.ok(res.body.error.details.some((d) => d.field === field), JSON.stringify(res.body.error.details))
    })
  }

  test('PATCH with nothing to change, or an unknown field → 400', async () => {
    const { id } = (await alice.post('/api/analyses').send(valid({ name: 'Patch target' }))).body.analysis
    assert.equal((await alice.patch(`/api/analyses/${id}`).send({})).status, 400)
    assert.equal((await alice.patch(`/api/analyses/${id}`).send({ datasetId: 3 })).status, 400)
  })

  test('a JSON body that is not an object → 400', async () => {
    const res = await alice.post('/api/analyses').set('Content-Type', 'application/json').send('[1, 2]')
    assert.equal(res.status, 400)
  })
})

describe('grouped analyses (aggregate in the definition)', () => {
  const grouped = (aggregate, query = { region: 'Centru', sort: '-temperatureC' }) =>
    valid({ name: `Grouped ${Math.random()}`, definition: { query, chartType: 'bar', aggregate } })

  test('saved with groupBy and metrics; a metrics list is stored as a deduplicated string', async () => {
    const res = await alice.post('/api/analyses').send(grouped({ groupBy: 'day', metrics: ['count', 'avgTemperature', 'count'] }))
    assert.equal(res.status, 201)
    assert.deepEqual(res.body.analysis.definition.aggregate, { groupBy: 'day', metrics: 'count,avgTemperature' })
  })

  test('metrics default to count and avgTemperature', async () => {
    const res = await alice.post('/api/analyses').send(grouped({ groupBy: 'region' }))
    assert.equal(res.body.analysis.definition.aggregate.metrics, 'count,avgTemperature')
  })

  test('a saved grouped analysis runs unchanged on the aggregates endpoint', async () => {
    const { analysis } = (await alice.post('/api/analyses').send(grouped({ groupBy: 'station', metrics: 'count,maxWindSpeed' }))).body
    const { sort, ...filters } = analysis.definition.query
    const params = new URLSearchParams({ ...filters, ...analysis.definition.aggregate })
    const res = await alice.get(`/api/datasets/${analysis.datasetId}/aggregates?${params}`)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.ok(res.body.items.every((i) => i.station.region === 'Centru'))
  })

  for (const [label, aggregate, field] of [
    ['unknown groupBy', { groupBy: 'week' }, 'definition.aggregate.groupBy'],
    ['missing groupBy', { metrics: 'count' }, 'definition.aggregate.groupBy'],
    ['unknown metric', { groupBy: 'day', metrics: 'median' }, 'definition.aggregate.metrics'],
    ['metrics of the wrong type', { groupBy: 'day', metrics: 5 }, 'definition.aggregate.metrics'],
    ['unknown aggregate field', { groupBy: 'day', having: 'x' }, 'definition.aggregate.having'],
    ['aggregate not an object', 'day', 'definition.aggregate'],
  ]) {
    test(`invalid aggregate → 400: ${label}`, async () => {
      const res = await alice.post('/api/analyses').send(grouped(aggregate))
      assert.equal(res.status, 400)
      assert.ok(res.body.error.details.some((d) => d.field === field), JSON.stringify(res.body.error.details))
    })
  }

  test('an invalid filter is reported once, under query, not again under aggregate', async () => {
    const res = await alice.post('/api/analyses').send(grouped({ groupBy: 'day' }, { region: 'Atlantis' }))
    assert.deepEqual(res.body.error.details.map((d) => d.field), ['definition.query.region'])
  })
})
