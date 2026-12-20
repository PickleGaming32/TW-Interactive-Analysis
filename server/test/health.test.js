import { test } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { app } from '../src/app.js'

test('GET /api/health reports API and database as ok', async () => {
  const res = await request(app).get('/api/health')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { status: 'ok', db: 'ok' })
})

test('unknown routes return the standard JSON error shape', async () => {
  const res = await request(app).get('/api/does-not-exist')
  assert.equal(res.status, 404)
  assert.equal(res.body.error.code, 'NOT_FOUND')
})
