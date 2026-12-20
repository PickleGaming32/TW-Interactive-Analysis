# Test plan

## 1. Tools

| Purpose | Tool | Introduced |
|---|---|---|
| Unit and integration tests | `node:test` + `supertest`, SQLite `:memory:` | v0.1 |
| Coverage (statements and branches) | `c8` | v0.8 |
| DBP timing benchmarks | plain Node script, median of repeated runs | v0.7 |
| End-to-end *(M3)* | Playwright | M3 |
| Load test *(M3)* | k6 | M3 |

Run everything with `npm test`. Every test creates its own data, so tests do not depend on each other or on the
100k seed. The DBP tests that need volume seed it explicitly.

## 2. What is tested

| Area | Type | Key cases | Version |
|---|---|---|---|
| Health and error format | integration | health ok; unknown route → standard 404 shape | v0.1 ✓ |
| Models and constraints (I5) | integration | out-of-range values rejected by the database (model validation bypassed); duplicate `(dataset, station, time)` rejected; foreign keys enforced | v0.3 ✓ |
| Seed | integration | same seed → identical rows; requested count produced | v0.3 ✓ |
| Authentication | integration | register, login, logout; wrong password → 401 with no user enumeration; hash never in responses; salted hashes; truncated hash never verifies; expired and forged sessions rejected | v0.4 ✓ |
| Authorization (I3) | negative | analyst → 403 on every admin route; no session → 401; self-registration cannot create an admin | v0.4 ✓ |
| Error mapping | integration | real Sequelize errors → 400 / 409; CHECK violation → 400 despite Sequelize's "unique" label; malformed JSON → 400; unexpected → 500 without details | v0.4 ✓ |
| Dataset access (I3) | integration + negative | analyst catalogue = published only; drafts → 404 identical to a missing dataset; archived readable by id; admin sees all | v0.5 ✓ |
| Readings query | integration | each filter; each sort field and direction (ties by id); limit bounds; 16 invalid queries → 400 naming the field; tampered or mismatched cursor → 400; no N+1 (query count independent of page size) | v0.5 ✓ |
| **Pagination invariant (I2)** | property | 4 filter sets × 7 sorts, page size 13 (plus 1 and 500): the ids from walking all pages equal, in order, an oracle computed in plain JavaScript; includes `precipitationMm`, where most values tie. Verified to fail when the cursor's id tiebreaker is removed | v0.5 ✓ |
| Saved analyses (I3) | integration + negative | CRUD by owner; another user's analysis → 404 (identical to missing) for read, update and delete, and the row is unchanged afterwards; admins are no exception; per-user unique names → 409; archived dataset → 409 on create/edit, still opens and runs; saved queries run unchanged on the readings endpoint; 17 invalid inputs → 400. Verified to fail when the owner condition is removed | v0.6 ✓ |
| DBP | benchmark + integration | `npm run bench:dbp`: plans and timings before/after on the same data, identical results checked. `test/dbp.test.js`: every sort and cursor seek uses its index with no temporary B-tree; pages identical with and without indexes. Verified to fail when the indexes are removed | v0.7 ✓ |
| Aggregates | integration | each `groupBy` and metric against values computed independently in the test | v0.8 |
| Dataset workflow (I4) *(M3)* | unit + integration | every allowed transition; every disallowed one → 409; repeated submit; analyst → 403; editing readings outside `draft` → 409 | M3 |
| Station import *(M3)* | integration with simulator | success upsert; timeout, 500, 429, malformed → 502 and no changes | M3 |
| **Worker equivalence (I1)** *(M3)* | unit | same input → identical output from main-thread and worker paths | M3 |
| UI responsiveness *(M3)* | measurement | long tasks and input delay with and without the worker | M3 |

## 3. Coverage

- Target: ≥ 70% statements and ≥ 60% branches for `server/src`.
- Excluded: `server/scripts/` (seed and benchmarks, exercised by their own runs), configuration, `node_modules`.
- The coverage report also lists important behaviour that is not tested, with the associated risk.
