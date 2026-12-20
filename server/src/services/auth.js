import { scrypt as scryptCallback, randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { Op } from 'sequelize'
import { Session, User } from '../models/index.js'

const scrypt = promisify(scryptCallback)

// scrypt from Node's standard library (no native dependency). N=2^14, r=8, p=5 is one of OWASP's
// recommended parameter sets: ~100 ms and 16 MiB per hash. The async version runs on libuv's
// thread pool, so hashing does not block the event loop.
const PARAMS = { N: 2 ** 14, r: 8, p: 5 }
const KEY_LENGTH = 64
const MAX_MEMORY = 64 * 1024 * 1024

// Stored as scrypt$N$r$p$salt$hash, so the parameters can be raised later without breaking old hashes.
export async function hashPassword(password) {
  const salt = randomBytes(16)
  const hash = await scrypt(password, salt, KEY_LENGTH, { ...PARAMS, maxmem: MAX_MEMORY })
  return ['scrypt', PARAMS.N, PARAMS.r, PARAMS.p, salt.toString('base64'), hash.toString('base64')].join('$')
}

export async function verifyPassword(password, stored) {
  const parts = String(stored).split('$')
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false
  const [, N, r, p, salt, expectedBase64] = parts
  const expected = Buffer.from(expectedBase64, 'base64')
  // Without this, a truncated stored hash would compare two empty buffers and accept any password.
  if (expected.length !== KEY_LENGTH) return false
  const actual = await scrypt(password, Buffer.from(salt, 'base64'), KEY_LENGTH, { N: +N, r: +r, p: +p, maxmem: MAX_MEMORY })
  return timingSafeEqual(actual, expected)
}

// Login for an unknown username still runs one scrypt, so response time does not reveal whether
// the account exists.
let dummyHash
export async function checkCredentials(username, password) {
  const user = await User.findOne({ where: { username } })
  dummyHash ??= hashPassword('not-a-real-password')
  const ok = await verifyPassword(password, user ? user.passwordHash : await dummyHash)
  return ok && user ? user : null
}

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000

// The cookie carries a random token; the database stores only its SHA-256, so a leaked database
// does not contain usable session ids.
const hashToken = (token) => createHash('sha256').update(token).digest('hex')

export async function createSession(userId) {
  await Session.destroy({ where: { expiresAt: { [Op.lte]: new Date() } } }) // opportunistic cleanup
  const token = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + SESSION_TTL_MS)
  await Session.create({ tokenHash: hashToken(token), userId, expiresAt })
  return { token, expiresAt }
}

export async function userForToken(token) {
  if (!token) return null
  const session = await Session.findByPk(hashToken(token), { include: User })
  if (!session) return null
  if (session.expiresAt <= new Date()) {
    await session.destroy()
    return null
  }
  return session.User
}

export async function destroySession(token) {
  if (token) await Session.destroy({ where: { tokenHash: hashToken(token) } })
}

export const publicUser = ({ id, username, role }) => ({ id, username, role })
