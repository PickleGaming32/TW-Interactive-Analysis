import { test, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import request from 'supertest'
import { app } from '../src/app.js'
import { sequelize, Reading, Station } from '../src/models/index.js'
import { seed } from '../src/seed.js'
import { METRIC_NAMES, GROUP_BY } from '../src/services/aggregates.js'
import { loginAs, DATASETS } from './helpers.js'

const URL = `/api/datasets/${DATASETS.published}/aggregates`
let analyst, all

before(async () => {
  await seed({ readings: 3_000 }) // 60 hours × 50 stations: spans 3 days, 1 month
  analyst = await loginAs('analyst01')
  all = (await Reading.findAll({ where: { datasetId: DATASETS.published }, include: Station })).map((r) => ({
    stationId: r.stationId,
    region: r.Station.region,
    at: r.recordedAt,
    temperatureC: r.temperatureC,
    humidityPct: r.humidityPct,
    windSpeedMs: r.windSpeedMs,
    precipitationMm: r.precipitationMm,
  }))
})

// Independent computation in plain JavaScript.
const KEY = {
  station: (r) => r.stationId,
  region: (r) => r.region,
  day: (r) => r.at.toISOString().slice(0, 10),
  month: (r) => r.at.toISOString().slice(0, 7),
}
const sum = (xs) => xs.reduce((a, b) => a + b, 0)
const METRIC = {
  count: (rs) => rs.length,
  avgTemperature: (rs) => sum(rs.map((r) => r.temperatureC)) / rs.length,
  minTemperature: (rs) => Math.min(...rs.map((r) => r.temperatureC)),
  maxTemperature: (rs) => Math.max(...rs.map((r) => r.temperatureC)),
  avgHumidity: (rs) => sum(rs.map((r) => r.humidityPct)) / rs.length,
  maxWindSpeed: (rs) => Math.max(...rs.map((r) => r.windSpeedMs)),
  totalPrecipitation: (rs) => sum(rs.map((r) => r.precipitationMm)),
}
function oracle(groupBy, predicate = () => true) {
  const groups = new Map()
  for (const r of all.filter(predicate)) {
    const k = KEY[groupBy](r)
    groups.set(k, [...(groups.get(k) ?? []), r])
  }
  return [...groups.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, rows]) => ({ key, ...Object.fromEntries(METRIC_NAMES.map((m) => [m, METRIC[m](rows)])) }))
}

function assertMatchesOracle(items, expected) {
  assert.deepEqual(items.map((i) => i.key), expected.map((e) => e.key), 'same groups, same order')
  items.forEach((item, i) => {
    for (const m of METRIC_NAMES) {
      // Averages and sums are rounded to 2 decimals by the API; everything else is exact.
      assert.ok(Math.abs(item[m] - expected[i][m]) <= 0.005 + 1e-9, `${item.key} ${m}: ${item[m]} vs ${expected[i][m]}`)
    }
  })
}

const allMetrics = `metrics=${METRIC_NAMES.join(',')}`

describe('results match an independent computation', () => {
  for (const groupBy of GROUP_BY) {
    test(`groupBy=${groupBy}, every metric`, async () => {
      const res = await analyst.get(`${URL}?groupBy=${groupBy}&${allMetrics}`)
      assert.equal(res.status, 200)
      assertMatchesOracle(res.body.items, oracle(groupBy))
    })
  }

  test('filters apply before grouping: region + time window + temperature', async () => {
    const from = '2026-01-01T12:00:00Z'
    const to = '2026-01-02T12:00:00Z'
    const res = await analyst.get(`${URL}?groupBy=day&region=Centru&from=${from}&to=${to}&minTemp=-2&${allMetrics}`)
    assert.equal(res.status, 200)
    const expected = oracle('day', (r) => r.region === 'Centru' && r.at >= new Date(from) && r.at < new Date(to) && r.temperatureC >= -2)
    assert.ok(expected.length > 0)
    assertMatchesOracle(res.body.items, expected)
  })

  test('the counts of all groups add up to the number of matching readings', async () => {
    for (const groupBy of GROUP_BY) {
      const res = await analyst.get(`${URL}?groupBy=${groupBy}&metrics=count`)
      assert.equal(sum(res.body.items.map((i) => i.count)), all.length, groupBy)
    }
  })
})

describe('response shape', () => {
  test('default metrics are count and avgTemperature', async () => {
    const res = await analyst.get(`${URL}?groupBy=region`)
    assert.deepEqual(res.body.metrics, ['count', 'avgTemperature'])
    assert.deepEqual(Object.keys(res.body.items[0]).sort(), ['avgTemperature', 'count', 'key'])
  })

  test('groupBy=station includes the station details', async () => {
    const { items } = (await analyst.get(`${URL}?groupBy=station&metrics=count`)).body
    assert.equal(items.length, 50)
    assert.deepEqual(Object.keys(items[0].station).sort(), ['code', 'id', 'name', 'region'])
    assert.equal(items[0].station.id, items[0].key)
  })

  test('day and month keys are ISO dates', async () => {
    assert.ok((await analyst.get(`${URL}?groupBy=day`)).body.items.every((i) => /^\d{4}-\d{2}-\d{2}$/.test(i.key)))
    assert.ok((await analyst.get(`${URL}?groupBy=month`)).body.items.every((i) => /^\d{4}-\d{2}$/.test(i.key)))
  })

  test('duplicate metrics are returned once', async () => {
    assert.deepEqual((await analyst.get(`${URL}?groupBy=region&metrics=count,count`)).body.metrics, ['count'])
  })

  test('a filter matching nothing returns no groups', async () => {
    const res = await analyst.get(`${URL}?groupBy=region&minTemp=59`)
    assert.equal(res.status, 200)
    assert.deepEqual(res.body.items, [])
  })
})

test('aggregation happens in SQL: one GROUP BY query returning one row per group', async () => {
  const readingQueries = []
  sequelize.options.logging = (sql) => sql.includes('FROM `Readings`') && readingQueries.push(sql)
  try {
    assert.equal((await analyst.get(`${URL}?groupBy=month`)).status, 200)
  } finally {
    sequelize.options.logging = false
  }
  assert.equal(readingQueries.length, 1)
  assert.match(readingQueries[0], /GROUP BY/)
})

describe('access and invalid input', () => {
  test('anonymous → 401; analyst on a draft → 404; archived is readable', async () => {
    assert.equal((await request(app).get(`${URL}?groupBy=region`)).status, 401)
    assert.equal((await analyst.get(`/api/datasets/${DATASETS.draft}/aggregates?groupBy=region`)).status, 404)
    assert.equal((await analyst.get(`/api/datasets/${DATASETS.archived}/aggregates?groupBy=region`)).status, 200)
  })

  for (const [query, field] of [
    ['', 'groupBy'],
    ['groupBy=week', 'groupBy'],
    ['groupBy=region&groupBy=day', 'groupBy'],
    ['groupBy=region&metrics=median', 'metrics'],
    ['groupBy=region&metrics=', 'metrics'],
    ['groupBy=region&metrics=count,,avgTemperature', 'metrics'],
    ['groupBy=region&sort=temperatureC', 'sort'],
    ['groupBy=region&limit=10', 'limit'],
    ['groupBy=region&region=Atlantis', 'region'],
    ['groupBy=region&from=2026-02-01T00:00:00Z&to=2026-01-01T00:00:00Z', 'to'],
  ]) {
    test(`invalid query → 400 naming the field: ${query || '(empty)'}`, async () => {
      const res = await analyst.get(`${URL}?${query}`)
      assert.equal(res.status, 400)
      assert.ok(res.body.error.details.some((d) => d.field === field), JSON.stringify(res.body.error.details))
    })
  }
})
