import { Op } from 'sequelize'
import { sequelize, Reading, Station, RANGES, REGION_NAMES, SORT_FIELDS } from '../models/index.js'
import { validationError } from '../middleware/errors.js'

export { SORT_FIELDS }
export const DEFAULT_LIMIT = 50
export const MAX_LIMIT = 500
const PARAMETERS = new Set(['stationId', 'region', 'from', 'to', 'minTemp', 'maxTemp', 'sort', 'limit', 'cursor'])

/**
 * Validates and converts the query string of GET /datasets/:id/readings.
 * Collects every problem, then throws one 400 listing them all.
 */
export function parseReadingQuery(query) {
  const details = []
  // Returns undefined on purpose: helpers `return fail(...)` to mean "no value". (Returning
  // push()'s result, the new array length, once made a repeated ?limit= crash with a 500.)
  const fail = (field, issue) => {
    details.push({ field, issue })
  }

  for (const key of Object.keys(query)) if (!PARAMETERS.has(key)) fail(key, 'unknown parameter')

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

  const [tMin, tMax] = RANGES.temperatureC
  const result = {
    stationId: number('stationId', { integer: true, min: 1 }),
    region: text('region'),
    from: date('from'),
    to: date('to'),
    minTemp: number('minTemp', { min: tMin, max: tMax }),
    maxTemp: number('maxTemp', { min: tMin, max: tMax }),
    limit: number('limit', { integer: true, min: 1, max: MAX_LIMIT }) ?? DEFAULT_LIMIT,
    sort: { field: 'recordedAt', desc: false },
    cursor: undefined,
  }

  if (result.region !== undefined && !REGION_NAMES.includes(result.region)) fail('region', 'unknown region')
  if (result.from && result.to && result.from >= result.to) fail('to', 'must be after from')
  if (result.minTemp !== undefined && result.maxTemp !== undefined && result.minTemp > result.maxTemp) {
    fail('maxTemp', 'must not be below minTemp')
  }

  const sort = text('sort')
  if (sort !== undefined) {
    const desc = sort.startsWith('-')
    const field = desc ? sort.slice(1) : sort
    if (SORT_FIELDS.includes(field)) result.sort = { field, desc }
    else fail('sort', `one of ${SORT_FIELDS.join(', ')}, optionally prefixed with -`)
  }

  const cursor = text('cursor')
  if (cursor !== undefined) {
    result.cursor = decodeCursor(cursor, result.sort)
    if (!result.cursor) fail('cursor', 'invalid, or created for a different sort order')
  }

  if (details.length) throw validationError(details)
  return result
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
  const conditions = [{ datasetId }]
  if (q.stationId !== undefined) conditions.push({ stationId: q.stationId })
  if (q.from) conditions.push({ recordedAt: { [Op.gte]: q.from } })
  if (q.to) conditions.push({ recordedAt: { [Op.lt]: q.to } })
  if (q.minTemp !== undefined) conditions.push({ temperatureC: { [Op.gte]: q.minTemp } })
  if (q.maxTemp !== undefined) conditions.push({ temperatureC: { [Op.lte]: q.maxTemp } })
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
