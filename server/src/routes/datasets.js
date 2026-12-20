import { Router } from 'express'
import { requireAuth, requireRole } from '../middleware/auth.js'
import { findReadableDataset, listDatasets, parseId } from '../services/datasets.js'
import { findReadings, parseReadingQuery } from '../services/readings.js'
import { aggregateReadings, parseAggregateQuery } from '../services/aggregates.js'
import { createDataset, addReadings, submitDataset, archiveDataset } from '../services/workflow.js'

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

// Curation (UC8), admins only: the workflow of docs/requirements.md §3.
const adminOnly = requireRole('admin')

datasetsRouter.post('/', adminOnly, async (req, res) => {
  res.status(201).json({ dataset: await createDataset(req.user, req.body) })
})

datasetsRouter.post('/:id/readings', adminOnly, async (req, res) => {
  res.status(201).json(await addReadings(parseId(req.params.id), req.body))
})

// 202: accepted; validation continues after the response (GET the dataset to see the outcome).
datasetsRouter.post('/:id/submit', adminOnly, async (req, res) => {
  res.status(202).json({ dataset: await submitDataset(parseId(req.params.id)) })
})

datasetsRouter.post('/:id/archive', adminOnly, async (req, res) => {
  res.json({ dataset: await archiveDataset(parseId(req.params.id)) })
})
