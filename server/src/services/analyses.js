import { SavedAnalysis } from '../models/index.js'
import { HttpError, validationError } from '../middleware/errors.js'
import { parseReadingQuery } from './readings.js'
import { findReadableDataset } from './datasets.js'

export const CHART_TYPES = ['table', 'line', 'bar', 'histogram']
// Paging belongs to one viewing session, not to the saved analysis.
const UNSAVABLE_PARAMETERS = ['cursor', 'limit']

const notFound = () => new HttpError(404, 'NOT_FOUND', 'Analysis not found')
const PUBLIC_FIELDS = ['id', 'name', 'datasetId', 'definition', 'createdAt', 'updatedAt']
const toPublic = (analysis) => Object.fromEntries(PUBLIC_FIELDS.map((f) => [f, analysis[f]]))

function rejectUnknownFields(body, allowed) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw validationError([{ field: 'body', issue: 'must be a JSON object' }])
  }
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key))
  if (unknown.length) throw validationError(unknown.map((field) => ({ field, issue: 'unknown field' })))
}

/**
 * A definition is { query, chartType }, where `query` holds exactly the parameters of
 * GET /datasets/:id/readings. It is validated by the same parser as that endpoint, so a saved
 * analysis can always be run. Values are stored as strings, ready to put in a query string.
 */
function normalizeDefinition(definition) {
  rejectUnknownFields(definition, ['query', 'chartType'])
  const { query = {}, chartType } = definition
  const details = []

  if (!CHART_TYPES.includes(chartType)) details.push({ field: 'definition.chartType', issue: `one of ${CHART_TYPES.join(', ')}` })

  let normalized = {}
  if (typeof query !== 'object' || query === null || Array.isArray(query)) {
    details.push({ field: 'definition.query', issue: 'must be an object' })
  } else {
    for (const [key, value] of Object.entries(query)) {
      if (UNSAVABLE_PARAMETERS.includes(key)) details.push({ field: `definition.query.${key}`, issue: 'cannot be saved' })
      else if (typeof value === 'string' || typeof value === 'number') normalized[key] = String(value)
      else details.push({ field: `definition.query.${key}`, issue: 'must be a string or number' })
    }
    try {
      parseReadingQuery(normalized)
    } catch (err) {
      if (err.code !== 'VALIDATION_ERROR') throw err
      details.push(...err.details.map((d) => ({ ...d, field: `definition.query.${d.field}` })))
    }
  }

  if (details.length) throw validationError(details)
  return { query: normalized, chartType }
}

// Every lookup is scoped to the owner in the WHERE clause, so another user's analysis is not
// "forbidden": it does not exist for the caller (404). This holds for admins too.
async function findOwn(user, id) {
  const analysis = await SavedAnalysis.findOne({ where: { id, ownerId: user.id } })
  if (!analysis) throw notFound()
  return analysis
}

// Explicit, because Sequelize's len validator stringifies first and would accept 123 as "123".
function checkName(name) {
  if (typeof name !== 'string' || name.trim().length < 1 || name.length > 100) {
    throw validationError([{ field: 'name', issue: '1–100 characters' }])
  }
  return name.trim()
}

async function requireEditableDataset(user, datasetId) {
  const dataset = await findReadableDataset(user, datasetId)
  if (dataset.status === 'archived') {
    throw new HttpError(409, 'DATASET_ARCHIVED', 'Analyses on an archived dataset can be opened and run, but not created or edited')
  }
}

export async function listOwn(user) {
  const analyses = await SavedAnalysis.findAll({ where: { ownerId: user.id }, order: [['updatedAt', 'DESC'], ['id', 'DESC']] })
  return analyses.map(toPublic)
}

export async function getOwn(user, id) {
  return toPublic(await findOwn(user, id))
}

export async function createAnalysis(user, body) {
  rejectUnknownFields(body, ['name', 'datasetId', 'definition'])
  const name = checkName(body.name)
  if (!Number.isInteger(body.datasetId) || body.datasetId < 1) {
    throw validationError([{ field: 'datasetId', issue: 'must be a positive integer' }])
  }
  const definition = normalizeDefinition(body.definition ?? {})
  await requireEditableDataset(user, body.datasetId)
  const analysis = await SavedAnalysis.create({ name, datasetId: body.datasetId, definition, ownerId: user.id })
  return toPublic(analysis)
}

export async function updateAnalysis(user, id, body) {
  rejectUnknownFields(body, ['name', 'definition'])
  if (!('name' in body) && !('definition' in body)) {
    throw validationError([{ field: 'body', issue: 'nothing to update: give name and/or definition' }])
  }
  const analysis = await findOwn(user, id)
  await requireEditableDataset(user, analysis.datasetId)
  if ('name' in body) analysis.name = checkName(body.name)
  if ('definition' in body) analysis.definition = normalizeDefinition(body.definition)
  await analysis.save()
  return toPublic(analysis)
}

export async function deleteAnalysis(user, id) {
  await (await findOwn(user, id)).destroy()
}
