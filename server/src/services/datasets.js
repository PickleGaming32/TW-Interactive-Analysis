import { Dataset, DATASET_STATUSES } from '../models/index.js'
import { HttpError, validationError } from '../middleware/errors.js'

// Analysts may open published datasets and, by id only, archived ones (so saved analyses keep
// working). Drafts and datasets being validated exist only for admins.
const READABLE_BY_ANALYSTS = ['published', 'archived']

const notFound = () => new HttpError(404, 'NOT_FOUND', 'Dataset not found')

export function parseId(raw) {
  if (!/^[1-9]\d{0,9}$/.test(raw)) throw validationError([{ field: 'id', issue: 'must be a positive integer' }])
  return Number(raw)
}

// 404 rather than 403 for a dataset the caller may not see: the answer does not reveal it exists.
export async function findReadableDataset(user, id) {
  const dataset = await Dataset.findByPk(id)
  if (!dataset) throw notFound()
  if (user.role !== 'admin' && !READABLE_BY_ANALYSTS.includes(dataset.status)) throw notFound()
  return dataset
}

export async function listDatasets(user, status) {
  if (status !== undefined && (typeof status !== 'string' || !DATASET_STATUSES.includes(status))) {
    throw validationError([{ field: 'status', issue: `one of ${DATASET_STATUSES.join(', ')}` }])
  }
  const order = [['id', 'ASC']]
  if (user.role === 'admin') return Dataset.findAll({ where: status ? { status } : {}, order })
  // Analysts' catalogue holds only published datasets; asking for another status finds nothing.
  if (status && status !== 'published') return []
  return Dataset.findAll({ where: { status: 'published' }, order })
}
