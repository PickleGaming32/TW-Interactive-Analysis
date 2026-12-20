import { test, before, describe, mock } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { app } from '../src/app.js'
import { sequelize, Dataset, Reading, DATASET_STATUSES } from '../src/models/index.js'
import { seed } from '../src/seed.js'
import {
  TRANSITIONS, isAllowedTransition, MAX_UPLOAD, MAX_HOURLY_JUMP_C, validateDataset, recoverInterruptedValidations,
} from '../src/services/workflow.js'
import { loginAs, DATASETS } from './helpers.js'

let admin, analyst
before(async () => {
  await seed({ readings: 500 })
  admin = await loginAs('admin')
  analyst = await loginAs('analyst01')
})

const START = Date.parse('2026-05-01T00:00:00Z')
const reading = (hour, fields = {}) => ({
  stationId: 1, recordedAt: new Date(START + hour * 3_600_000).toISOString(),
  temperatureC: 10, humidityPct: 60, windSpeedMs: 3, precipitationMm: 0, ...fields,
})
let names = 0
async function draftWith(readings = [reading(0), reading(1)]) {
  const res = await admin.post('/api/datasets').send({ name: `Workflow test ${++names}` })
  assert.equal(res.status, 201)
  if (readings.length) assert.equal((await admin.post(`/api/datasets/${res.body.dataset.id}/readings`).send({ readings })).status, 201)
  return res.body.dataset.id
}
// Validation runs after the submit response; poll until the dataset leaves `validating`.
async function settled(id) {
  for (let i = 0; i < 200; i++) {
    const { dataset } = (await admin.get(`/api/datasets/${id}`)).body
    if (dataset.status !== 'validating') return dataset
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`dataset ${id} still validating`)
}
async function publishedDataset() {
  const id = await draftWith()
  assert.equal((await admin.post(`/api/datasets/${id}/submit`)).status, 202)
  assert.equal((await settled(id)).status, 'published')
  return id
}

describe('state machine (unit)', () => {
  test('exactly the four transitions of requirements §3 are allowed', () => {
    const allowed = DATASET_STATUSES.flatMap((from) => DATASET_STATUSES.filter((to) => isAllowedTransition(from, to)).map((to) => `${from}→${to}`))
    assert.deepEqual(allowed.sort(), ['draft→validating', 'published→archived', 'validating→draft', 'validating→published'])
    assert.equal(TRANSITIONS.length, 4)
  })
})

describe('happy path', () => {
  test('create → load → submit → published, then visible to analysts', async () => {
    const created = await admin.post('/api/datasets').send({ name: '  Summer 2026  ', description: 'two readings' })
    assert.equal(created.status, 201)
    assert.equal(created.body.dataset.name, 'Summer 2026')
    assert.equal(created.body.dataset.status, 'draft')
    const id = created.body.dataset.id

    assert.equal((await analyst.get(`/api/datasets/${id}`)).status, 404, 'a draft is invisible to analysts')
    const upload = await admin.post(`/api/datasets/${id}/readings`).send({ readings: [reading(0), reading(1, { temperatureC: 11 })] })
    assert.deepEqual([upload.status, upload.body], [201, { added: 2 }])

    const submitted = await admin.post(`/api/datasets/${id}/submit`)
    assert.equal(submitted.status, 202)
    assert.equal(submitted.body.dataset.status, 'validating')

    const done = await settled(id)
    assert.equal(done.status, 'published')
    assert.ok(done.publishedAt)
    assert.equal(done.validationError, null)
    assert.equal((await analyst.get(`/api/datasets/${id}/readings`)).body.items.length, 2)
    assert.ok((await analyst.get('/api/datasets')).body.items.some((d) => d.id === id))
  })

  test('archive: published → archived; hidden from the catalogue, still readable by id', async () => {
    const id = await publishedDataset()
    const res = await admin.post(`/api/datasets/${id}/archive`)
    assert.deepEqual([res.status, res.body.dataset.status], [200, 'archived'])
    assert.ok(!(await analyst.get('/api/datasets')).body.items.some((d) => d.id === id))
    assert.equal((await analyst.get(`/api/datasets/${id}/readings`)).status, 200)
  })

  test('the largest upload, 4,000 readings, is accepted in one request', async () => {
    const id = await draftWith([])
    const readings = Array.from({ length: MAX_UPLOAD }, (_, i) => reading(Math.floor(i / 50), { stationId: (i % 50) + 1 }))
    assert.equal((await admin.post(`/api/datasets/${id}/readings`).send({ readings })).status, 201)
    assert.equal(await Reading.count({ where: { datasetId: id } }), MAX_UPLOAD)
  })
})

describe('validation (system transitions)', () => {
  test(`a jump over ${MAX_HOURLY_JUMP_C} °C within an hour → back to draft with the reason; editable again`, async () => {
    const id = await draftWith([reading(0), reading(1, { temperatureC: 10 + MAX_HOURLY_JUMP_C + 0.1 })])
    await admin.post(`/api/datasets/${id}/submit`)
    const done = await settled(id)
    assert.equal(done.status, 'draft')
    assert.match(done.validationError, /1 temperature change/)
    assert.equal((await admin.post(`/api/datasets/${id}/readings`).send({ readings: [reading(5)] })).status, 201)
  })

  test('the same jump is fine across a gap of more than an hour, or exactly at the limit', async () => {
    const id = await draftWith([reading(0), reading(2, { temperatureC: 40 }), reading(3, { temperatureC: 40 - MAX_HOURLY_JUMP_C })])
    await admin.post(`/api/datasets/${id}/submit`)
    assert.equal((await settled(id)).status, 'published')
  })

  test('a reading dated in the future → back to draft', async () => {
    const id = await draftWith([reading(0), { ...reading(0), recordedAt: '2099-01-01T00:00:00Z' }])
    await admin.post(`/api/datasets/${id}/submit`)
    const done = await settled(id)
    assert.equal(done.status, 'draft')
    assert.match(done.validationError, /1 reading\(s\) dated in the future/)
  })

  test('a resubmitted draft clears the previous validation error', async () => {
    const id = await draftWith([reading(0), { ...reading(0), recordedAt: '2099-01-01T00:00:00Z' }])
    await admin.post(`/api/datasets/${id}/submit`)
    await settled(id)
    const again = await admin.post(`/api/datasets/${id}/submit`)
    assert.equal(again.body.dataset.validationError, null)
    await settled(id)
  })

  test('an unexpected error during validation returns the dataset to draft, never leaves it validating', async () => {
    const id = await draftWith()
    await Dataset.update({ status: 'validating' }, { where: { id } })
    const query = mock.method(sequelize, 'query')
    query.mock.mockImplementationOnce(async () => { throw new Error('disk on fire') })
    const logged = mock.method(console, 'error', () => {})
    try {
      await validateDataset(id)
    } finally {
      query.mock.restore()
      logged.mock.restore()
    }
    const dataset = await Dataset.findByPk(id)
    assert.deepEqual([dataset.status, dataset.validationError], ['draft', 'validation could not run'])
    assert.equal(logged.mock.callCount(), 1)
  })

  test('startup recovery: a dataset left validating goes back to draft as "interrupted"', async () => {
    const id = await draftWith()
    await Dataset.update({ status: 'validating' }, { where: { id } })
    assert.equal((await analyst.get(`/api/datasets/${id}`)).status, 404, 'invisible to analysts while validating')
    assert.equal(await recoverInterruptedValidations(), 1)
    const dataset = await Dataset.findByPk(id)
    assert.deepEqual([dataset.status, dataset.validationError], ['draft', 'interrupted'])
  })
})

describe('rejected transitions (I4)', () => {
  test('submitting twice: the second is rejected and has no effect', async () => {
    const id = await draftWith()
    assert.equal((await admin.post(`/api/datasets/${id}/submit`)).status, 202)
    const second = await admin.post(`/api/datasets/${id}/submit`)
    assert.deepEqual([second.status, second.body.error.code], [409, 'INVALID_TRANSITION'])
    assert.equal((await settled(id)).status, 'published')
  })

  test('two concurrent submits: exactly one succeeds', async () => {
    const id = await draftWith()
    const statuses = (await Promise.all([admin.post(`/api/datasets/${id}/submit`), admin.post(`/api/datasets/${id}/submit`)])).map((r) => r.status)
    assert.deepEqual(statuses.sort(), [202, 409])
    await settled(id)
  })

  test('an empty draft cannot be submitted', async () => {
    const id = await draftWith([])
    const res = await admin.post(`/api/datasets/${id}/submit`)
    assert.deepEqual([res.status, res.body.error.code], [409, 'INVALID_TRANSITION'])
    assert.match(res.body.error.message, /at least one reading/)
    assert.equal((await Dataset.findByPk(id)).status, 'draft')
  })

  test('every other admin transition → 409 and the status is unchanged', async () => {
    const published = await publishedDataset()
    const cases = [
      ['submit', published, 'published'],
      ['archive', DATASETS.draft, 'draft'],
      ['archive', DATASETS.archived, 'archived'],
      ['submit', DATASETS.archived, 'archived'],
    ]
    for (const [action, id, status] of cases) {
      const res = await admin.post(`/api/datasets/${id}/${action}`)
      assert.deepEqual([res.status, res.body.error.code], [409, 'INVALID_TRANSITION'], `${action} ${status}`)
      assert.equal((await Dataset.findByPk(id)).status, status)
    }
  })

  test('missing dataset → 404 for every action', async () => {
    for (const action of ['submit', 'archive']) assert.equal((await admin.post(`/api/datasets/999999/${action}`)).status, 404)
    assert.equal((await admin.post('/api/datasets/999999/readings').send({ readings: [reading(0)] })).status, 404)
  })
})

describe('readings only change while draft (I4)', () => {
  test('uploading to a non-draft dataset → 409 DATASET_NOT_DRAFT', async () => {
    for (const id of [await publishedDataset(), DATASETS.archived]) {
      const res = await admin.post(`/api/datasets/${id}/readings`).send({ readings: [reading(100)] })
      assert.deepEqual([res.status, res.body.error.code], [409, 'DATASET_NOT_DRAFT'])
    }
  })

  test('the database itself refuses, bypassing the service: insert, update, and moving a reading', async () => {
    const draftId = await draftWith()
    const published = await publishedDataset()
    const notDraft = (err) => err.parent?.message.includes('DATASET_NOT_DRAFT')
    await assert.rejects(Reading.create({ ...reading(50), datasetId: published }, { validate: false }), notDraft)
    await assert.rejects(Reading.update({ temperatureC: 0 }, { where: { datasetId: published } }), notDraft)
    await assert.rejects(Reading.update({ datasetId: published }, { where: { datasetId: draftId } }), notDraft)
    await Reading.update({ temperatureC: 12 }, { where: { datasetId: draftId } }) // drafts stay editable
  })
})

describe('access and input', () => {
  test('analysts → 403 and anonymous → 401 on every curation endpoint', async () => {
    const calls = [['/api/datasets', {}], [`/api/datasets/${DATASETS.draft}/readings`, {}], [`/api/datasets/${DATASETS.draft}/submit`], [`/api/datasets/${DATASETS.published}/archive`]]
    for (const [path, body] of calls) {
      assert.equal((await analyst.post(path).send(body)).status, 403, path)
      assert.equal((await request(app).post(path).send(body)).status, 401, path)
    }
    assert.equal((await Dataset.findByPk(DATASETS.draft)).status, 'draft')
  })

  test('duplicate dataset name → 409', async () => {
    await admin.post('/api/datasets').send({ name: 'Unique name' })
    assert.equal((await admin.post('/api/datasets').send({ name: 'Unique name' })).status, 409)
  })

  for (const [label, body, field] of [
    ['missing name', {}, 'name'],
    ['blank name', { name: '   ' }, 'name'],
    ['name too long', { name: 'x'.repeat(101) }, 'name'],
    ['description not a string', { name: 'D', description: 5 }, 'description'],
    ['unknown field', { name: 'D', status: 'published' }, 'status'],
  ]) {
    test(`invalid dataset → 400: ${label}`, async () => {
      const res = await admin.post('/api/datasets').send(body)
      assert.equal(res.status, 400)
      assert.ok(res.body.error.details.some((d) => d.field === field), JSON.stringify(res.body.error.details))
    })
  }

  for (const [label, body, field] of [
    ['no readings array', {}, 'readings'],
    ['empty array', { readings: [] }, 'readings'],
    ['too many', { readings: Array.from({ length: MAX_UPLOAD + 1 }, (_, i) => reading(i)) }, 'readings'],
    ['not an object', { readings: [5] }, 'readings[0]'],
    ['unknown field', { readings: [{ ...reading(0), note: 'x' }] }, 'readings[0].note'],
    ['bad date', { readings: [reading(0), { ...reading(1), recordedAt: 'yesterday' }] }, 'readings[1].recordedAt'],
    ['date as a number', { readings: [{ ...reading(0), recordedAt: START }] }, 'readings[0].recordedAt'],
    ['temperature out of range', { readings: [reading(0, { temperatureC: 61 })] }, 'readings[0].temperatureC'],
    ['negative wind', { readings: [reading(0, { windSpeedMs: -1 })] }, 'readings[0].windSpeedMs'],
    ['number as text', { readings: [reading(0, { humidityPct: '50' })] }, 'readings[0].humidityPct'],
    ['station not an integer', { readings: [reading(0, { stationId: 1.5 })] }, 'readings[0].stationId'],
    ['unknown station', { readings: [reading(0, { stationId: 9999 })] }, 'readings[0].stationId'],
  ]) {
    test(`invalid upload → 400, nothing stored: ${label}`, async () => {
      const id = await draftWith([])
      const res = await admin.post(`/api/datasets/${id}/readings`).send(body)
      assert.equal(res.status, 400)
      assert.ok(res.body.error.details.some((d) => d.field === field), JSON.stringify(res.body.error.details))
      assert.equal(await Reading.count({ where: { datasetId: id } }), 0)
    })
  }

  test('a duplicate (station, time) → 409, and the whole upload is rejected', async () => {
    const id = await draftWith([])
    const res = await admin.post(`/api/datasets/${id}/readings`).send({ readings: [reading(0), reading(1), reading(1)] })
    assert.equal(res.status, 409)
    assert.equal(await Reading.count({ where: { datasetId: id } }), 0)
  })
})
