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

// Sequelize's SQLite driver labels every constraint failure except foreign keys as
// SequelizeUniqueConstraintError, CHECK violations included; SQLite's real message is on err.parent.
// A CHECK failure means bad input (400), not a duplicate (409), so check the message first.
function fromSequelize(err) {
  const sqliteMessage = err.parent?.message ?? ''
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
