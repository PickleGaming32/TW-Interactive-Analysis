import { app } from './app.js'
import { sequelize } from './db.js'
import { recoverInterruptedValidations } from './services/workflow.js'

const port = Number(process.env.PORT ?? 3000)

await sequelize.authenticate()
// SQLite's recommendation for long-lived connections: refresh planner statistics where they are stale.
await sequelize.query('PRAGMA optimize=0x10002')
const recovered = await recoverInterruptedValidations()
if (recovered) console.log(`${recovered} interrupted validation(s) moved back to draft`)
app.listen(port, () => console.log(`API listening on http://localhost:${port}`))
