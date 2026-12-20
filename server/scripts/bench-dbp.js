// DBP benchmark: query plans and timings of the readings queries without and with the sort indexes,
// on the seeded database. Usage (from the repo root):
//   npm run seed [-- --readings=N]
//   npm run bench:dbp [-- --runs=20 --out=../docs/packages/dbp-results/100k.md]
// Phase "before" drops the sort indexes, phase "after" recreates them, so both use identical data.
import os from 'node:os'
import { writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'
import { sequelize, SORT_INDEXES } from '../src/models/index.js'
import { findReadings, parseReadingQuery } from '../src/services/readings.js'

const { values: args } = parseArgs({ options: { runs: { type: 'string', default: '20' }, warmup: { type: 'string', default: '3' }, out: { type: 'string' } } })
const RUNS = Number(args.runs)
const WARMUP = Number(args.warmup)

const select = (sql) => sequelize.query(sql, { type: 'SELECT' })
const one = (sql) => sequelize.query(sql, { plain: true })

const datasetId = (await one("SELECT id FROM Datasets WHERE status = 'published' ORDER BY id LIMIT 1")).id
const total = (await one(`SELECT COUNT(*) AS n FROM Readings WHERE datasetId = ${datasetId}`)).n
const DEEP = Math.floor(total * 0.9) // "page at 90%": the cursor sits after 90% of the rows

const CASES = [
  { id: 'Q1', label: 'first page, time order', params: {} },
  { id: 'Q1d', label: 'page at 90%, time order', params: {}, deep: true },
  { id: 'Q2s', label: 'one station, one week', params: { stationId: '17', from: '2026-02-01T00:00:00Z', to: '2026-02-08T00:00:00Z' } },
  { id: 'Q2r', label: 'one region (14% of rows), time order', params: { region: 'Centru' } },
  { id: 'Q2t', label: 'rare values (temperature ≥ 18 °C), time order', params: { minTemp: '18' } },
  { id: 'Q2b', label: 'broad filter (temperature ≥ 0 °C, about half), time order', params: { minTemp: '0' } },
  { id: 'Q3', label: 'sort by temperature desc, first page', params: { sort: '-temperatureC' } },
  { id: 'Q3d', label: 'sort by temperature desc, page at 90%', params: { sort: '-temperatureC' }, deep: true },
  { id: 'Q3p', label: 'sort by precipitation (mostly ties), page at 90%', params: { sort: 'precipitationMm' }, deep: true },
  { id: 'Q3h', label: 'sort by humidity desc, first page', params: { sort: '-humidityPct' } },
]

// Cursor positioned after row DEEP of the unfiltered order: what a client gets after paging that far.
async function deepCursor(sort) {
  const dir = sort.desc ? 'DESC' : 'ASC'
  const row = await one(`SELECT ${sort.field} AS v, id FROM Readings WHERE datasetId = ${datasetId} ORDER BY ${sort.field} ${dir}, id ${dir} LIMIT 1 OFFSET ${DEEP}`)
  return { v: sort.field === 'recordedAt' ? new Date(row.v) : row.v, id: row.id }
}

async function time(fn) {
  for (let i = 0; i < WARMUP; i++) await fn()
  const samples = []
  for (let i = 0; i < RUNS; i++) {
    const start = performance.now()
    await fn()
    samples.push(performance.now() - start)
  }
  samples.sort((a, b) => a - b)
  return { median: samples[Math.floor(RUNS / 2)], p95: samples[Math.ceil(RUNS * 0.95) - 1] }
}

// Runs findReadings once with SQL logging on and returns the readings SELECT it issued.
async function capturedSql(q) {
  let sql
  sequelize.options.logging = (s) => {
    if (s.includes('FROM `Readings`')) sql = s.replace(/^Executing \([^)]*\): /, '')
  }
  try {
    await findReadings(datasetId, q)
  } finally {
    sequelize.options.logging = false
  }
  return sql
}

const planOf = async (sql) => (await select(`EXPLAIN QUERY PLAN ${sql}`)).map((s) => s.detail).filter((d) => !d.includes('Station')).join('; ')

async function runCases(phase) {
  const results = []
  for (const c of CASES) {
    const q = parseReadingQuery(c.params)
    if (c.deep) q.cursor = await deepCursor(q.sort)
    const sql = await capturedSql(q)
    const ids = (await findReadings(datasetId, q)).items.map((r) => r.id)
    results.push({ ...c, phase, ...(await time(() => findReadings(datasetId, q))), plan: await planOf(sql), ids })
  }
  return results
}

const usedBytes = async () => {
  const { page_count: pages } = await one('PRAGMA page_count')
  const { freelist_count: free } = await one('PRAGMA freelist_count')
  const { page_size: size } = await one('PRAGMA page_size')
  return (pages - free) * size
}

// Write cost: insert 10,000 readings into the draft dataset, then remove them again.
async function insertCost() {
  const draft = (await one("SELECT id FROM Datasets WHERE status = 'draft' ORDER BY id LIMIT 1")).id
  const stations = (await select('SELECT id FROM Stations ORDER BY id LIMIT 50')).map((s) => s.id)
  const base = Date.parse('2030-01-01T00:00:00Z')
  const rows = Array.from({ length: 10_000 }, (_, i) => `(${draft}, ${stations[i % 50]}, '${new Date(base + Math.floor(i / 50) * 3_600_000).toISOString().replace('T', ' ').replace('Z', ' +00:00')}', ${(i % 40) - 10}, 60, 3, 0)`)
  const start = performance.now()
  await sequelize.transaction(async (transaction) => {
    for (let i = 0; i < rows.length; i += 2_000) {
      await sequelize.query(`INSERT INTO Readings (datasetId, stationId, recordedAt, temperatureC, humidityPct, windSpeedMs, precipitationMm) VALUES ${rows.slice(i, i + 2_000).join(',')}`, { transaction })
    }
  })
  const ms = performance.now() - start
  await sequelize.query(`DELETE FROM Readings WHERE datasetId = ${draft} AND recordedAt >= '2030'`)
  return ms
}

// --- Run ---------------------------------------------------------------------------------------
const sqliteVersion = (await one('SELECT sqlite_version() AS v')).v

for (const { name } of SORT_INDEXES) await sequelize.query(`DROP INDEX IF EXISTS ${name}`)
await sequelize.query('VACUUM')
await sequelize.query('ANALYZE') // both phases with fresh statistics, as after a seed
const sizeBefore = await usedBytes()
const insertBefore = await insertCost()
const before = await runCases('before')

const buildStart = performance.now()
for (const { name, fields } of SORT_INDEXES) await sequelize.query(`CREATE INDEX ${name} ON Readings (${fields.join(', ')})`)
const buildMs = performance.now() - buildStart
await sequelize.query('ANALYZE')
const sizeAfter = await usedBytes()
const insertAfter = await insertCost()
const after = await runCases('after')

// The optimization must not change results: identical first pages before and after.
const mismatches = CASES.filter((c, i) => before[i].ids.join() !== after[i].ids.join()).map((c) => c.id)

// Alternative pagination for comparison: OFFSET to the same depth, same order, with indexes.
const offsetSql = `SELECT r.id, r.recordedAt, r.temperatureC, r.humidityPct, r.windSpeedMs, r.precipitationMm, s.id, s.code, s.name, s.region
  FROM Readings r LEFT JOIN Stations s ON s.id = r.stationId WHERE r.datasetId = ${datasetId}
  ORDER BY r.recordedAt, r.id LIMIT 51 OFFSET ${DEEP}`
const offset = { ...(await time(() => select(offsetSql))), plan: await planOf(offsetSql) }

// Alternative cursor condition, for comparison: the OR form, inside the run of zero-precipitation
// readings (Q3p's cursor). The API uses the row-value form.
const tie = await deepCursor({ field: 'precipitationMm', desc: false })
const cursorForms = {}
for (const [form, condition] of Object.entries({
  'row value `(field, id) > (v, id)` (used)': `(precipitationMm, id) > (${tie.v}, ${tie.id})`,
  '`field > v OR (field = v AND id > id)`': `(precipitationMm > ${tie.v} OR (precipitationMm = ${tie.v} AND id > ${tie.id}))`,
})) {
  const sql = `SELECT id FROM Readings WHERE datasetId = ${datasetId} AND ${condition} ORDER BY precipitationMm, id LIMIT 51`
  cursorForms[form] = { ...(await time(() => select(sql))), plan: await planOf(sql), ids: (await select(sql)).map((r) => r.id).join() }
}
const [usedForm, orForm] = Object.values(cursorForms)
if (usedForm.ids !== orForm.ids) mismatches.push('cursor forms')

// Planner statistics: the broad filter (Q2b) with ANALYZE's statistics removed, then restored.
const broad = parseReadingQuery({ minTemp: '0' })
const statistics = {}
for (const state of ['with ANALYZE statistics (used)', 'without statistics']) {
  if (state === 'without statistics') {
    await sequelize.query('DELETE FROM sqlite_stat1')
    // SQLite loads statistics when the connection opens; this documented form makes it reload them.
    await sequelize.query('ANALYZE sqlite_schema')
  }
  statistics[state] = { ...(await time(() => findReadings(datasetId, broad))), plan: await planOf(await capturedSql(broad)) }
}
await sequelize.query('ANALYZE')

// --- Report ------------------------------------------------------------------------------------
const ms = (x) => (x < 10 ? x.toFixed(2) : x.toFixed(1))
const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1)
const lines = [
  `# DBP results: ${total.toLocaleString('en-US')} readings`,
  '',
  `Generated by \`npm run bench:dbp\` on ${new Date().toISOString().slice(0, 10)}. Median and p95 of ${RUNS} runs after ${WARMUP} warm-up runs, measured through \`findReadings\` (the API's code path, without HTTP).`,
  '',
  `Environment: ${os.cpus()[0].model.trim()}, ${os.cpus().length} logical CPUs, ${mb(os.totalmem())} MB RAM, ${os.type()} ${os.release()}, Node ${process.version}, SQLite ${sqliteVersion}.`,
  '',
  '## Readings queries (page size 50)',
  '',
  '| Query | Before: median / p95 (ms) | After: median / p95 (ms) | Speed-up | Plan before | Plan after |',
  '|---|---:|---:|---:|---|---|',
  ...CASES.map((c, i) => {
    const b = before[i], a = after[i]
    return `| ${c.id}: ${c.label} | ${ms(b.median)} / ${ms(b.p95)} | ${ms(a.median)} / ${ms(a.p95)} | ${(b.median / a.median).toFixed(0)}× | \`${b.plan}\` | \`${a.plan}\` |`
  }),
  '',
  `Results identical before and after: ${mismatches.length ? `**NO** (${mismatches.join(', ')})` : 'yes, for every query'}.`,
  '',
  '## Keyset vs OFFSET at the same depth (with indexes)',
  '',
  '| Method | Median / p95 (ms) | Plan |',
  '|---|---:|---|',
  `| Keyset cursor (Q1d) | ${ms(after[1].median)} / ${ms(after[1].p95)} | \`${after[1].plan}\` |`,
  `| \`OFFSET ${DEEP.toLocaleString('en-US')}\` | ${ms(offset.median)} / ${ms(offset.p95)} | \`${offset.plan}\` |`,
  '',
  `## Cursor condition inside a run of ties (precipitation = ${tie.v}, cursor at 90%, with indexes)`,
  '',
  '| Condition | Median / p95 (ms) | Plan |',
  '|---|---:|---|',
  ...Object.entries(cursorForms).map(([form, r]) => `| ${form} | ${ms(r.median)} / ${ms(r.p95)} | \`${r.plan}\` |`),
  '',
  `Both conditions return identical rows: ${usedForm.ids === orForm.ids ? 'yes' : '**NO**'}.`,
  '',
  '## Planner statistics: broad filter (temperature ≥ 0 °C), time order, with indexes',
  '',
  '| Statistics | Median / p95 (ms) | Plan |',
  '|---|---:|---|',
  ...Object.entries(statistics).map(([state, r]) => `| ${state} | ${ms(r.median)} / ${ms(r.p95)} | \`${r.plan}\` |`),
  '',
  '## Cost of the indexes',
  '',
  '| | Without sort indexes | With sort indexes |',
  '|---|---:|---:|',
  `| Database size (used pages) | ${mb(sizeBefore)} MB | ${mb(sizeAfter)} MB |`,
  `| Insert 10,000 readings (one transaction) | ${ms(insertBefore)} ms | ${ms(insertAfter)} ms |`,
  `| Building the ${SORT_INDEXES.length} indexes | | ${ms(buildMs)} ms |`,
  '',
]
const report = lines.join('\n')
console.log(report)
if (args.out) {
  mkdirSync(dirname(args.out), { recursive: true })
  writeFileSync(args.out, report)
  console.log(`Written to ${args.out}`)
}
await sequelize.close()
if (mismatches.length) process.exitCode = 1
