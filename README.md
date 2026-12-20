# TW Interactive Analysis

Interactive data analysis platform: users explore large datasets, compute indicators and build visualizations.
Web Technologies course project, 2026–2027. Architectural packages: **WRK** (Web Worker computation) and **DBP** (query optimization over large data).

## Stack

- **server/**: Node.js LTS, Express 5, Sequelize 6, SQLite
- **client/**: React + Vite

Both live in one npm workspace, so a single `npm install` at the root installs everything.

## Requirements

- Node.js 22 or newer (developed on Node 24 LTS)

## Setup

```bash
npm install
cp .env.example .env    # optional: defaults work without it
```

## Run (development)

Use two terminals:

```bash
npm run dev:server      # API on http://localhost:3000, restarts on file changes
npm run dev:client      # UI on http://localhost:5173, proxies /api to the API
```

## Test

```bash
npm test                # server tests (node:test + supertest, in-memory SQLite)
```

## Production build

```bash
npm run build           # builds client/ into client/dist
npm start               # starts the API
```

## API conventions

- All routes live under `/api`.
- Errors always have the shape `{ "error": { "code": "...", "message": "..." } }`.
