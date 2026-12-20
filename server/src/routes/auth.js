import { Router } from 'express'
import { User } from '../models/index.js'
import { validationError, HttpError } from '../middleware/errors.js'
import { SESSION_COOKIE, cookieOptions, readSessionToken, requireAuth } from '../middleware/auth.js'
import { hashPassword, checkCredentials, createSession, destroySession, publicUser } from '../services/auth.js'

export const authRouter = Router()

const USERNAME = /^[A-Za-z0-9_.-]{3,32}$/

function readCredentials(body) {
  const { username, password } = body ?? {}
  const details = []
  if (typeof username !== 'string' || !USERNAME.test(username)) {
    details.push({ field: 'username', issue: '3–32 characters: letters, digits, _ . -' })
  }
  // The upper bound stops multi-megabyte "passwords" from being hashed.
  if (typeof password !== 'string' || password.length < 8 || password.length > 128) {
    details.push({ field: 'password', issue: '8–128 characters' })
  }
  if (details.length) throw validationError(details)
  return { username, password }
}

// Self-registration always creates an analyst: any `role` in the body is ignored.
authRouter.post('/register', async (req, res) => {
  const { username, password } = readCredentials(req.body)
  const user = await User.create({ username, passwordHash: await hashPassword(password), role: 'analyst' })
  res.status(201).json({ user: publicUser(user) })
})

authRouter.post('/login', async (req, res) => {
  const { username, password } = readCredentials(req.body)
  const user = await checkCredentials(username, password)
  // Same answer for "no such user" and "wrong password": no account enumeration.
  if (!user) throw new HttpError(401, 'UNAUTHENTICATED', 'Invalid username or password')

  await destroySession(readSessionToken(req)) // a fresh session id on every login
  const { token, expiresAt } = await createSession(user.id)
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions, expires: expiresAt })
  res.json({ user: publicUser(user) })
})

authRouter.post('/logout', requireAuth, async (req, res) => {
  await destroySession(readSessionToken(req))
  res.clearCookie(SESSION_COOKIE, cookieOptions)
  res.status(204).end()
})

authRouter.get('/me', requireAuth, (req, res) => {
  res.json({ user: publicUser(req.user) })
})
