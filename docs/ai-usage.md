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

*To be written by andulazar.*
