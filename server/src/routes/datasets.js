import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { findReadableDataset, listDatasets, parseId } from '../services/datasets.js'
import { findReadings, parseReadingQuery } from '../services/readings.js'
import { aggregateReadings, parseAggregateQuery } from '../services/aggregates.js'

export const datasetsRouter = Router()

datasetsRouter.use(requireAuth)

datasetsRouter.get('/', async (req, res) => {
  res.json({ items: await listDatasets(req.user, req.query.status) })
})

datasetsRouter.get('/:id', async (req, res) => {
  res.json({ dataset: await findReadableDataset(req.user, parseId(req.params.id)) })
})

datasetsRouter.get('/:id/readings', async (req, res) => {
  const dataset = await findReadableDataset(req.user, parseId(req.params.id))
  res.json(await findReadings(dataset.id, parseReadingQuery(req.query)))
})

datasetsRouter.get('/:id/aggregates', async (req, res) => {
  const dataset = await findReadableDataset(req.user, parseId(req.params.id))
  res.json(await aggregateReadings(dataset.id, parseAggregateQuery(req.query)))
})
