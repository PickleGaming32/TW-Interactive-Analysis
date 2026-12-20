import { Op } from 'sequelize'
import { sequelize, Dataset, Reading, Station, RANGES } from '../models/index.js'
import { HttpError, validationError, isObject, rejectUnknownFields, datasetNotDraft } from '../middleware/errors.js'

// The dataset publishing workflow, docs/requirements.md §3 (invariant I4).
export const TRANSITIONS = [
  { from: 'draft', to: 'validating', by: 'admin' }, // submit
  { from: 'validating', to: 'published', by: 'system' }, // validation passed
  { from: 'validating', to: 'draft', by: 'system' }, // validation failed or was interrupted
  { from: 'published', to: 'archived', by: 'admin' }, // archive
]
export const isAllowedTransition = (from, to) => TRANSITIONS.some((t) => t.from === from && t.to === to)

// One read-free UPDATE ... WHERE id = ? AND status = <from>: SQLite applies it atomically, so of two
// concurrent submits exactly one changes the row and the other sees 0 rows changed. Returns whether
// this call made the transition.
async function transition(id, from, to, fields = {}, condition) {
  if (!isAllowedTransition(from, to)) throw new Error(`Not a workflow transition: ${from} → ${to}`)
  const where = { id, status: from }
  const [changed] = await Dataset.update({ ...fields, status: to }, { where: condition ? { [Op.and]: [where, condition] } : where })
  return changed === 1
}

const notFound = () => new HttpError(404, 'NOT_FOUND', 'Dataset not found')
const invalidTransition = (message) => new HttpError(409, 'INVALID_TRANSITION', message)

async function findOrFail(id) {
  const dataset = await Dataset.findByPk(id)
  if (!dataset) throw notFound()
  return dataset
}

// ---------------------------------------------------------------- admin actions

export async function createDataset(user, body) {
  rejectUnknownFields(body, ['name', 'description'])
  const { name, description = null } = body
  const details = []
  if (typeof name !== 'string' || !name.trim() || name.trim().length > 100) details.push({ field: 'name', issue: 'a string of 1 to 100 characters' })
  if (description !== null && (typeof description !== 'string' || description.length > 2000)) {
    details.push({ field: 'description', issue: 'a string of at most 2000 characters, or null' })
  }
  if (details.length) throw validationError(details)
  return Dataset.create({ name: name.trim(), description, createdById: user.id }) // duplicate name → 409
}

// 4,000 readings × 7 columns = 28,000 bound values: one INSERT statement under SQLite's limit of
// 32,766, so an upload is all-or-nothing without a transaction.
export const MAX_UPLOAD = 4000
const MAX_DETAILS = 20
const READING_FIELDS = ['stationId', 'recordedAt', 'temperatureC', 'humidityPct', 'windSpeedMs', 'precipitationMm']

function parseUpload(body) {
  rejectUnknownFields(body, ['readings'])
  const { readings } = body
  if (!Array.isArray(readings) || readings.length < 1 || readings.length > MAX_UPLOAD) {
    throw validationError([{ field: 'readings', issue: `an array of 1 to ${MAX_UPLOAD} readings` }])
  }
  const details = []
  const rows = readings.map((reading, i) => {
    const fail = (field, issue) => details.push({ field: `readings[${i}]${field ? `.${field}` : ''}`, issue })
    if (!isObject(reading)) return fail(null, 'must be an object')
    for (const key of Object.keys(reading)) if (!READING_FIELDS.includes(key)) fail(key, 'unknown field')
    const { stationId, recordedAt } = reading
    if (!Number.isInteger(stationId) || stationId < 1) fail('stationId', 'a positive integer')
    const at = typeof recordedAt === 'string' ? new Date(recordedAt) : null
    if (!at || Number.isNaN(at.getTime())) fail('recordedAt', 'an ISO 8601 date-time')
    for (const field of READING_FIELDS.slice(2)) {
      const [min, max] = RANGES[field]
      const value = reading[field]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
        fail(field, max === Infinity ? `a number ≥ ${min}` : `a number from ${min} to ${max}`)
      }
    }
    return { ...reading, recordedAt: at }
  })
  if (details.length) throw validationError(details.slice(0, MAX_DETAILS))
  return rows
}

export async function addReadings(id, body) {
  const rows = parseUpload(body)
  const dataset = await findOrFail(id)
  // Checked here for a clear answer; the trigger enforces it again inside the INSERT (I4).
  if (dataset.status !== 'draft') throw datasetNotDraft()

  const stationIds = [...new Set(rows.map((r) => r.stationId))]
  const known = new Set((await Station.findAll({ where: { id: stationIds }, attributes: ['id'] })).map((s) => s.id))
  const unknown = rows.flatMap((r, i) => (known.has(r.stationId) ? [] : [{ field: `readings[${i}].stationId`, issue: 'unknown station' }]))
  if (unknown.length) throw validationError(unknown.slice(0, MAX_DETAILS))

  // Request validation above matches the CHECK constraints, which stay as the last line (I5);
  // a duplicate (station, time) is a 409 from the UNIQUE constraint.
  await Reading.bulkCreate(rows.map((r) => ({ ...r, datasetId: id })), { validate: false })
  return { added: rows.length }
}

export async function submitDataset(id) {
  const hasReadings = sequelize.literal('EXISTS (SELECT 1 FROM `Readings` WHERE `Readings`.`datasetId` = `Datasets`.`id`)')
  if (!(await transition(id, 'draft', 'validating', { validationError: null }, hasReadings))) {
    const dataset = await findOrFail(id)
    if (dataset.status !== 'draft') throw invalidTransition(`Only a draft can be submitted; this dataset is ${dataset.status}`)
    throw invalidTransition('A dataset needs at least one reading to be submitted')
  }
  const dataset = await Dataset.findByPk(id)
  // Runs after the response is sent; the dataset leaves `validating` when it finishes.
  void validateDataset(id)
  return dataset
}

export async function archiveDataset(id) {
  if (!(await transition(id, 'published', 'archived'))) {
    const dataset = await findOrFail(id)
    throw invalidTransition(`Only a published dataset can be archived; this dataset is ${dataset.status}`)
  }
  return Dataset.findByPk(id)
}

// ---------------------------------------------------------------- system transitions

// The database already guarantees each reading on its own (stations exist, ranges, uniqueness: I5).
// Validation checks what no row constraint can: rules about the dataset as a whole, or about time.
export const MAX_HOURLY_JUMP_C = 20

export async function findValidationProblems(datasetId) {
  const problems = []
  const future = await Reading.count({ where: { datasetId, recordedAt: { [Op.gt]: new Date() } } })
  if (future) problems.push(`${future} reading(s) dated in the future`)

  // Consecutive readings of one station at most an hour apart, in SQL with a window function: the
  // database walks the (datasetId, stationId, recordedAt) index and returns a single number.
  const { jumps } = await sequelize.query(
    `SELECT COUNT(*) AS jumps FROM (
       SELECT ABS(temperatureC - LAG(temperatureC) OVER w) AS jump,
              unixepoch(recordedAt) - unixepoch(LAG(recordedAt) OVER w) AS gapSeconds
       FROM Readings WHERE datasetId = :datasetId
       WINDOW w AS (PARTITION BY stationId ORDER BY recordedAt))
     WHERE gapSeconds <= 3600 AND jump > :maxJump`,
    { replacements: { datasetId, maxJump: MAX_HOURLY_JUMP_C }, plain: true },
  )
  if (jumps) problems.push(`${jumps} temperature change(s) over ${MAX_HOURLY_JUMP_C} °C within an hour at one station`)
  return problems
}

export async function validateDataset(id) {
  try {
    const problems = await findValidationProblems(id)
    if (problems.length) await transition(id, 'validating', 'draft', { validationError: problems.join('; ') })
    else await transition(id, 'validating', 'published', { publishedAt: new Date() })
  } catch (err) {
    // Never leave a dataset stuck in `validating` because of an unexpected error.
    console.error(err.stack)
    await transition(id, 'validating', 'draft', { validationError: 'validation could not run' }).catch(() => {})
  }
}

// At startup: a dataset left `validating` by a stopped server goes back to draft (requirements §3).
export async function recoverInterruptedValidations() {
  const [count] = await Dataset.update({ status: 'draft', validationError: 'interrupted' }, { where: { status: 'validating' } })
  return count
}
