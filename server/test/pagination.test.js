// Invariant I2: walking every page with the same filters and sort returns every matching
// reading exactly once, in order. Checked against an independent oracle: all readings loaded,
// filtered and sorted in plain JavaScript.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { Reading, Station } from '../src/models/index.js'
import { seed } from '../src/seed.js'
import { loginAs, DATASETS } from './helpers.js'

let analyst, all

before(async () => {
  await seed({ readings: 1_500 })
  analyst = await loginAs('analyst01')
  all = (await Reading.findAll({ where: { datasetId: DATASETS.published }, include: Station })).map((r) => ({
    id: r.id,
    stationId: r.stationId,
    region: r.Station.region,
    recordedAt: r.recordedAt.getTime(),
    temperatureC: r.temperatureC,
    humidityPct: r.humidityPct,
    windSpeedMs: r.windSpeedMs,
    precipitationMm: r.precipitationMm,
  }))
})

function oracle(filters, sort) {
  const desc = sort.startsWith('-')
  const field = desc ? sort.slice(1) : sort
  const sign = desc ? -1 : 1
  return all
    .filter((r) =>
      (filters.stationId === undefined || r.stationId === filters.stationId) &&
      (filters.region === undefined || r.region === filters.region) &&
      (filters.from === undefined || r.recordedAt >= Date.parse(filters.from)) &&
      (filters.to === undefined || r.recordedAt < Date.parse(filters.to)) &&
      (filters.minTemp === undefined || r.temperatureC >= filters.minTemp) &&
      (filters.maxTemp === undefined || r.temperatureC <= filters.maxTemp))
    .sort((a, b) => sign * (a[field] - b[field] || a.id - b.id))
    .map((r) => r.id)
}

async function walkAllPages(filters, sort, limit) {
  const ids = []
  let cursor = null
  for (let pages = 0; ; pages++) {
    assert.ok(pages <= all.length, 'pagination does not terminate')
    const params = new URLSearchParams({ ...filters, sort, limit, ...(cursor && { cursor }) })
    const res = await analyst.get(`/api/datasets/${DATASETS.published}/readings?${params}`)
    assert.equal(res.status, 200, JSON.stringify(res.body))
    assert.ok(res.body.items.length <= limit)
    ids.push(...res.body.items.map((r) => r.id))
    cursor = res.body.nextCursor
    if (!cursor) return ids
  }
}

const FILTERS = {
  'no filter': {},
  region: { region: 'Centru' },
  'station + temperature range': { stationId: 3, minTemp: -5, maxTemp: 5 },
  'time window + minimum temperature': { from: '2026-01-01T05:00:00Z', to: '2026-01-01T20:00:00Z', minTemp: 0 },
}

// precipitationMm is 0 for most readings: long runs of equal values, so many page boundaries fall
// inside a run of ties. That is exactly where OFFSET pagination or a cursor without id breaks.
const SORTS = ['recordedAt', '-recordedAt', 'temperatureC', '-temperatureC', 'precipitationMm', '-humidityPct', 'windSpeedMs']

for (const [name, filters] of Object.entries(FILTERS)) {
  for (const sort of SORTS) {
    test(`I2: ${name}, sort ${sort}: every reading exactly once, in order`, async () => {
      const expected = oracle(filters, sort)
      assert.ok(expected.length > 0, 'filter should match something')
      const ids = await walkAllPages(filters, sort, 13) // 13: page boundaries land at varied positions
      assert.equal(new Set(ids).size, ids.length, 'a reading appeared twice')
      assert.deepEqual(ids, expected)
    })
  }
}

test('I2 holds for page size 1 and the maximum 500', async () => {
  for (const limit of [1, 500]) {
    assert.deepEqual(await walkAllPages({ region: 'Vest' }, 'precipitationMm', limit), oracle({ region: 'Vest' }, 'precipitationMm'))
  }
})
