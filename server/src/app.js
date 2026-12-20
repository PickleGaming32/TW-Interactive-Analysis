import express from 'express'
import { sequelize } from './db.js'
import { loadUser } from './middleware/auth.js'
import { errorHandler, notFound } from './middleware/errors.js'
import { authRouter } from './routes/auth.js'
import { usersRouter } from './routes/users.js'
import { datasetsRouter } from './routes/datasets.js'
import { analysesRouter } from './routes/analyses.js'

export const app = express()

app.disable('x-powered-by')
// 1 MB fits the largest readings upload (4,000 readings, about 550 kB); the default 100 kB would not.
app.use(express.json({ limit: '1mb' }))

app.get('/api/health', async (req, res) => {
  await sequelize.authenticate()
  res.json({ status: 'ok', db: 'ok' })
})

app.use('/api', loadUser)
app.use('/api/auth', authRouter)
app.use('/api/users', usersRouter)
app.use('/api/datasets', datasetsRouter)
app.use('/api/analyses', analysesRouter)

app.use(notFound)
app.use(errorHandler)
