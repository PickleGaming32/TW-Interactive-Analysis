# AI usage

## Tools

| Tool | Used for |
|---|---|
| Claude Code (Claude Opus) | scaffolding, drafting code and documents, running tests and checks; every change was reviewed by the version's owner before committing |

Each version in the Git history has one owner who reviewed, ran and committed it.

## Engineering cases

One significant case per student: requirement, what the agent did, how it was inspected, the defect or
limitation found (or how it was verified), the correction, and the outcome.

### PickleGaming32

**v0.7, DBP: making readings queries fast without changing their results.**

- **Requirement.** Every readings page (filter, sort, keyset cursor) over 100,000+ rows had to be fast, with
  reproducible before/after evidence and no change in results (DBP; invariant I2).
- **What the agent did.** It wrote `scripts/bench-dbp.js`, which drops and recreates the indexes on the same data
  and times each query through `findReadings`. It proposed five `(datasetId, field)` indexes and a comparison of
  the planner with and without `ANALYZE` statistics.
- **Inspection.** I read the generated reports instead of only the summary line. Two results did not fit what
  the query plans said:
  1. *Without vs with statistics* showed identical timings, although the plans should have differed.
  2. Sorting by precipitation was slow deep inside the data, although every page used its index.
- **Defects found.**
  1. The benchmark was wrong, not the database. SQLite loads statistics when a connection opens, so deleting
     `sqlite_stat1` on the open connection changed nothing. The "no difference" result was false.
  2. Our own cursor from v0.5, `field > v OR (field = v AND id > lastId)`, makes SQLite seek on `field` only.
     91% of readings have zero precipitation, so a page inside that run filtered every tied row before the
     cursor. The agent's first fix, `field >= v AND (…)`, was measured as no better and dropped.
- **Correction.**
  1. The benchmark now reloads statistics with `ANALYZE sqlite_schema`. The real result: 114 ms without
     statistics vs 1.4 ms with (1,986 vs 1.4 ms at 1M), so `ANALYZE` after the seed and `PRAGMA optimize` at
     startup became part of the design.
  2. The cursor became a row-value comparison `(field, id) > (v, lastId)`, which seeks to the exact position:
     5.0 → 0.25 ms at 100k, 56 → 0.18 ms at 1M.
- **Outcome.** Pages take about 1.4 ms at both 100k and 1M (from about 205 ms and 2.2 s), and the benchmark checks
  identical results before and after. `test/dbp.test.js` asserts the plans and fails when the indexes are
  removed. Recorded in [ADR 0001](adr/0001-dbp-indexes.md). Lesson: a benchmark result that contradicts the query
  plan is a bug in the benchmark until shown otherwise.

### andulazar

**v0.8, aggregation and the first coverage report.**

- **Requirement.** `GET /datasets/:id/aggregates` had to group 100,000+ readings in SQL with evidence of its cost
  (DBP), and the project needed an initial coverage report against ≥ 70% statements / ≥ 60% branches.
- **What the agent did.** It wrote the aggregates service, tests against values computed in plain JavaScript, a
  benchmark, and the `c8` setup. Early on it also made the `Stations` join conditional, with a code comment saying
  the saving was "measured in" a results file. That file did not exist yet.
- **Inspection.**
  1. I checked the claim in the comment against the benchmark: with and without the join, the month query took
     54 vs 58 ms at 100k (615 vs 636 ms at 1M). That is run-to-run noise.
  2. The query plans showed the real cost. Grouping by station read every row through an index that lacks the
     measured columns, with one random table lookup per row: 210 ms, slower than a plain table scan.
  3. The first coverage run showed 100% statements but 98.95% branches, so I looked at each uncovered branch.
- **Defects found.**
  1. An optimization justified by a measurement that had not been made, and which gave nothing once made.
  2. Two real untested paths: the 413 "body too large" mapping had never run, and neither had a login with no
     body. c8 counts an `if` line as covered when only its condition runs, so statement coverage hid both.
  3. Installing `c8` added 4 moderate audit warnings (`glob`, `minimatch`), and `npm audit fix --force` would
     have downgraded `c8`.
- **Correction.**
  1. The conditional join was removed (one query shape), and the measurement is now part of the benchmark report.
  2. A covering index on `(datasetId, stationId, recordedAt, temperatureC, humidityPct, windSpeedMs,
     precipitationMm)` was added: by station 210 → 21 ms, by region 77 → 49 ms, results identical.
  3. Tests for both paths were added (99.48% branches), and the two remaining gaps are explained in
     [testing.md](testing.md).
  4. `overrides` pin patched `glob` and `minimatch`. Audit is clean, and coverage was re-run on them.
- **Outcome.** The aggregation objective (p95 ≤ 800 ms) holds at 100k with a worst case of 90 ms. At 1M, grouping
  by day takes about 1 s, recorded as a limitation with an upgrade path in
  [ADR 0002](adr/0002-dbp-aggregation-index.md). Swapping `MIN` for `MAX` in one metric makes 5 tests fail. Lesson:
  a performance claim in a comment needs its number, and branch coverage, not statement coverage, is the useful
  signal.
