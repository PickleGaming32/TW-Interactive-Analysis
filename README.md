# TW Interactive Analysis

Interactive data analysis platform: users explore large datasets, compute indicators and build visualizations.
Web Technologies course project, 2026–2027. Architectural packages: **WRK** (Web Worker computation) and **DBP** (query optimization over large data).

## Team

| Member | Responsibility |
|---|---|
| PickleGaming32 | Track A: skeleton, data model and seed, readings API and pagination, DBP package |
| andulazar | Track B: requirements and design docs, authentication, saved analyses, aggregation and coverage |

## Documentation

| Document | Contents |
|---|---|
| [docs/requirements.md](docs/requirements.md) | roles, use cases and acceptance criteria, workflow, invariants |
| [docs/architecture.md](docs/architecture.md) | components, data model, REST API, security policy |
| [docs/capacity.md](docs/capacity.md) | data volume, workload profile, service objectives |
| [docs/testing.md](docs/testing.md) | test plan and coverage policy |
| [docs/packages/](docs/packages/) | DBP and WRK: alternatives, experiments, evidence |
| [docs/adr/](docs/adr/) | architecture decision records |
| [docs/ai-usage.md](docs/ai-usage.md) | AI tools used and one engineering case per student |
| [docs/spec/](docs/spec/) | the course specification |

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
npm run seed            # creates server/app.sqlite with 100,000 readings (~2 s)
```

Demo accounts created by the seed (**for local demos only**):

| Username | Password | Role |
|---|---|---|
| `admin` | `admin-demo-2026` | admin |
| `analyst01` … `analyst20` | `analyst-demo-2026` | analyst |

`npm run seed` **drops and recreates all tables**. Use `npm run seed -- --readings=1000000` for a larger dataset.
The output is deterministic: every run produces the same rows.

## Run (development)

Use two terminals:

```bash
npm run dev:server      # API on http://localhost:3000, restarts on file changes
npm run dev:client      # UI on http://localhost:5173, proxies /api to the API
```

## Test

```bash
npm test                # server tests (node:test + supertest, in-memory SQLite)
npm run coverage        # same tests under c8; fails below 70% statements / 60% branches; HTML in server/coverage/
```

## DBP benchmark

```bash
npm run seed            # or: npm run seed -- --readings=1000000
npm run bench:dbp       # plans and timings without/with the sort indexes
npm run bench:dbp -- --out=../docs/packages/dbp-results/100k.md
npm run bench:aggregates   # GROUP BY timings without/with the covering index
npm run bench:aggregates -- --out=../docs/packages/dbp-results/aggregates-100k.md
```

Results and the decision records: [docs/packages/dbp.md](docs/packages/dbp.md), [ADR 0001](docs/adr/0001-dbp-indexes.md)
(readings), [ADR 0002](docs/adr/0002-dbp-aggregation-index.md) (aggregates).

## Production build

```bash
npm run build           # builds client/ into client/dist
npm start               # starts the API
```

## API conventions

- All routes live under `/api`.
- Errors always have the shape `{ "error": { "code": "...", "message": "..." } }`.
