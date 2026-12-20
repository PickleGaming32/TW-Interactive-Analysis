import { Router } from 'express'
import { requireAuth } from '../middleware/auth.js'
import { parseId } from '../services/datasets.js'
import { listOwn, getOwn, createAnalysis, updateAnalysis, deleteAnalysis } from '../services/analyses.js'

export const analysesRouter = Router()

analysesRouter.use(requireAuth)

analysesRouter.get('/', async (req, res) => {
  res.json({ items: await listOwn(req.user) })
})

analysesRouter.post('/', async (req, res) => {
  res.status(201).json({ analysis: await createAnalysis(req.user, req.body) })
})

analysesRouter.get('/:id', async (req, res) => {
  res.json({ analysis: await getOwn(req.user, parseId(req.params.id)) })
})

analysesRouter.patch('/:id', async (req, res) => {
  res.json({ analysis: await updateAnalysis(req.user, parseId(req.params.id), req.body) })
})

analysesRouter.delete('/:id', async (req, res) => {
  await deleteAnalysis(req.user, parseId(req.params.id))
  res.status(204).end()
})
