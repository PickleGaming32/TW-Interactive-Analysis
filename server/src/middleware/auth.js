import { HttpError } from './errors.js'
import { userForToken } from '../services/auth.js'

export const SESSION_COOKIE = 'sid'

export const cookieOptions = {
  httpOnly: true, // not readable from JavaScript, so XSS cannot steal it
  sameSite: 'lax', // not sent on cross-site POSTs: the CSRF protection
  secure: process.env.NODE_ENV === 'production', // HTTPS-only in production
  path: '/',
}

export function readSessionToken(req) {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [name, ...value] = part.trim().split('=')
    if (name === SESSION_COOKIE) return value.join('=')
  }
  return null
}

// Runs on every /api request; sets req.user to the logged-in user or null.
export async function loadUser(req, res, next) {
  req.user = await userForToken(readSessionToken(req))
  next()
}

export function requireAuth(req, res, next) {
  if (!req.user) throw new HttpError(401, 'UNAUTHENTICATED', 'Login required')
  next()
}

export const requireRole = (role) => (req, res, next) => {
  if (!req.user) throw new HttpError(401, 'UNAUTHENTICATED', 'Login required')
  if (req.user.role !== role) throw new HttpError(403, 'FORBIDDEN', 'Not allowed for your role')
  next()
}
