# 0003: Enforcing the dataset workflow: conditional updates, triggers, dataset-level validation

- Status: accepted
- Date: 2026-12-20
- Package: core rules (invariant I4)

## Problem

Invariant I4 ([requirements.md](../requirements.md) §5): a dataset's status changes only along the four
transitions of §3, and readings change only while their dataset is `draft`. Both must hold when requests run
concurrently, such as two submits, or an upload racing with a submit. The planned enforcement, a status check
"inside the update transaction", meets a Sequelize detail: on a file database Sequelize gives each transaction its
own SQLite connection, and writers on different connections can fail with `SQLITE_BUSY` instead of waiting.

Separately, the validation rules written in M1 (stations exist, unique `(station, time)`, physical ranges) are
already enforced by the database on every insert since v0.3 (I5), so a validation based on them could never fail.

## Alternatives

| Area | Option | Verdict |
|---|---|---|
| Status transitions | read the status, check it, then update (in a transaction) | Rejected: a read-check-write sequence needs a lock between the read and the write, and a transaction per request brings the `SQLITE_BUSY` risk above |
| | **one conditional `UPDATE … WHERE id = ? AND status = <from>`** | **Chosen.** Atomic in SQLite: of two concurrent submits, one changes the row and the other changes 0 rows → `409`. Submit's "at least one reading" precondition is an `EXISTS` in the same statement |
| Readings only in `draft` | check the status in the service before inserting | Kept for a clear `409`, but not sufficient alone: a submit can land between the check and the insert |
| | transaction around check + insert | Rejected: same `SQLITE_BUSY` risk |
| | **`BEFORE INSERT` / `BEFORE UPDATE` triggers on `Readings`** | **Chosen.** The check runs inside the insert statement itself, so no request can slip between them, and it also covers writes that bypass the service. An upload is one statement (at most 4,000 rows), so it is all or nothing without a transaction |
| Validation | the M1 per-reading rules | Rejected: always pass, because the constraints already reject bad rows |
| | **dataset-level rules: no reading in the future; no jump over 20 °C/h at a station** | **Chosen.** Rules no row constraint can express (one depends on time, the other on neighbouring rows), computed in SQL (`COUNT`, `LAG` window) |

## Decision

1. `services/workflow.js` holds the transition table; each transition is one conditional update.
2. Triggers `readings_draft_only_insert` and `readings_draft_only_update` (created after `Reading` syncs) abort with
   `DATASET_NOT_DRAFT`, which the error mapper turns into `409`.
3. Submit answers `202` and validation runs afterwards in the same process. A validation crash and a server restart
   both return the dataset to `draft` with the reason in `validationError`.
4. The seed fills each dataset as a draft, then sets its final status directly: seeded fixtures, not workflow runs.

## Experiment / test

`server/test/workflow.test.js` (37 tests): the transition table against all 16 status pairs; concurrent submits
(exactly one `202`); every disallowed transition leaves the status unchanged; direct inserts, updates and moves of
non-draft readings are refused by the database. Removing the triggers or the `status = <from>` condition makes
these tests fail. Over HTTP against the 100k file database: two concurrent submits returned `202` and `409` with no
`SQLITE_BUSY`, and a 4,000-reading upload (518 kB) took 89 ms.

## Limitations

- The triggers add a primary-key lookup per inserted reading. Seeding 100k readings stayed at about 2.7 s.
- Validation is in-process: a restart loses a running validation, so recovery marks it `interrupted` and the admin
  submits again. A job queue would be the upgrade if validation became long.
- The 20 °C/h threshold is a judgment for this synthetic data, not a meteorological standard.
