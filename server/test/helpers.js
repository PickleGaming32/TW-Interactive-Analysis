import assert from 'node:assert/strict'
import request from 'supertest'
import { app } from '../src/app.js'
import { DEMO_PASSWORDS } from '../src/seed.js'

// A supertest agent keeps cookies between requests, like a browser. Seeded accounts only.
export async function loginAs(username) {
  const password = username === 'admin' ? DEMO_PASSWORDS.admin : DEMO_PASSWORDS.analyst
  const agent = request.agent(app)
  const res = await agent.post('/api/auth/login').send({ username, password })
  assert.equal(res.status, 200, `login as ${username} failed`)
  return agent
}

// Seeded dataset ids, in seed order.
export const DATASETS = { published: 1, draft: 2, archived: 3 }
