import { Sequelize } from 'sequelize'

// Relative storage paths resolve from the working directory (server/ when run via npm scripts).
export const sequelize = new Sequelize({
  dialect: 'sqlite',
  storage: process.env.DB_STORAGE ?? 'app.sqlite',
  logging: false,
})
