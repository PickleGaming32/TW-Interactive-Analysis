# DBP: Data-intensive query optimization

**Requirement:** filtering, sorting and aggregation over a substantial data volume without loading everything
into memory. **Verification:** reproducible seed (100,000 main rows), query plans, before/after timings,
correct pagination.

Status: **M1 alternatives** (this document). Implementation and evidence: v0.5 and v0.7. The decision record
follows in `docs/adr/` once measured.

## 1. Queries that matter

| Query | Source | Shape |
|---|---|---|
| Q1 | readings page, default | `WHERE datasetId = ? ORDER BY recordedAt, id LIMIT ?` |
| Q2 | readings page, filtered | Q1 + `stationId = ?` and/or time range and/or temperature range |
| Q3 | readings page, sorted by a value | `ORDER BY temperatureC DESC, id DESC` with a cursor |
| Q4 | aggregate by station/region | `GROUP BY stationId` (+ join to Stations for region) |
| Q5 | aggregate by day/month | `GROUP BY strftime('%Y-%m-%d', recordedAt)` |
| Q6 | CSV export | Q2 without `LIMIT`, streamed |

## 2. Decision areas and alternatives

### 2.1 Pagination
| Option | For | Against |
|---|---|---|
| `OFFSET`/`LIMIT` | trivial; jump to page N | cost grows with the offset (rows are read and discarded); sorting on a non-unique column without a tiebreaker can repeat or skip rows |
| **Keyset (cursor) on `(sortField, id)`** | constant cost per page with a matching index; `id` as tiebreaker makes the order total, which guarantees I2 | no "jump to page N"; the cursor must encode the sort value |

**Candidate:** keyset. Experiment: time page 1 vs page 1,500 with both strategies; property test for I2.

### 2.2 Indexes
| Option | For | Against |
|---|---|---|
| none beyond primary keys | fastest inserts | full scans on 100k+ rows for every query |
| single-column indexes (`recordedAt`, `stationId`, ...) | simple | SQLite usually uses one index per table access, so filters plus sort still scan or sort in memory |
| **composite indexes matching the queries**, e.g. `(datasetId, recordedAt, id)`, `(datasetId, stationId, recordedAt, id)` | the filter and the order are served by the index: no scan, no temporary sort B-tree | slower inserts, more disk; one index per access pattern |
| covering index for aggregates, e.g. `(datasetId, stationId, temperatureC)` | `GROUP BY` without touching table rows | very specific; only worth it if measured |

**Candidate:** start without secondary indexes, record `EXPLAIN QUERY PLAN` (`SCAN` and `USE TEMP B-TREE FOR ORDER BY`
expected), add composite indexes one by one and keep only those with a measured gain.

### 2.3 Aggregation location
| Option | For | Against |
|---|---|---|
| load rows into Node and aggregate in JS | flexible | violates "no full load into memory"; slow; memory grows with data |
| **SQL `GROUP BY`** | the database reads each row once and returns only groups | date bucketing via `strftime` cannot use a plain `recordedAt` index |
| precomputed daily summary table | very fast reads | must be kept in sync; only valid because published data is read-only |

**Candidate:** SQL `GROUP BY`; consider the summary table only if Q5 misses the 800 ms objective.

### 2.4 Related data (N+1)
Each readings page shows the station code and region. Fetching the station per row would issue 1 + N queries.
**Candidate:** Sequelize `include` (a single `JOIN`); verify the query count with SQL logging in a test.

## 3. Measurement method

- A script runs each query against the seeded database **20 times after 3 warm-up runs** and reports the
  median and p95, printing `EXPLAIN QUERY PLAN` for each.
- Before and after are measured on the same machine, data and Node version, which are written in the results.
- Correctness: optimized and baseline queries must return identical rows (compared in a test).
- Repeat at 1,000,000 readings to show how each strategy scales.
