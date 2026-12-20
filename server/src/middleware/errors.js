// One error shape for the whole API: { error: { code, message, details? } }.

export class HttpError extends Error {
  constructor(status, code, message, details) {
    super(message)
    this.status = status
    this.code = code
    this.details = details
  }
}

export const validationError = (details) => new HttpError(400, 'VALIDATION_ERROR', 'Invalid request', details)

export const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value)

/** 400 unless `body` is a JSON object whose keys are all in `allowed`. */
export function rejectUnknownFields(body, allowed) {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw validationError([{ field: 'body', issue: 'must be a JSON object' }])
  }
  const unknown = Object.keys(body).filter((key) => !allowed.includes(key))
  if (unknown.length) throw validationError(unknown.map((field) => ({ field, issue: 'unknown field' })))
}

// Raised by the service and by the readings_draft_only_* triggers (I4).
export const datasetNotDraft = () => new HttpError(409, 'DATASET_NOT_DRAFT', 'Readings can only change while the dataset is a draft')

// Sequelize's SQLite driver labels every constraint failure except foreign keys as
// SequelizeUniqueConstraintError, CHECK violations included; SQLite's real message is on err.parent.
// A CHECK failure means bad input (400), not a duplicate (409), so check the message first.
function fromSequelize(err) {
  const sqliteMessage = err.parent?.message ?? ''
  if (sqliteMessage.includes('DATASET_NOT_DRAFT')) return datasetNotDraft()
  if (sqliteMessage.includes('CHECK constraint failed')) {
    return validationError([{ field: null, issue: 'a value is outside its allowed range' }])
  }
  switch (err.name) {
    case 'SequelizeValidationError':
      return validationError(err.errors.map((e) => ({ field: e.path, issue: e.message })))
    case 'SequelizeUniqueConstraintError':
      return new HttpError(409, 'CONFLICT', 'Already exists', err.errors.map((e) => ({ field: e.path, issue: 'must be unique' })))
    case 'SequelizeForeignKeyConstraintError':
      return new HttpError(409, 'CONFLICT', 'A referenced record is missing or still in use')
    default:
      return null
  }
}

// express.json() marks its own errors with `type`.
function fromBodyParser(err) {
  if (err.type === 'entity.parse.failed') return validationError([{ field: 'body', issue: 'malformed JSON' }])
  if (err.type === 'entity.too.large') return new HttpError(413, 'PAYLOAD_TOO_LARGE', 'Request body too large')
  return null
}

export function notFound(req, res) {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } })
}

// The 4th parameter must stay: Express recognises error handlers by their arity.
export function errorHandler(err, req, res, next) {
  let known = err instanceof HttpError ? err : (fromSequelize(err) ?? fromBodyParser(err))
  if (!known) {
    // Only the stack: Sequelize errors also carry the SQL and its parameters, which can include
    // password hashes, and must not reach the logs.
    console.error(err.stack)
    known = new HttpError(500, 'INTERNAL', 'Internal server error')
  }
  const { status, code, message, details } = known
  res.status(status).json({ error: { code, message, ...(details && { details }) } })
}
