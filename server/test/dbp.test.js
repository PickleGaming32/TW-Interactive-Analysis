// DBP regression guard: the readings queries must keep using the sort indexes (no full scan, no
// sort of the whole dataset), and the indexes must not change any result.
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { sequelize, SORT_INDEXES, SORT_FIELDS } from '../src/models/index.js'
import { seed } from '../src/seed.js'
import { findReadings, parseReadingQuery } from '../src/services/readings.js'
import { DATASETS } from './helpers.js'

before(async () => {
  await seed({ readings: 3_000 })
})

// Runs the real query with SQL logging on and returns SQLite's plan for it.
async function planFor(params, cursor) {
  const q = parseReadingQuery(params)
  if (cursor) q.cursor = cursor
  let sql
  sequelize.options.logging = (s) => {
    if (s.includes('FROM `Readings`')) sql = s.replace(/^Executing \([^)]*\): /, '')
  }
  try {
    await findReadings(DATASETS.published, q)
  } finally {
    sequelize.options.logging = false
  }
  const steps = await sequelize.query(`EXPLAIN QUERY PLAN ${sql}`, { type: 'SELECT' })
  return steps.map((s) => s.detail).join('\n')
}

for (const field of SORT_FIELDS) {
  for (const desc of [false, true]) {
    const sort = `${desc ? '-' : ''}${field}`
    test(`sort ${sort} uses readings_dataset_${field}, without sorting the dataset`, async () => {
      const plan = await planFor({ sort })
      assert.match(plan, new RegExp(`USING (COVERING )?INDEX readings_dataset_${field}\\b`), plan)
      assert.doesNotMatch(plan, /TEMP B-TREE/, plan)
    })

    test(`sort ${sort} with a cursor seeks on (${field}, id)`, async () => {
      const cursor = { v: field === 'recordedAt' ? new Date('2026-01-01T10:00:00Z') : 1, id: 1_000 }
      const plan = await planFor({ sort }, cursor)
      assert.match(plan, new RegExp(`\\(${field},rowid\\)[<>]\\(\\?,\\?\\)`), plan)
      assert.doesNotMatch(plan, /TEMP B-TREE/, plan)
    })
  }
}

test('the indexes change no result: every page is identical with and without them', async () => {
  const cases = [{}, { sort: '-temperatureC' }, { sort: 'precipitationMm' }, { region: 'Centru', sort: '-humidityPct' }, { minTemp: '5', sort: 'windSpeedMs' }]
  const firstPages = async () => {
    const pages = []
    for (const params of cases) pages.push((await findReadings(DATASETS.published, parseReadingQuery({ ...params, limit: '200' }))).items)
    return pages
  }
  const withIndexes = await firstPages()
  for (const { name } of SORT_INDEXES) await sequelize.query(`DROP INDEX ${name}`)
  try {
    assert.deepEqual(await firstPages(), withIndexes)
  } finally {
    for (const { name, fields } of SORT_INDEXES) await sequelize.query(`CREATE INDEX ${name} ON Readings (${fields.join(', ')})`)
    // Dropping an index also drops its statistics; restore them so later plan tests see what a seeded
    // database looks like.
    await sequelize.query('ANALYZE')
  }
})

// Aggregates (ADR 0002): every grouping reads the covering index, never the table; grouping by
// station reads it in order, so it needs no sort at all.
for (const groupBy of ['station', 'region', 'day', 'month']) {
  test(`aggregate by ${groupBy} reads only the covering index`, async () => {
    const { aggregateReadings, parseAggregateQuery, METRIC_NAMES } = await import('../src/services/aggregates.js')
    let sql
    sequelize.options.logging = (s) => {
      if (s.includes('GROUP BY')) sql = s.replace(/^Executing \([^)]*\): /, '')
    }
    try {
      await aggregateReadings(DATASETS.published, parseAggregateQuery({ groupBy, metrics: METRIC_NAMES.join(',') }))
    } finally {
      sequelize.options.logging = false
    }
    const plan = (await sequelize.query(`EXPLAIN QUERY PLAN ${sql}`, { type: 'SELECT' })).map((s) => s.detail).join('\n')
    assert.match(plan, /USING COVERING INDEX readings_dataset_aggregate/, plan)
    if (groupBy === 'station') assert.doesNotMatch(plan, /TEMP B-TREE/, plan)
  })
}
