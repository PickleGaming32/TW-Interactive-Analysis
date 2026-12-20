// Helpers shared by the benchmark scripts.
import os from 'node:os'

/** Returns time(fn): runs fn `warmup` times, then `runs` times, and reports median and p95 in ms. */
export function timer({ runs, warmup }) {
  return async (fn) => {
    for (let i = 0; i < warmup; i++) await fn()
    const samples = []
    for (let i = 0; i < runs; i++) {
      const start = performance.now()
      await fn()
      samples.push(performance.now() - start)
    }
    samples.sort((a, b) => a - b)
    return { median: samples[Math.floor(runs / 2)], p95: samples[Math.ceil(runs * 0.95) - 1] }
  }
}

/** Runs `run` with SQL logging on and returns the last statement that reads the Readings table. */
export async function captureReadingsSql(sequelize, run) {
  let sql
  sequelize.options.logging = (s) => {
    if (s.includes('FROM `Readings`')) sql = s.replace(/^Executing \([^)]*\): /, '')
  }
  try {
    await run()
  } finally {
    sequelize.options.logging = false
  }
  return sql
}

/** SQLite's plan for `sql`, one line, without the Station lookup steps. */
export async function planOf(sequelize, sql) {
  const steps = await sequelize.query(`EXPLAIN QUERY PLAN ${sql}`, { type: 'SELECT' })
  return steps.map((s) => s.detail).filter((d) => !d.includes('Station')).join('; ')
}

export async function environment(sequelize) {
  const { v } = await sequelize.query('SELECT sqlite_version() AS v', { plain: true })
  const cpus = os.cpus()
  return `${cpus[0].model.trim()}, ${cpus.length} logical CPUs, ${(os.totalmem() / 1024 / 1024).toFixed(1)} MB RAM, ${os.type()} ${os.release()}, Node ${process.version}, SQLite ${v}`
}

/** Time to insert 10,000 readings into the draft dataset in one transaction; the rows are deleted after. */
export async function measureInsert(sequelize) {
  const one = (sql) => sequelize.query(sql, { plain: true })
  const select = (sql) => sequelize.query(sql, { type: 'SELECT' })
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

export const ms = (x) => (x < 10 ? x.toFixed(2) : x.toFixed(1))
