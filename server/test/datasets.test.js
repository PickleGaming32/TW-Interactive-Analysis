import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { app } from '../src/app.js'
import { seed } from '../src/seed.js'
import { loginAs, DATASETS } from './helpers.js'

let analyst, admin

before(async () => {
  await seed({ readings: 500 })
  ;[analyst, admin] = await Promise.all([loginAs('analyst01'), loginAs('admin')])
})

test('anonymous users cannot list datasets', async () => {
  assert.equal((await request(app).get('/api/datasets')).status, 401)
})

test('analysts see only published datasets in the catalogue', async () => {
  const res = await analyst.get('/api/datasets')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.items.map((d) => d.status), ['published'])
})

test('analysts asking the catalogue for another status get nothing', async () => {
  for (const status of ['draft', 'archived']) {
    assert.deepEqual((await analyst.get(`/api/datasets?status=${status}`)).body.items, [])
  }
})

test('admins see every dataset and can filter by status', async () => {
  assert.deepEqual((await admin.get('/api/datasets')).body.items.map((d) => d.status), ['published', 'draft', 'archived'])
  assert.deepEqual((await admin.get('/api/datasets?status=draft')).body.items.map((d) => d.id), [DATASETS.draft])
})

test('an unknown status filter → 400', async () => {
  const res = await admin.get('/api/datasets?status=deleted')
  assert.equal(res.status, 400)
  assert.equal(res.body.error.details[0].field, 'status')
})

for (const [label, id, analystStatus, adminStatus] of [
  ['published', DATASETS.published, 200, 200],
  ['archived (not listed, but readable by id)', DATASETS.archived, 200, 200],
  ['draft (hidden from analysts as 404, not 403)', DATASETS.draft, 404, 200],
  ['nonexistent', 999, 404, 404],
]) {
  test(`dataset detail and readings: ${label}`, async () => {
    for (const path of [`/api/datasets/${id}`, `/api/datasets/${id}/readings`]) {
      assert.equal((await analyst.get(path)).status, analystStatus, `analyst ${path}`)
      assert.equal((await admin.get(path)).status, adminStatus, `admin ${path}`)
    }
  })
}

test('the hidden-draft 404 is indistinguishable from a missing dataset', async () => {
  const hidden = await analyst.get(`/api/datasets/${DATASETS.draft}`)
  const missing = await analyst.get('/api/datasets/999')
  assert.deepEqual(hidden.body, missing.body)
})

test('a non-numeric dataset id → 400', async () => {
  for (const id of ['abc', '0', '-1', '1.5']) {
    assert.equal((await analyst.get(`/api/datasets/${id}`)).status, 400, id)
  }
})
