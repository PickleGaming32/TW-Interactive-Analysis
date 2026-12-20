# Architecture

## 1. Overview

```mermaid
flowchart LR
    subgraph Browser
        UI[React SPA<br/>main thread]
        W[Web Worker<br/>indicator computation]
        UI <-- postMessage --> W
    end
    subgraph Server[Node.js process]
        API[Express API<br/>routes → middleware → services]
        ORM[Sequelize]
    end
    DB[(SQLite)]
    REG[Station registry<br/>simulator]

    UI -- "fetch /api (session cookie)" --> API
    API --> ORM --> DB
    API -- "HTTP, 3 s timeout" --> REG
```

- **Development:** Vite serves the SPA on port 5173 and proxies `/api` to Express on port 3000, so the browser sees a
  single origin.
- **Production *(M3)*:** Express serves the built SPA from `client/dist`; still a single origin.
- **Station registry simulator *(M3)*:** a small separate Express app on port 4000 (`simulator/`), started by its
  own npm script. It can be told to fail (see §5). Until then the seed provides the stations.

## 2. Code layout

```
server/
  src/
    app.js            Express app: middleware, routes, error handler (no listen → testable)
    index.js          starts the server
    db.js             Sequelize connection
    models/           Sequelize models and associations
    routes/           HTTP layer: parse + validate input, call services, shape responses
    services/         business rules: dataset state machine, queries, authorization checks
    middleware/       authentication, role checks, error mapping
  scripts/            seed (users, stations, 100k readings) and DBP benchmarks
  test/               node:test + supertest
client/src/
  compute/            pure indicator functions shared by main thread and worker (M3)
simulator/            station registry simulator (M3)
docs/
```

Rules live in `services/`, not in routes or the UI, so each one is enforced in exactly one place and can be
unit-tested without HTTP.

## 3. Data model

```mermaid
erDiagram
    User ||--o{ Dataset : creates
    User ||--o{ SavedAnalysis : owns
    Dataset ||--o{ Reading : contains
    Station ||--o{ Reading : records
    Dataset ||--o{ SavedAnalysis : "analysed by"
```

| Table | Columns and constraints |
|---|---|
| `Users` | `id` PK · `username` TEXT NOT NULL UNIQUE (3–32 chars) · `passwordHash` TEXT NOT NULL · `role` TEXT NOT NULL CHECK IN (`analyst`,`admin`) DEFAULT `analyst` · timestamps |
| `Stations` | `id` PK · `code` TEXT NOT NULL UNIQUE · `name` TEXT NOT NULL · `region` TEXT NOT NULL · `latitude` REAL CHECK −90..90 · `longitude` REAL CHECK −180..180 · `elevationM` REAL · timestamps |
| `Datasets` | `id` PK · `name` TEXT NOT NULL UNIQUE · `description` TEXT · `status` TEXT NOT NULL CHECK IN (`draft`,`validating`,`published`,`archived`) DEFAULT `draft` · `createdById` FK→Users NOT NULL · `validationError` TEXT · `publishedAt` DATETIME · timestamps |
| `Readings` | `id` PK · `datasetId` FK→Datasets NOT NULL ON DELETE CASCADE · `stationId` FK→Stations NOT NULL · `recordedAt` DATETIME NOT NULL · `temperatureC` REAL NOT NULL CHECK −60..60 · `humidityPct` REAL NOT NULL CHECK 0..100 · `windSpeedMs` REAL NOT NULL CHECK ≥ 0 · `precipitationMm` REAL NOT NULL CHECK ≥ 0 · UNIQUE(`datasetId`,`stationId`,`recordedAt`) |
| `Sessions` | `tokenHash` TEXT PK (SHA-256 of the cookie token) · `userId` FK→Users NOT NULL ON DELETE CASCADE · `expiresAt` DATETIME NOT NULL · `createdAt` |
| `SavedAnalyses` | `id` PK · `ownerId` FK→Users NOT NULL ON DELETE CASCADE · `datasetId` FK→Datasets NOT NULL · `name` TEXT NOT NULL · `definition` JSON NOT NULL · UNIQUE(`ownerId`,`name`) · timestamps |

SQLite enforces foreign keys only with `PRAGMA foreign_keys = ON`, which the connection sets.

Two triggers on `Readings` (`readings_draft_only_insert`, `readings_draft_only_update`) reject inserting or changing a
reading whose dataset is not `draft` (I4, v0.9): [ADR 0003](adr/0003-workflow-enforcement.md).

Secondary indexes on `Readings` were added from measured query plans (DBP, v0.7): one `(datasetId, field)` index per
sortable field. Rationale and numbers: [ADR 0001](adr/0001-dbp-indexes.md). Aggregates (v0.8) read one covering index
`readings_dataset_aggregate` on `(datasetId, stationId, recordedAt, temperatureC, humidityPct, windSpeedMs,
precipitationMm)`: [ADR 0002](adr/0002-dbp-aggregation-index.md). The seed runs `ANALYZE` after loading, and
the server runs `PRAGMA optimize=0x10002` at startup, so the query planner has statistics.

## 4. REST API

Endpoints marked *(M3)* are designed but not implemented yet; everything else is implemented and tested (M2).

All routes are under `/api` and accept and return JSON, except CSV exports.
Roles: **A** = any logged-in user, **adm** = admin only.

### Auth
| Method | Path | Role | Purpose |
|---|---|---|---|
| POST | `/auth/register` | public | create an **analyst** account (admins exist only via seed) |
| POST | `/auth/login` | public | start a session |
| POST | `/auth/logout` | A | end the session |
| GET | `/auth/me` | A | current user (`id`, `username`, `role`) |

### Users
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/users` | adm | list accounts (`id`, `username`, `role`, `createdAt`), never hashes |

### Datasets
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/datasets` | A | catalogue; analysts get `published` only, admins may pass `?status=` |
| GET | `/datasets/:id` | A | one dataset; analysts get `404` for `draft` and `validating`, and can still open `archived` ones by id |
| POST | `/datasets` | adm | create a `draft` dataset: `{ name, description? }` → `201` |
| POST | `/datasets/:id/readings` | adm | bulk-add `{ readings: [...] }` (draft only, 1–4,000 per request, all or nothing) → `201 { added }` |
| POST | `/datasets/:id/submit` | adm | `draft → validating` → `202`; validation then runs in the background (`GET` the dataset for the outcome) |
| POST | `/datasets/:id/archive` | adm | `published → archived` → `200` |

A reading in an upload is `{ stationId, recordedAt, temperatureC, humidityPct, windSpeedMs, precipitationMm }`, all
required. Problems are reported per field as `readings[i].field` (at most 20). 4,000 rows keep an upload one
`INSERT` statement under SQLite's 32,766 bound-value limit; JSON bodies may be up to 1 MB.

### Readings, aggregates, export
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/datasets/:id/readings` | A | filtered, sorted, cursor-paginated readings |
| GET | `/datasets/:id/aggregates` | A | grouped metrics |
| GET | `/datasets/:id/readings.csv` *(M3)* | A | streamed CSV of filtered readings |

Query parameters for readings: `stationId`, `region`, `from`, `to` (ISO 8601), `minTemp`, `maxTemp`,
`sort` (field name, prefix `-` for descending, default `recordedAt`), `limit` (1–500, default 50), `cursor`.
`to` is exclusive. Unknown or repeated parameters are rejected with `400`. A cursor is only valid with the `sort` it
was created for, and the client must keep the filters unchanged while paging.
Response:

```json
{ "items": [ { "id": 1, "recordedAt": "...", "station": { "code": "...", "region": "..." }, "temperatureC": 3.1 } ],
  "nextCursor": "eyJ2IjoiMjAyNi0wMS0wMVQwMTowMDowMFoiLCJpZCI6Mn0" }
```

`nextCursor` is opaque to the client (base64 of the last row's sort value and `id`) and is `null` on the last page.

Aggregates: the same filters, plus `groupBy` (required: `station` | `region` | `day` | `month`) and `metrics`
(comma-separated, default `count,avgTemperature`, from `count`, `avgTemperature`, `minTemperature`, `maxTemperature`,
`avgHumidity`, `maxWindSpeed`, `totalPrecipitation`; named so they cannot be confused with the `minTemp`/`maxTemp`
filters). `sort`, `limit` and `cursor` are rejected: groups come ordered by key, and there are at most a few
hundred, so there is no paging. Computed in one SQL `GROUP BY`; averages and sums are rounded to 2 decimals.
Day and month keys are UTC dates (`2026-01-31`, `2026-01`). Response:

```json
{ "groupBy": "station", "metrics": ["count", "avgTemperature"],
  "items": [ { "key": 1, "station": { "id": 1, "code": "RO-001", "name": "Iași", "region": "Nord-Est" },
               "count": 2000, "avgTemperature": 2.13 } ] }
```

### Stations
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/stations` *(M3)* | A | list stations (filter `?region=`) |
| POST | `/stations/import` *(M3)* | adm | fetch from registry and upsert by `code` |

### Saved analyses
| Method | Path | Role | Purpose |
|---|---|---|---|
| GET | `/analyses` | A | the caller's own analyses |
| POST | `/analyses` | A | create |
| GET | `/analyses/:id` | A | owner only (others → 404, admins included) |
| PATCH | `/analyses/:id` | A | owner only; rename or change definition (`datasetId` is fixed) |
| DELETE | `/analyses/:id` | A | owner only |

An analysis definition is `{ "query": { ... }, "chartType": "table" | "line" | "bar" | "histogram", "aggregate"?: { ... } }`.
`query` holds the parameters of `GET /datasets/:id/readings` (stored as strings, without `cursor` and `limit`) and is
validated by the same parser, so a saved analysis always runs. The optional `aggregate` = `{ "groupBy": ..., "metrics": ... }`
makes it a grouped analysis: it runs on `GET /datasets/:id/aggregates` with the filters from `query` (`sort` applies
to readings only). `metrics` may be a list or a comma-separated string, defaults to `count,avgTemperature`, and is
stored as a deduplicated comma-separated string.
Analyses on an archived dataset can be opened, run and deleted, but not created or edited (`409 DATASET_ARCHIVED`).

### Errors

`{ "error": { "code": "...", "message": "...", "details": [ { "field": "...", "issue": "..." } ] } }`

| Status | Code | When |
|---|---|---|
| 400 | `VALIDATION_ERROR` | malformed or out-of-range input; `details` lists the fields |
| 401 | `UNAUTHENTICATED` | no or expired session; wrong credentials |
| 403 | `FORBIDDEN` | logged in, but the role is not allowed |
| 404 | `NOT_FOUND` | missing, or exists but the caller may not know it does |
| 409 | `CONFLICT` / `INVALID_TRANSITION` / `DATASET_NOT_DRAFT` / `DATASET_ARCHIVED` | unique violation; workflow transition not allowed (including submitting an empty draft); adding readings outside `draft`; editing an analysis on an archived dataset |
| 413 | `PAYLOAD_TOO_LARGE` | JSON body over 1 MB |
| 502 | `UPSTREAM_UNAVAILABLE` *(M3)* | station registry failed or timed out |
| 500 | `INTERNAL` | anything else; details only in server logs |

## 5. Station registry contract *(M3)*

The simulator plays a national station registry. Contract:

- `GET /v1/stations?page=N` → `200 { "stations": [ { "code", "name", "region", "latitude", "longitude", "elevationM" } ], "nextPage": N+1 | null }`
- Fault injection for tests and demos, via the header `X-Sim-Fault`: `timeout` (never responds),
  `error` (`500`), `rate-limit` (`429`), `malformed` (invalid JSON).

Our side: a 3-second timeout per request, no automatic retries, all pages fetched before anything is written,
then one transaction upserting by `code`. A failure at any point leaves the `Stations` table unchanged.

## 6. Security

| Topic | Policy |
|---|---|
| Passwords | scrypt from `node:crypto` (N=2¹⁴, r=8, p=5: an OWASP-recommended set, ~100 ms and 16 MiB per hash), random 16-byte salt, stored as `scrypt$N$r$p$salt$hash`; compared with `timingSafeEqual`. Chosen over bcrypt: standard library, no native build. Login for an unknown user still runs one scrypt, so timing does not reveal which usernames exist. Plaintext is never stored or logged; length 8–128 |
| Sessions | own `Sessions` table instead of `express-session`: a 256-bit random token in cookie `sid`; the database stores only its SHA-256, so a database leak exposes no usable session. Cookie `httpOnly`, `sameSite=lax`, `secure` in production; expires after 7 days; a new token on every login; deleted on logout (so logout really ends the session) |
| CORS | not enabled: the SPA and API share one origin (Vite proxy in dev, Express static in production) |
| CSRF | `sameSite=lax` cookies plus JSON-only bodies on state-changing routes; no form posts |
| Authorization | role middleware on admin routes; ownership is part of the query (`WHERE ownerId = :me`), so other users' objects are simply not found |
| Input | every route validates its parameters and body before touching the database; Sequelize parameterizes all queries |
| Secrets | none needed so far: session tokens are random, not signed. `.env` is gitignored; `.env.example` lists every variable without real values |
| Errors and logs | `500` responses carry no stack trace; logs never include passwords, hashes or session ids |
