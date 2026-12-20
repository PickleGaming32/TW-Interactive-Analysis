import express from 'express'
import { sequelize } from './db.js'

export const app = express()

app.use(express.json())

app.get('/api/health', async (req, res) => {
  await sequelize.authenticate()
  res.json({ status: 'ok', db: 'ok' })
})

// Every error response has the same shape: { error: { code, message } }.
app.use((req, res) => {
  res.status(404).json({ error: { code: 'NOT_FOUND', message: 'Route not found' } })
})

// Express 5 forwards rejected promises from async handlers here.
// The 4th parameter must stay: Express recognises error handlers by their arity.
app.use((err, req, res, next) => {
  console.error(err)
  res.status(500).json({ error: { code: 'INTERNAL', message: 'Internal server error' } })
})
