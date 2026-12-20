import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { sequelize } from '../src/models/index.js'
import { seed } from '../src/seed.js'
import { SORT_FIELDS } from '../src/services/readings.js'
import { loginAs, DATASETS } from './helpers.js'

const URL = `/api/datasets/${DATASETS.published}/readings`
let analyst

before(async () => {
  await seed({ readings: 1_000 }) // 20 hours × 50 stations from 2026-01-01T00:00Z
  analyst = await loginAs('analyst01')
})

const get = (query = '') => analyst.get(`${URL}${query ? `?${query}` : ''}`)

test('default page: 50 readings in time order, with their station, and a cursor', async () => {
  const res = await get()
  assert.equal(res.status, 200)
  assert.equal(res.body.items.length, 50)
  const times = res.body.items.map((r) => Date.parse(r.recordedAt))
  assert.deepEqual(times, [...times].sort((a, b) => a - b))
  const first = res.body.items[0]
  assert.deepEqual(Object.keys(first.station).sort(), ['code', 'id', 'name', 'region'])
  assert.ok(!('datasetId' in first) && !('stationId' in first))
  assert.equal(typeof res.body.nextCursor, 'string')
})

test('limit boundaries 1 and 500', async () => {
  assert.equal((await get('limit=1')).body.items.length, 1)
  assert.equal((await get('limit=500')).body.items.length, 500)
})

test('the last page has nextCursor null', async () => {
  const res = await get('stationId=1&limit=500') // 20 readings for one station
  assert.equal(res.body.items.length, 20)
  assert.equal(res.body.nextCursor, null)
})

for (const [label, query, check] of [
  ['stationId', 'stationId=7', (r) => r.station.id === 7],
  ['region', `region=${encodeURIComponent('Sud-Vest Oltenia')}`, (r) => r.station.region === 'Sud-Vest Oltenia'],
  ['time interval (to is exclusive)', 'from=2026-01-01T03:00:00Z&to=2026-01-01T05:00:00Z', (r) => r.recordedAt >= '2026-01-01T03:00:00.000Z' && r.recordedAt < '2026-01-01T05:00:00.000Z'],
  ['temperature range', 'minTemp=-1&maxTemp=1.5', (r) => r.temperatureC >= -1 && r.temperatureC <= 1.5],
  ['combined', 'region=Centru&minTemp=-3', (r) => r.station.region === 'Centru' && r.temperatureC >= -3],
]) {
  test(`filter: ${label}`, async () => {
    const res = await get(`${query}&limit=500`)
    assert.equal(res.status, 200)
    assert.ok(res.body.items.length > 0, 'the filter should match something in the seed')
    assert.ok(res.body.items.every(check))
  })
}

test('the time filter returns exactly the readings of those hours', async () => {
  const res = await get('from=2026-01-01T03:00:00Z&to=2026-01-01T05:00:00Z&limit=500')
  assert.equal(res.body.items.length, 2 * 50)
})

for (const field of SORT_FIELDS) {
  for (const desc of [false, true]) {
    test(`sort ${desc ? '-' : ''}${field}: ordered by the field, ties broken by id`, async () => {
      const res = await get(`sort=${desc ? '-' : ''}${field}&limit=500`)
      assert.equal(res.status, 200)
      const key = (r) => [field === 'recordedAt' ? Date.parse(r[field]) : r[field], r.id]
      const sign = desc ? -1 : 1
      for (let i = 1; i < res.body.items.length; i++) {
        const [a, aId] = key(res.body.items[i - 1])
        const [b, bId] = key(res.body.items[i])
        assert.ok(sign * (b - a) > 0 || (a === b && sign * (bId - aId) > 0), `row ${i} out of order`)
      }
    })
  }
}

for (const [query, field] of [
  ['sort=bogus', 'sort'],
  ['sort=-', 'sort'],
  ['limit=0', 'limit'],
  ['limit=501', 'limit'],
  ['limit=2.5', 'limit'],
  ['limit=', 'limit'],
  ['limit=1&limit=2', 'limit'],
  ['stationId=abc', 'stationId'],
  ['region=Atlantis', 'region'],
  ['from=yesterday', 'from'],
  ['from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z', 'to'],
  ['minTemp=hot', 'minTemp'],
  ['minTemp=-61', 'minTemp'],
  ['minTemp=5&maxTemp=1', 'maxTemp'],
  ['cursor=not-a-cursor', 'cursor'],
  ['colour=blue', 'colour'],
]) {
  test(`invalid query → 400 naming the field: ${query}`, async () => {
    const res = await get(query)
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_ERROR')
    assert.ok(res.body.error.details.some((d) => d.field === field), JSON.stringify(res.body.error.details))
  })
}

test('several invalid parameters are all reported at once', async () => {
  const res = await get('limit=0&sort=bogus&region=Atlantis')
  assert.deepEqual(res.body.error.details.map((d) => d.field).sort(), ['limit', 'region', 'sort'])
})

test('a cursor only works with the sort order it was created for', async () => {
  const { nextCursor } = (await get('sort=temperatureC&limit=5')).body
  assert.equal((await get(`sort=temperatureC&cursor=${nextCursor}`)).status, 200)
  assert.equal((await get(`sort=-temperatureC&cursor=${nextCursor}`)).status, 400)
})

test('a well-formed but tampered cursor → 400, not 500', async () => {
  for (const payload of [{ s: 'recordedAt', v: 'not-a-date', id: 1 }, { s: 'temperatureC', v: 'x', id: 1 }, { s: 'recordedAt', v: '2026-01-01', id: 'x' }, null]) {
    const cursor = Buffer.from(JSON.stringify(payload)).toString('base64url')
    const sort = payload?.s ?? 'recordedAt'
    assert.equal((await get(`sort=${sort}&cursor=${cursor}`)).status, 400, JSON.stringify(payload))
  }
})

test('no N+1: the number of SQL queries does not grow with the page size', async () => {
  const countQueries = async (query) => {
    let count = 0
    const original = sequelize.options.logging
    sequelize.options.logging = () => count++
    try {
      assert.equal((await get(query)).status, 200)
    } finally {
      sequelize.options.logging = original
    }
    return count
  }
  assert.equal(await countQueries('limit=1'), await countQueries('limit=500'))
})
