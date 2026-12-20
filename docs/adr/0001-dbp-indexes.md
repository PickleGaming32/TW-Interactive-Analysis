# 0001: Sort indexes, row-value keyset cursor and planner statistics for readings queries

- Status: accepted
- Date: 2026-12-20
- Package: DBP

## Problem

`GET /datasets/:id/readings` filters, sorts and pages 100,000+ readings (UC3). Before this decision the only
index on `Readings` was the `UNIQUE (datasetId, stationId, recordedAt)` constraint from v0.3. `EXPLAIN QUERY PLAN`
showed every query except the one-station filter reading **all rows of the dataset** and sorting them in a
temporary B-tree (`USE TEMP B-TREE FOR ORDER BY`) to return 51 rows: about 205 ms per page at 100k and 2.2 s at
1M for any sort other than time. The cost grows linearly with the data, and every page costs the same, even
the first one.

## Alternatives

| Area | Option | Verdict |
|---|---|---|
| Pagination | `OFFSET`/`LIMIT` | Rejected. Cost grows with depth (12.5 ms at 90% of 100k, 114 ms at 90% of 1M, even with an index), and equal sort values can move between pages (I2) |
| | **Keyset on `(field, id)`** | **Chosen in v0.5.** Constant cost per page, total order |
| Indexes | none beyond the constraint | Baseline: full scan and sort |
| | single-column (`recordedAt`, ...) | Rejected: every query also filters `datasetId`, so the index would not serve both |
| | **composite `(datasetId, field)` for each of the 5 sortable fields** | **Chosen.** Equality on `datasetId` plus the order of `field` in one index range |
| | `(datasetId, field, id)` | Unnecessary: `id` is the `INTEGER PRIMARY KEY`, i.e. SQLite's rowid, which every index entry already ends with |
| | indexes only for the 2 most common sorts | Rejected: the other 3 sorts are API features and would stay at 200 ms+ |
| Cursor condition | `field > v OR (field = v AND id > lastId)` (v0.5) | Replaced. SQLite seeks on `field > v` only and then filters every row tied with `v` before the cursor: 5.0 ms at 100k, 56 ms at 1M inside the 91% of zero-precipitation readings |
| | **row value `(field, id) > (v, lastId)`** | **Chosen.** SQLite seeks to the exact `(field, rowid)` position: 0.2–0.25 ms at any depth |
| | `field >= v AND (field > v OR id > lastId)` | Tested in exploration, no gain over the `OR` form (same seek on `field` only) |
| Statistics | none (SQLite's defaults) | Rejected: with a filter on one column and a sort on another, the planner always prefers the filter's index. A broad filter (`minTemp=0`, half the rows) then sorts every match: 114 ms at 100k, 2.0 s at 1M |
| | **`ANALYZE` after the seed, `PRAGMA optimize=0x10002` at server start** | **Chosen.** The planner sees that the filter is broad and walks the sort index instead: 1.4 ms at both sizes |

## Decision

1. Five indexes `readings_dataset_<field>` on `(datasetId, field)`, defined in the model (`SORT_INDEXES`).
2. The keyset condition is a row-value comparison, written as a Sequelize literal: the column name comes from the
   `SORT_FIELDS` whitelist and both values go through `sequelize.escape`.
3. The seed runs `ANALYZE` after loading; the server runs `PRAGMA optimize=0x10002` at startup.

## Experiment / test

Reproduce: `npm run seed [-- --readings=1000000]`, then `npm run bench:dbp`. The script drops and recreates the
indexes on the same data and measures through `findReadings`, the API's own code path. Full tables with query
plans: [100k](../packages/dbp-results/100k.md), [1M](../packages/dbp-results/1m.md). Medians:

| Query (page of 50) | 100k before → after | 1M before → after |
|---|---:|---:|
| First page, time order | 12.1 → 1.4 ms | 107 → 1.5 ms |
| Sort by temperature, page at 90% | 202 → 1.4 ms | 2,147 → 1.5 ms |
| Sort by precipitation (ties), page at 90% | 203 → 1.3 ms | 2,176 → 1.3 ms |
| Broad temperature filter, time order | 209 → 1.4 ms | 2,171 → 1.3 ms |
| Rare temperature filter, time order | 198 → 12.5 ms | 2,124 → 47 ms |
| Broad filter without vs with `ANALYZE` statistics (indexes present) | 114 vs 1.4 ms | 1,986 vs 1.4 ms |

Correctness: the benchmark checks that every query returns identical rows before and after, and that both cursor
forms return identical rows. `test/pagination.test.js` (I2) passes with the row-value cursor, and `test/dbp.test.js`
asserts the plan of every sort with and without a cursor (index used, `(field,rowid)` seek, no temporary B-tree).
Removing the indexes makes all 21 of those tests fail.

## Limitations

- **Write and space cost:** used database size doubles (10.7 → 20.5 MB at 100k, 107 → 205 MB at 1M) and inserting
  10,000 readings takes about 1.8× as long (30 → 54 ms at 100k, 33 → 55 ms at 1M). Acceptable: readings are written once per dataset and
  read many times.
- **Rare filters on a column other than the sort** (e.g. `minTemp=18`, sorted by time) scan the sort index until
  they have a page: 12.5 ms at 100k, 47 ms at 1M. An index per (filter, sort) pair would fix it, at a large cost
  in writes and space. Revisit if such queries become common.
- Statistics go stale after large changes. `PRAGMA optimize` at startup refreshes them only where SQLite judges
  it worthwhile; bulk loads outside the seed must run `ANALYZE`.
- Unindexed timings vary by up to 2× between runs on the same machine (background load, CPU boost); indexed
  timings are stable to about ±0.2 ms. Ratios, not absolute numbers, are what transfers to other machines.
- Aggregation queries (`GROUP BY`) are not covered here: see [ADR 0002](0002-dbp-aggregation-index.md) (v0.8).
