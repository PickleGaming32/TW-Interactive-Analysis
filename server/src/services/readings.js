import { Op } from 'sequelize'
import { sequelize, Reading, Station, RANGES, REGION_NAMES, SORT_FIELDS } from '../models/index.js'
import { validationError } from '../middleware/errors.js'

export { SORT_FIELDS }
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 500
export const FILTER_PARAMETERS = ['stationId', 'region', 'from', 'to', 'minTemp', 'maxTemp']
const PAGE_PARAMETERS = ['sort', 'limit', 'cursor']

/**
 * Typed readers for a query string that record problems instead of throwing, so one 400 can list
 * every bad field. Shared by the readings and aggregates endpoints. `finish(result)` throws if
 * anything failed, otherwise returns `result`.
 */
export function createQueryParser(query, allowed) {
  const details = []
  // Returns undefined on purpose: readers `return fail(...)` to mean "no value". (Returning
  // push()'s result, the new array length, once made a repeated ?limit= crash with a 500.)
  const fail = (field, issue) => {
    details.push({ field, issue })
  }

  for (const key of Object.keys(query)) if (!allowed.includes(key)) fail(key, 'unknown parameter')

  // Express 5 turns ?a=1&a=2 into an array; every parameter here is single-valued.
  const text = (key) => {
    const value = query[key]
    if (value === undefined) return undefined
    if (typeof value !== 'string') return fail(key, 'must be given once')
    return value
  }
  const number = (key, { integer = false, min = -Infinity, max = Infinity } = {}) => {
    const raw = text(key)
    if (raw === undefined) return undefined
    const value = Number(raw)
    if (raw.trim() === '' || !Number.isFinite(value) || (integer && !Number.isInteger(value))) {
      return fail(key, integer ? 'must be an integer' : 'must be a number')
    }
    if (value < min || value > max) return fail(key, `must be between ${min} and ${max}`)
    return value
  }
  const date = (key) => {
    const raw = text(key)
    if (raw === undefined) return undefined
    const value = new Date(raw)
    if (Number.isNaN(value.getTime())) return fail(key, 'must be an ISO 8601 date-time')
    return value
  }
  const finish = (result) => {
    if (details.length) throw validationError(details)
    return result
  }
  return { fail, text, number, date, finish }
}

/** The filters common to readings, aggregates and saved analyses. */
export function parseFilters(p) {
  const [tMin, tMax] = RANGES.temperatureC
  const filters = {
    stationId: p.number('stationId', { integer: true, min: 1 }),
    region: p.text('region'),
    from: p.date('from'),
    to: p.date('to'),
    minTemp: p.number('minTemp', { min: tMin, max: tMax }),
    maxTemp: p.number('maxTemp', { min: tMin, max: tMax }),
  }
  if (filters.region !== undefined && !REGION_NAMES.includes(filters.region)) p.fail('region', 'unknown region')
  if (filters.from && filters.to && filters.from >= filters.to) p.fail('to', 'must be after from')
  if (filters.minTemp !== undefined && filters.maxTemp !== undefined && filters.minTemp > filters.maxTemp) {
    p.fail('maxTemp', 'must not be below minTemp')
  }
  return filters
}

/** Validates and converts the query string of GET /datasets/:id/readings. */
export function parseReadingQuery(query) {
  const p = createQueryParser(query, [...FILTER_PARAMETERS, ...PAGE_PARAMETERS])
  const result = {
    ...parseFilters(p),
    limit: p.number('limit', { integer: true, min: 1, max: MAX_LIMIT }) ?? DEFAULT_LIMIT,
    sort: { field: 'recordedAt', desc: false },
    cursor: undefined,
  }

  const sort = p.text('sort')
  if (sort !== undefined) {
    const desc = sort.startsWith('-')
    const field = desc ? sort.slice(1) : sort
    if (SORT_FIELDS.includes(field)) result.sort = { field, desc }
    else p.fail('sort', `one of ${SORT_FIELDS.join(', ')}, optionally prefixed with -`)
  }

  const cursor = p.text('cursor')
  if (cursor !== undefined) {
    result.cursor = decodeCursor(cursor, result.sort)
    if (!result.cursor) p.fail('cursor', 'invalid, or created for a different sort order')
  }

  return p.finish(result)
}

/**
 * WHERE conditions on Readings for the parsed filters. The region filter is not here: region is a
 * Station column, so callers put it on the Station join.
 */
export function filterConditions(datasetId, f) {
  const conditions = [{ datasetId }]
  if (f.stationId !== undefined) conditions.push({ stationId: f.stationId })
  if (f.from) conditions.push({ recordedAt: { [Op.gte]: f.from } })
  if (f.to) conditions.push({ recordedAt: { [Op.lt]: f.to } })
  if (f.minTemp !== undefined) conditions.push({ temperatureC: { [Op.gte]: f.minTemp } })
  if (f.maxTemp !== undefined) conditions.push({ temperatureC: { [Op.lte]: f.maxTemp } })
  return conditions
}

// The cursor is the last row's position in the sort order: its sort value and id. base64url keeps
// it URL-safe and signals "opaque" to clients; it is not a security boundary, since any cursor still
// only reaches rows the caller may already see.
const sortKey = ({ field, desc }) => (desc ? '-' : '') + field

function encodeCursor(row, sort) {
  const value = row[sort.field]
  const v = value instanceof Date ? value.toISOString() : value
  return Buffer.from(JSON.stringify({ s: sortKey(sort), v, id: row.id })).toString('base64url')
}

function decodeCursor(cursor, sort) {
  let parsed
  try {
    parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
  } catch {
    return null
  }
  if (parsed?.s !== sortKey(sort) || !Number.isInteger(parsed.id)) return null
  if (sort.field === 'recordedAt') {
    const v = new Date(parsed.v)
    return typeof parsed.v === 'string' && !Number.isNaN(v.getTime()) ? { v, id: parsed.id } : null
  }
  return Number.isFinite(parsed.v) ? { v: parsed.v, id: parsed.id } : null
}

/**
 * One page of readings. Keyset pagination: the order is (sortField, id), which is total because
 * id is unique, and each page continues strictly after the previous page's last (value, id).
 * That is why no row is skipped or repeated (invariant I2) while the data does not change.
 */
export async function findReadings(datasetId, q) {
  const { field, desc } = q.sort
  const conditions = filterConditions(datasetId, q)
  if (q.cursor) {
    // Row-value comparison: (field, id) > (v, id). SQLite seeks straight to that position in the
    // (datasetId, field) index (whose entries end with the rowid = id). The equivalent
    // `field > v OR (field = v AND id > lastId)` only seeks on `field`, then filters every tied row
    // before the cursor: 4 ms instead of 0.1 ms deep inside the 91% of zero-precipitation readings
    // (docs/adr/0001-dbp-indexes.md). Sequelize has no row-value syntax, hence the literal: `field`
    // comes from the SORT_FIELDS whitelist and both values are escaped.
    const column = (name) => `\`Reading\`.\`${name}\``
    conditions.push(
      sequelize.literal(`(${column(field)}, ${column('id')}) ${desc ? '<' : '>'} (${sequelize.escape(q.cursor.v)}, ${sequelize.escape(q.cursor.id)})`),
    )
  }

  const direction = desc ? 'DESC' : 'ASC'
  const rows = await Reading.findAll({
    where: { [Op.and]: conditions },
    attributes: ['id', 'recordedAt', 'temperatureC', 'humidityPct', 'windSpeedMs', 'precipitationMm'],
    // One JOIN instead of one station query per row (no N+1). The region filter lives on the join.
    include: [{ model: Station, attributes: ['id', 'code', 'name', 'region'], ...(q.region && { where: { region: q.region } }) }],
    order: [[field, direction], ['id', direction]],
    limit: q.limit + 1, // one extra row tells whether another page exists
  })

  const hasMore = rows.length > q.limit
  const items = rows.slice(0, q.limit).map((row) => {
    const { Station: station, ...reading } = row.get({ plain: true })
    return { ...reading, station }
  })
  return { items, nextCursor: hasMore ? encodeCursor(items.at(-1), q.sort) : null }
}
