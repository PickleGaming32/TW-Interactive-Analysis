# 0002: Aggregation in SQL with a covering index

- Status: accepted
- Date: 2026-12-20
- Package: DBP

## Problem

`GET /datasets/:id/aggregates` (UC3) groups a dataset's readings by station, region, day or month and returns
count, average/min/max temperature, average humidity, maximum wind speed and total precipitation per group.
DBP forbids loading the data into memory to do this, and the capacity objective is p95 ≤ 800 ms
([capacity.md](../capacity.md)).

With only the v0.7 indexes, `EXPLAIN QUERY PLAN` showed SQLite reading every row of the dataset through an index
that does not contain the measured columns (`readings_dataset_precipitationMm` or the unique constraint's index),
so each index entry costs a lookup in the table by rowid, in index order rather than table order: random access.
Grouping by station took 210 ms at 100k and 2.3 s at 1M, slower than a plain table scan (about 43 ms at 100k in
exploration).

## Alternatives

| Area | Option | Verdict |
|---|---|---|
| Where to aggregate | load rows into Node and aggregate in JS | Rejected in M1 ([dbp.md](../packages/dbp.md) 2.3): memory grows with the data |
| | **SQL `GROUP BY`, one query per request** | **Chosen.** The database reads each matching row once and returns one row per group |
| | precomputed daily summary table | Deferred: needs keeping in sync with readings; not needed at the seeded volume (see Limitations) |
| Index | v0.7 indexes only | Baseline: random table lookups per row (above) |
| | **covering `(datasetId, stationId, recordedAt, temperatureC, humidityPct, windSpeedMs, precipitationMm)`** | **Chosen.** Every aggregate reads only this dataset's index entries, sequentially, never the table. Ordered by station first, so grouping by station needs no sort; station and time filters seek inside it |
| | widen the `UNIQUE (datasetId, stationId, recordedAt)` index instead | Impossible: a unique index on more columns no longer enforces uniqueness of those three |
| | expression index on `strftime('%Y-%m-%d', recordedAt)` | Not pursued: day and month are already 1.3–1.4× faster with the covering index, and the summary table is the stronger fix if they ever need more |
| Station join | join `Stations` only when a station column is needed | Measured and rejected: 54 vs 58 ms at 100k, 615 vs 636 ms at 1M by month, within run-to-run variation. One query shape is simpler |

## Decision

1. Aggregates are computed by one `GROUP BY` query (`services/aggregates.js`). Group keys and metrics come from
   fixed maps, never from the request text, so no client input reaches the SQL except escaped filter values.
   Averages and sums are rounded to 2 decimals in SQL.
2. One covering index `readings_dataset_aggregate`, defined in the model (`AGGREGATE_INDEX`).

## Experiment / test

Reproduce: `npm run seed [-- --readings=1000000]`, then `npm run bench:aggregates`. The script drops and recreates
the covering index on the same data and measures through `aggregateReadings`, the API's own code path. Full
tables with plans: [100k](../packages/dbp-results/aggregates-100k.md), [1M](../packages/dbp-results/aggregates-1m.md).
Medians, without → with the covering index:

| Query | 100k | 1M |
|---|---:|---:|
| By region, all metrics (8 groups) | 77 → 49 ms | 873 → 521 ms |
| By station, all metrics (50 groups) | 210 → 21 ms | 2,284 → 193 ms |
| By day, all metrics (84 / 834 groups) | 111 → 86 ms | 1,214 → 987 ms |
| By month, default metrics (3 / 28 groups) | 78 → 58 ms | 889 → 636 ms |
| By day, one station, one week | 1.1 → 0.8 ms | 0.8 → 0.8 ms |
| By station, one region | 35 → 8.7 ms | 365 → 80 ms |

Correctness: the benchmark checks identical results with and without the index. `test/aggregates.test.js`
compares every grouping and metric, with and without filters, against values computed in plain JavaScript; it
fails when a metric is wrong (checked by computing `minTemperature` with `MAX`). `test/dbp.test.js` asserts that
every grouping reads only the covering index and that grouping by station needs no temporary B-tree.

## Limitations

- **Cost:** used database size 20.5 → 27.1 MB at 100k (205 → 271 MB at 1M); inserting 10,000 readings 54 → 66 ms
  at 100k (59 → 64 ms at 1M); building the index takes 0.09 s at 100k and 1.1 s at 1M.
- **Whole-dataset aggregates are linear in the data.** The objective holds at the seeded 100k (worst p95 90 ms,
  single user), but at 1M grouping by day has a p95 of about 1 s and misses it. Upgrade path: the daily summary
  table from M1, filled when a dataset is published (published readings never change).
- Region, day and month still sort their groups in a temporary B-tree: the key is computed (`strftime`) or comes
  from the joined table. With at most a few hundred groups this is cheap; the cost is reading the rows.
