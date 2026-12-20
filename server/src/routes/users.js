import { Router } from 'express'
import { User } from '../models/index.js'
import { requireRole } from '../middleware/auth.js'

export const usersRouter = Router()

// Admin-only: the list of accounts. Never includes password hashes.
usersRouter.get('/', requireRole('admin'), async (req, res) => {
  const users = await User.findAll({ attributes: ['id', 'username', 'role', 'createdAt'], order: [['id', 'ASC']] })
  res.json({ items: users })
})
