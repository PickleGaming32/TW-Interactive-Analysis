// Usage: npm run seed [-- --readings=N]   (WARNING: drops and recreates all tables)
import { parseArgs } from 'node:util'
import { seed } from '../src/seed.js'
import { sequelize } from '../src/db.js'

const { values } = parseArgs({ options: { readings: { type: 'string', default: '100000' } } })
const readings = Number(values.readings)

const started = performance.now()
const summary = await seed({ readings })
console.log(summary)
console.log(`Seeded in ${((performance.now() - started) / 1000).toFixed(1)} s`)
await sequelize.close()
