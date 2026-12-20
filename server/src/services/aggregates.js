import { Op, fn, col } from 'sequelize'
import { Reading, Station } from '../models/index.js'
import { createQueryParser, parseFilters, filterConditions, FILTER_PARAMETERS } from './readings.js'

// Aggregation runs entirely in SQL (GROUP BY): the database reads each matching row once and
// returns one row per group, so memory does not grow with the data (DBP requirement). The
// covering index readings_dataset_aggregate serves these reads (docs/adr/0002-dbp-aggregation-index.md).

const GROUP_KEYS = {
  station: () => col('Reading.stationId'),
  region: () => col('Station.region'),
  // Dates are stored as 'YYYY-MM-DD HH:MM:SS.SSS +00:00'; strftime normalizes to UTC first.
  day: () => fn('strftime', '%Y-%m-%d', col('Reading.recordedAt')),
  month: () => fn('strftime', '%Y-%m', col('Reading.recordedAt')),
}
export const GROUP_BY = Object.keys(GROUP_KEYS)

// Averages and sums are rounded to 2 decimals in SQL, so the API does not return float noise such
// as 12.299999999. Counts, minima and maxima are exact.
const round2 = (expression) => fn('ROUND', expression, 2)
const METRICS = {
  count: () => fn('COUNT', col('Reading.id')),
  avgTemperature: () => round2(fn('AVG', col('Reading.temperatureC'))),
  minTemperature: () => fn('MIN', col('Reading.temperatureC')),
  maxTemperature: () => fn('MAX', col('Reading.temperatureC')),
  avgHumidity: () => round2(fn('AVG', col('Reading.humidityPct'))),
  maxWindSpeed: () => fn('MAX', col('Reading.windSpeedMs')),
  totalPrecipitation: () => round2(fn('SUM', col('Reading.precipitationMm'))),
}
export const METRIC_NAMES = Object.keys(METRICS)
export const DEFAULT_METRICS = ['count', 'avgTemperature']

/** Validates GET /datasets/:id/aggregates: the reading filters, plus groupBy and metrics. */
export function parseAggregateQuery(query) {
  const p = createQueryParser(query, [...FILTER_PARAMETERS, 'groupBy', 'metrics'])
  const filters = parseFilters(p)

  const groupBy = p.text('groupBy')
  if (!GROUP_BY.includes(groupBy)) p.fail('groupBy', `required, one of ${GROUP_BY.join(', ')}`)

  let metrics = DEFAULT_METRICS
  const raw = p.text('metrics')
  if (raw !== undefined) {
    const requested = raw.split(',').map((m) => m.trim())
    if (requested.some((m) => !METRIC_NAMES.includes(m))) {
      p.fail('metrics', `comma-separated, from ${METRIC_NAMES.join(', ')}`)
    }
    metrics = [...new Set(requested)]
  }

  return p.finish({ ...filters, groupBy, metrics })
}

export async function aggregateReadings(datasetId, q) {
  const key = GROUP_KEYS[q.groupBy]()
  // Grouping by station also returns the station's details. SQLite allows these bare columns
  // because they depend only on stationId, the group key.
  const stationColumns = q.groupBy === 'station'
    ? [[col('Station.code'), 'code'], [col('Station.name'), 'name'], [col('Station.region'), 'region']]
    : []

  // Always joined, even when no station column is used: leaving the join out measured no gain
  // (docs/adr/0002-dbp-aggregation-index.md), and one query shape is simpler.
  const rows = await Reading.findAll({
    where: { [Op.and]: filterConditions(datasetId, q) },
    include: [{ model: Station, attributes: [], ...(q.region && { where: { region: q.region } }) }],
    attributes: [[key, 'key'], ...stationColumns, ...q.metrics.map((m) => [METRICS[m](), m])],
    group: [key],
    order: [[key, 'ASC']],
    raw: true,
  })

  const items = rows.map(({ key: groupKey, code, name, region, ...metrics }) => ({
    key: groupKey,
    ...(q.groupBy === 'station' && { station: { id: groupKey, code, name, region } }),
    ...metrics,
  }))
  return { groupBy: q.groupBy, metrics: q.metrics, items }
}
