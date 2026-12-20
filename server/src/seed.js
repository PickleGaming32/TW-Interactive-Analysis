import { sequelize, User, Station, Dataset, Reading, SavedAnalysis, RANGES } from './models/index.js'
import { hashPassword } from './services/auth.js'

// Deterministic synthetic data: the same options always produce the same rows.
// (Password hashes use a random salt, so they differ between runs; the passwords do not.)

// Demo only: published in the README so the app can be demonstrated. Never reuse them.
export const DEMO_PASSWORDS = { admin: 'admin-demo-2026', analyst: 'analyst-demo-2026' }
const ANALYSTS = 20

// Every analyst starts with these, on the main published dataset. Same shape the API stores:
// readings query parameters as strings, plus a chart type.
const SAMPLE_ANALYSES = [
  { name: 'Coldest hours in Centru', definition: { query: { region: 'Centru', sort: 'temperatureC' }, chartType: 'table' } },
  { name: 'Heaviest rain', definition: { query: { sort: '-precipitationMm' }, chartType: 'bar' } },
  { name: 'February at station 1', definition: { query: { stationId: '1', from: '2026-02-01T00:00:00Z', to: '2026-03-01T00:00:00Z' }, chartType: 'line' } },
]

const HOUR_MS = 3_600_000
const CHUNK = 2_000 // rows per INSERT: 2,000 × 7 columns stays under SQLite's 32,766-parameter limit

// mulberry32: tiny seeded PRNG. Math.random() cannot be seeded, so it would break reproducibility.
export function createRng(seed) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
  // Box–Muller transform: two uniform numbers → one normally distributed number.
  const normal = (mean = 0, sd = 1) => {
    const u = 1 - next()
    const v = next()
    return mean + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
  }
  return { next, normal }
}

// Romania's 8 development regions: approximate centre, typical elevation, winter temperature offset.
const REGIONS = {
  'Nord-Est': { lat: 47.2, lon: 26.8, elev: 250, baseTemp: -2.5, towns: ['Iași', 'Suceava', 'Bacău', 'Botoșani', 'Piatra Neamț', 'Vaslui'] },
  'Sud-Est': { lat: 45.0, lon: 28.5, elev: 50, baseTemp: 0.5, towns: ['Constanța', 'Galați', 'Brăila', 'Tulcea', 'Buzău', 'Focșani', 'Mangalia'] },
  'Sud-Muntenia': { lat: 44.6, lon: 25.8, elev: 150, baseTemp: -0.5, towns: ['Ploiești', 'Pitești', 'Târgoviște', 'Alexandria', 'Giurgiu', 'Călărași', 'Slobozia'] },
  'Sud-Vest Oltenia': { lat: 44.6, lon: 23.6, elev: 200, baseTemp: 0, towns: ['Craiova', 'Râmnicu Vâlcea', 'Drobeta-Turnu Severin', 'Târgu Jiu', 'Slatina'] },
  Vest: { lat: 45.8, lon: 21.8, elev: 150, baseTemp: 0, towns: ['Timișoara', 'Arad', 'Reșița', 'Deva', 'Hunedoara', 'Lugoj'] },
  'Nord-Vest': { lat: 47.3, lon: 23.4, elev: 350, baseTemp: -2, towns: ['Cluj-Napoca', 'Oradea', 'Baia Mare', 'Satu Mare', 'Zalău', 'Bistrița'] },
  Centru: { lat: 46.2, lon: 25.0, elev: 550, baseTemp: -4, towns: ['Brașov', 'Sibiu', 'Alba Iulia', 'Târgu Mureș', 'Miercurea Ciuc', 'Sfântu Gheorghe', 'Sighișoara'] },
  'București-Ilfov': { lat: 44.45, lon: 26.1, elev: 80, baseTemp: -0.5, towns: ['București-Băneasa', 'București-Filaret', 'Afumați', 'Otopeni', 'Buftea', 'Măgurele'] },
}

const round1 = (x) => Math.round(x * 10) / 10
const clamp = (x, [min, max]) => Math.min(max, Math.max(min, x))

// 50 stations. baseTemp is generator-only state and is not stored.
export function generateStations(rng) {
  const stations = []
  for (const [region, r] of Object.entries(REGIONS)) {
    for (const town of r.towns) {
      const elevationM = Math.max(0, Math.round(r.elev + rng.normal(0, 80)))
      stations.push({
        code: `RO-${String(stations.length + 1).padStart(3, '0')}`,
        name: town,
        region,
        latitude: round1(r.lat + rng.normal(0, 0.3)),
        longitude: round1(r.lon + rng.normal(0, 0.3)),
        elevationM,
        // Air cools ~6.5 °C per 1,000 m of elevation.
        baseTemp: r.baseTemp - (elevationM - r.elev) * 0.0065,
      })
    }
  }
  return stations
}

// Hourly readings, time-major (hour 0 for every station, then hour 1, ...), until `count` rows.
// Temperature: seasonal warming (Jan → Mar) + daily cycle peaking at 15:00 + persistent (AR(1)) noise
// + rare spikes, so client-side anomaly detection (WRK) has something real to find.
export function* generateReadings(rng, { stations, count, start, stationIds, seasonalDays = 83 }) {
  const state = stations.map(() => ({ noise: 0, raining: false }))
  const startMs = start.getTime()
  let produced = 0
  for (let hour = 0; produced < count; hour++) {
    const recordedAt = new Date(startMs + hour * HOUR_MS)
    const hourOfDay = recordedAt.getUTCHours()
    const seasonal = 9 * Math.min(1, hour / (seasonalDays * 24))
    const daily = 4 * Math.cos((2 * Math.PI * (hourOfDay - 15)) / 24)

    for (let i = 0; i < stations.length && produced < count; i++, produced++) {
      const s = state[i]
      s.noise = 0.9 * s.noise + rng.normal(0, 0.6)
      const spike = rng.next() < 0.0005 ? (rng.next() < 0.5 ? -1 : 1) * (8 + 6 * rng.next()) : 0
      const temperatureC = stations[i].baseTemp + seasonal + daily + s.noise + spike

      s.raining = s.raining ? rng.next() < 0.7 : rng.next() < 0.03
      const precipitationMm = s.raining ? round1(Math.exp(rng.normal(-0.5, 0.8))) : 0
      const humidity = 75 - 2.5 * daily + rng.normal(0, 6) + (s.raining ? 10 : 0)

      yield {
        stationId: stationIds[i],
        recordedAt,
        temperatureC: round1(clamp(temperatureC, RANGES.temperatureC)),
        humidityPct: round1(clamp(humidity, [15, 100])),
        windSpeedMs: round1(Math.exp(rng.normal(1.0, 0.5))),
        precipitationMm,
      }
    }
  }
}

async function insertReadings(rows, datasetId, transaction) {
  let batch = []
  let total = 0
  for (const row of rows) {
    row.datasetId = datasetId
    batch.push(row)
    if (batch.length === CHUNK) {
      await Reading.bulkCreate(batch, { transaction })
      total += batch.length
      batch = []
    }
  }
  if (batch.length) await Reading.bulkCreate(batch, { transaction })
  return total + batch.length
}

/**
 * Drops and recreates all tables, then inserts the seed data.
 * @param {{ readings?: number, seed?: number }} options readings in the main published dataset
 */
export async function seed({ readings = 100_000, seed: seedValue = 20260101 } = {}) {
  if (!Number.isInteger(readings) || readings < 1) throw new RangeError('readings must be a positive integer')

  const rng = createRng(seedValue)
  await sequelize.sync({ force: true })

  const summary = await sequelize.transaction(async (transaction) => {
    // Demo accounts, documented in the README. One hash per distinct password: hashing is
    // deliberately slow (~100 ms), and 21 hashes per seed would slow every test that seeds.
    const [adminHash, analystHash] = await Promise.all([hashPassword(DEMO_PASSWORDS.admin), hashPassword(DEMO_PASSWORDS.analyst)])
    const admin = await User.create({ username: 'admin', passwordHash: adminHash, role: 'admin' }, { transaction })
    const analysts = Array.from({ length: ANALYSTS }, (_, i) => ({
      username: `analyst${String(i + 1).padStart(2, '0')}`,
      passwordHash: analystHash,
      role: 'analyst',
    }))
    await User.bulkCreate(analysts, { transaction })

    const stations = generateStations(rng)
    const created = await Station.bulkCreate(stations, { transaction })
    const stationIds = created.map((s) => s.id)

    const datasets = [
      { name: 'Romania hourly readings, winter 2026', status: 'published', publishedAt: new Date('2026-04-01T00:00:00Z'), count: readings, start: '2026-01-01T00:00:00Z' },
      { name: 'Spring 2026 sample', status: 'draft', count: 240, start: '2026-04-01T00:00:00Z' },
      { name: 'Winter 2025 sample', status: 'archived', publishedAt: new Date('2025-04-01T00:00:00Z'), count: 240, start: '2025-01-01T00:00:00Z' },
    ]

    const summary = { users: 1 + ANALYSTS, stations: created.length, datasets: {} }
    let mainDatasetId
    for (const { count, start, ...fields } of datasets) {
      // Readings can only be inserted into a draft (I4 trigger), so each dataset is filled as a draft
      // and then given its final status directly: seeded fixtures, not a pass through the workflow.
      const { status, publishedAt, ...rest } = fields
      const dataset = await Dataset.create({ ...rest, description: `${count} hourly readings`, createdById: admin.id }, { transaction })
      // The small samples use the first 10 stations, so they stay small but realistic.
      const subset = count === readings ? stations : stations.slice(0, 10)
      const rows = generateReadings(rng, { stations: subset, stationIds, count, start: new Date(start) })
      summary.datasets[dataset.name] = await insertReadings(rows, dataset.id, transaction)
      if (status !== 'draft') await dataset.update({ status, publishedAt }, { transaction })
      if (status === 'published') mainDatasetId = dataset.id
    }

    const analystIds = (await User.findAll({ where: { role: 'analyst' }, attributes: ['id'], transaction })).map((u) => u.id)
    const analyses = analystIds.flatMap((ownerId) =>
      SAMPLE_ANALYSES.map(({ name, definition }) => ({ ownerId, datasetId: mainDatasetId, name, definition })),
    )
    await SavedAnalysis.bulkCreate(analyses, { transaction })
    summary.savedAnalyses = analyses.length
    return summary
  })

  // Planner statistics. Without them SQLite cannot tell a rare filter from a broad one and may sort
  // the whole dataset (docs/adr/0001-dbp-indexes.md). Run after every bulk load.
  await sequelize.query('ANALYZE')
  return summary
}
