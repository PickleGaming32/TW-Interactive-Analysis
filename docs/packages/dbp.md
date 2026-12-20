# DBP: Data-intensive query optimization

**Requirement:** filtering, sorting and aggregation over a substantial data volume without loading everything
into memory. **Verification:** reproducible seed (100,000 main rows), query plans, before/after timings,
correct pagination.

Status: **implemented and measured** (v0.5 pagination, v0.7 indexes, v0.8 aggregation). Decision records:
[ADR 0001](../adr/0001-dbp-indexes.md) (readings), [ADR 0002](../adr/0002-dbp-aggregation-index.md) (aggregates).
Sections 1–3 are the M1 analysis; sections 4 and 5 are the evidence.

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

## 4. Evidence: readings (v0.7)

| Required verification | Where |
|---|---|
| Reproducible seed, 100,000 main rows | `npm run seed` (deterministic, ~2 s); `-- --readings=1000000` for the 1M run |
| Query plan | `EXPLAIN QUERY PLAN` of the SQL that `findReadings` actually issues, before and after, in [100k](dbp-results/100k.md) and [1M](dbp-results/1m.md); plan regression tests in `server/test/dbp.test.js` |
| Before/after timings | same files: median and p95 of 20 runs, same data, same machine, environment recorded |
| Correct pagination | `server/test/pagination.test.js` (I2, 29 cases); the benchmark also checks identical results before/after |

Measured in v0.7, before the v0.8 covering index existed. `npm run bench:dbp` now runs with that index present in
both phases, so a rerun can differ slightly from these files.

Main results (medians, page of 50):

| | 100k | 1M |
|---|---:|---:|
| Sort by a value field, before → after | ~205 → 1.4 ms | ~2,150 → 1.4 ms |
| Deep page: `OFFSET` vs keyset cursor | 12.5 vs 1.4 ms | 114 vs 1.4 ms |
| Inside a run of ties: `OR` cursor vs row-value cursor | 5.0 vs 0.25 ms | 56 vs 0.18 ms |
| Broad filter: no statistics vs `ANALYZE` | 114 vs 1.4 ms | 1,986 vs 1.4 ms |
| Used database size, without → with indexes | 10.7 → 20.5 MB | 107 → 205 MB |

What the measurements changed compared with the M1 candidates (section 2):

- **Composite indexes** were chosen as planned, but without `id`: it is the rowid, already at the end of every index entry.
- **The cursor condition was rewritten** as a row value `(field, id) > (v, id)`. The M1 plan did not anticipate that
  SQLite seeks only on `field` with the `OR` form, which the benchmark exposed in the precipitation sort.
- **`ANALYZE` became part of the design.** Without statistics, a broad filter on one column with a sort on another
  made the planner sort every match (114 ms at 100k, 2 s at 1M).
- **The N+1 check (2.4)** is covered by a test since v0.5 (query count independent of page size).

## 5. Evidence: aggregation (v0.8)

Q4 and Q5 run as one SQL `GROUP BY` per request (2.3, as planned), reading a covering index added after measuring.
Reproduce with `npm run bench:aggregates`; full tables with plans: [100k](dbp-results/aggregates-100k.md),
[1M](dbp-results/aggregates-1m.md). Correctness: `server/test/aggregates.test.js` compares every grouping and metric
with values computed in plain JavaScript, and the benchmark checks identical results with and without the index.

Main results (medians, all metrics unless noted):

| | 100k | 1M |
|---|---:|---:|
| By station, without → with covering index | 210 → 21 ms | 2,284 → 193 ms |
| By region | 77 → 49 ms | 873 → 521 ms |
| By day | 111 → 86 ms | 1,214 → 987 ms |
| By month (count, average temperature) | 78 → 58 ms | 889 → 636 ms |
| By day, one station, one week | 1.1 → 0.8 ms | 0.8 → 0.8 ms |
| Used database size, without → with the index | 20.5 → 27.1 MB | 205 → 271 MB |

What the measurements changed compared with the M1 candidate (2.3):

- **A covering index was needed.** With only the v0.7 indexes, SQLite read every row through an index that lacks the
  measured columns, with one random table lookup per row: grouping by station was slower than a plain table scan.
- **The summary table stays deferred.** The ≤ 800 ms objective holds at the seeded 100k (worst p95 90 ms), but grouping
  a 1M dataset by day takes about 1 s; the summary table is the documented upgrade path (ADR 0002).
