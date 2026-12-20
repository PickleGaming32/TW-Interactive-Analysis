import { test, before, describe } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import request from 'supertest'
import { app } from '../src/app.js'
import { sequelize, User, Session } from '../src/models/index.js'
import { hashPassword, verifyPassword, createSession } from '../src/services/auth.js'

const PASSWORD = 'correct-horse-battery'

async function loggedIn(username, password = PASSWORD) {
  const agent = request.agent(app) // keeps cookies between requests, like a browser
  const res = await agent.post('/api/auth/login').send({ username, password })
  assert.equal(res.status, 200)
  return agent
}

before(async () => {
  await sequelize.sync({ force: true })
  const passwordHash = await hashPassword(PASSWORD)
  await User.bulkCreate([
    { username: 'admin', passwordHash, role: 'admin' },
    { username: 'alice', passwordHash, role: 'analyst' },
  ])
})

describe('password hashing', () => {
  test('hash is not the password, is salted, and verifies', async () => {
    const [a, b] = await Promise.all([hashPassword(PASSWORD), hashPassword(PASSWORD)])
    assert.match(a, /^scrypt\$16384\$8\$5\$/)
    assert.ok(!a.includes(PASSWORD))
    assert.notEqual(a, b, 'two hashes of one password differ (random salt)')
    assert.equal(await verifyPassword(PASSWORD, a), true)
    assert.equal(await verifyPassword('wrong-password', a), false)
  })

  test('malformed or truncated stored hashes never verify', async () => {
    const valid = await hashPassword(PASSWORD)
    const truncated = valid.split('$').slice(0, 5).concat('').join('$') // empty hash part
    for (const stored of ['!', '', 'bcrypt$x', truncated]) {
      assert.equal(await verifyPassword(PASSWORD, stored), false, `accepted ${JSON.stringify(stored)}`)
    }
  })
})

describe('register', () => {
  test('creates an analyst and never returns the hash', async () => {
    const res = await request(app).post('/api/auth/register').send({ username: 'bob', password: PASSWORD })
    assert.equal(res.status, 201)
    assert.deepEqual(Object.keys(res.body.user).sort(), ['id', 'role', 'username'])
    assert.equal(res.body.user.role, 'analyst')
    const stored = await User.findOne({ where: { username: 'bob' } })
    assert.notEqual(stored.passwordHash, PASSWORD)
  })

  test('ignores a role in the body: nobody can self-register as admin', async () => {
    const res = await request(app).post('/api/auth/register').send({ username: 'mallory', password: PASSWORD, role: 'admin' })
    assert.equal(res.status, 201)
    assert.equal(res.body.user.role, 'analyst')
  })

  test('duplicate username → 409', async () => {
    const res = await request(app).post('/api/auth/register').send({ username: 'alice', password: PASSWORD })
    assert.equal(res.status, 409)
    assert.equal(res.body.error.code, 'CONFLICT')
  })

  for (const [label, body, field] of [
    ['username too short', { username: 'ab', password: PASSWORD }, 'username'],
    ['username with spaces', { username: 'a b c', password: PASSWORD }, 'username'],
    ['username not a string', { username: 123, password: PASSWORD }, 'username'],
    ['password too short', { username: 'carol', password: 'short' }, 'password'],
    ['password too long', { username: 'carol', password: 'x'.repeat(129) }, 'password'],
    ['missing fields', {}, 'username'],
  ]) {
    test(`invalid input → 400 (${label})`, async () => {
      const res = await request(app).post('/api/auth/register').send(body)
      assert.equal(res.status, 400)
      assert.equal(res.body.error.code, 'VALIDATION_ERROR')
      assert.ok(res.body.error.details.some((d) => d.field === field))
    })
  }

  test('malformed JSON → 400, not 500', async () => {
    const res = await request(app).post('/api/auth/register').set('Content-Type', 'application/json').send('{"username": ')
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_ERROR')
  })

  test('a body over the 100 kB JSON limit → 413, not 500', async () => {
    const res = await request(app).post('/api/auth/register').send({ username: 'big', password: 'x'.repeat(200_000) })
    assert.equal(res.status, 413)
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE')
  })

  test('no body at all → 400 naming the missing fields, not 500', async () => {
    for (const path of ['/api/auth/register', '/api/auth/login']) {
      const res = await request(app).post(path)
      assert.equal(res.status, 400, path)
      assert.equal(res.body.error.code, 'VALIDATION_ERROR', path)
    }
  })
})

describe('login, session and logout', () => {
  test('login sets an httpOnly, SameSite=Lax session cookie', async () => {
    const res = await request(app).post('/api/auth/login').send({ username: 'alice', password: PASSWORD })
    assert.equal(res.status, 200)
    assert.equal(res.body.user.username, 'alice')
    const cookie = res.headers['set-cookie'][0]
    assert.match(cookie, /^sid=/)
    assert.match(cookie, /HttpOnly/)
    assert.match(cookie, /SameSite=Lax/)
  })

  test('the database stores only a hash of the session token', async () => {
    const { token } = await createSession((await User.findOne({ where: { username: 'alice' } })).id)
    assert.equal(await Session.count({ where: { tokenHash: token } }), 0)
  })

  test('wrong password and unknown user get the identical 401', async () => {
    const wrong = await request(app).post('/api/auth/login').send({ username: 'alice', password: 'wrong-password' })
    const unknown = await request(app).post('/api/auth/login').send({ username: 'nobody', password: 'wrong-password' })
    assert.equal(wrong.status, 401)
    assert.deepEqual(wrong.body, unknown.body)
    assert.equal(wrong.headers['set-cookie'], undefined)
  })

  test('/me returns the logged-in user', async () => {
    const agent = await loggedIn('alice')
    const res = await agent.get('/api/auth/me')
    assert.equal(res.status, 200)
    assert.equal(res.body.user.username, 'alice')
  })

  test('after logout the old cookie no longer works', async () => {
    const login = await request(app).post('/api/auth/login').send({ username: 'alice', password: PASSWORD })
    const cookie = login.headers['set-cookie'][0].split(';')[0]
    assert.equal((await request(app).post('/api/auth/logout').set('Cookie', cookie)).status, 204)
    assert.equal((await request(app).get('/api/auth/me').set('Cookie', cookie)).status, 401)
  })

  test('logging in again replaces the previous session', async () => {
    const agent = await loggedIn('alice')
    const before = await Session.count()
    await agent.post('/api/auth/login').send({ username: 'alice', password: PASSWORD })
    assert.equal(await Session.count(), before)
  })

  test('an expired session is rejected and removed', async () => {
    const alice = await User.findOne({ where: { username: 'alice' } })
    const { token } = await createSession(alice.id)
    const tokenHash = createHash('sha256').update(token).digest('hex')
    await Session.update({ expiresAt: new Date(Date.now() - 1000) }, { where: { tokenHash } })
    assert.equal((await request(app).get('/api/auth/me').set('Cookie', `sid=${token}`)).status, 401)
    assert.equal(await Session.count({ where: { tokenHash } }), 0)
  })

  for (const [label, headers] of [
    ['no cookie', {}],
    ['forged token', { Cookie: 'sid=forged-token-value' }],
    ['empty token', { Cookie: 'sid=' }],
  ]) {
    test(`unauthenticated (${label}) → 401`, async () => {
      const res = await request(app).get('/api/auth/me').set(headers)
      assert.equal(res.status, 401)
      assert.equal(res.body.error.code, 'UNAUTHENTICATED')
    })
  }
})

describe('roles (invariant I3)', () => {
  test('admin can list users, without password hashes', async () => {
    const res = await (await loggedIn('admin')).get('/api/users')
    assert.equal(res.status, 200)
    assert.ok(res.body.items.length >= 2)
    assert.ok(res.body.items.every((u) => !('passwordHash' in u)))
  })

  test('analyst → 403 on an admin route', async () => {
    const res = await (await loggedIn('alice')).get('/api/users')
    assert.equal(res.status, 403)
    assert.equal(res.body.error.code, 'FORBIDDEN')
  })

  test('anonymous → 401 on an admin route', async () => {
    assert.equal((await request(app).get('/api/users')).status, 401)
  })
})
