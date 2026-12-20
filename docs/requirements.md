# Requirements

Interactive data analysis platform for **weather sensor readings**. Users explore large datasets of readings,
compute indicators and build visualizations. Mandatory architectural packages: **DBP** (query optimization over
large data) and **WRK** (expensive computation in a Web Worker).

Scope of this repository version: **M1 (design) and M2 (backend + tests)**. Items marked *(M3)* are designed here
but implemented later.

## 1. Domain

| Entity | Meaning | Key fields |
|---|---|---|
| **User** | A person with an account | `username` (unique), `passwordHash`, `role` |
| **Station** | A weather station, imported from the external station registry | `code` (unique), `name`, `region`, `latitude`, `longitude`, `elevationM` |
| **Dataset** | A named collection of readings that goes through a publishing workflow | `name` (unique), `description`, `status`, `createdBy`, `validationError`, `publishedAt` |
| **Reading** | One measurement of one station at one moment (the 100,000-row table) | `datasetId`, `stationId`, `recordedAt`, `temperatureC`, `humidityPct`, `windSpeedMs`, `precipitationMm` |
| **SavedAnalysis** | A user's stored query: filters, grouping, metrics and chart type | `ownerId`, `datasetId`, `name`, `definition` (JSON) |

Regions are Romania's 8 development regions (Nord-Est, Sud-Est, Sud-Muntenia, Sud-Vest Oltenia, Vest, Nord-Vest,
Centru, București-Ilfov).

## 2. Actors and roles

| Role | Who | Can do |
|---|---|---|
| **analyst** (ordinary) | Any registered user | Browse **published** datasets; query, filter, sort and page readings; aggregate; export results; run client-side indicators; create, edit and delete **their own** saved analyses |
| **admin** (privileged) | Data curators | Everything an analyst can, plus: create datasets, load readings into draft datasets, submit datasets for validation, archive datasets, import stations from the registry *(M3)* |
| **Station registry** (external system) | Local simulator of a national station registry | Supplies station metadata on request |

The server enforces permissions on every request; the UI hiding a button is never the protection.

## 3. Dataset publishing workflow

```mermaid
stateDiagram-v2
    [*] --> draft: admin creates dataset
    draft --> validating: admin submits (needs ≥ 1 reading)
    validating --> published: validation passes
    validating --> draft: validation fails (error stored)
    published --> archived: admin archives
    archived --> [*]
```

| From | To | Actor | Preconditions | Effect |
|---|---|---|---|---|
| — | `draft` | admin | unique name | dataset created, empty |
| `draft` | `validating` | admin | at least one reading | readings become read-only; validation starts |
| `validating` | `published` | system | every reading passes validation | `publishedAt` set; visible to analysts |
| `validating` | `draft` | system | at least one reading fails | `validationError` set; editable again |
| `published` | `archived` | admin | — | hidden from catalogue; existing saved analyses keep working read-only |

Any other transition is rejected with `409 INVALID_TRANSITION`. Repeating a transition (e.g. submitting twice)
is rejected the same way, so it has no second effect.

**Validation rules** (checked in SQL, not by loading readings into memory). Each reading on its own is already
guaranteed by the database when it is inserted (existing station, unique `(stationId, recordedAt)`, physical ranges:
I5), so validation checks what no row constraint can express:
- no reading is dated in the future (relative to the moment of validation);
- no station's temperature changes by more than 20 °C between two consecutive readings at most an hour apart
  (a sensor fault; the seeded data peaks at 15.1 °C).

The reason for a failure (counts per rule) is stored in `validationError`, and cleared on the next submit.
[ADR 0003](adr/0003-workflow-enforcement.md) records why.

Validation runs in the server process right after submission. If the server stops while a dataset is
`validating`, startup moves it back to `draft` with `validationError = "interrupted"`, so no dataset is stuck.

## 4. Use cases and acceptance criteria

### UC1: Log in and out (all users)
- Valid username and password create a session; the response never contains the password hash.
- Invalid credentials return `401` with the same message whether the username exists or not.
- After logout, the old session cookie no longer authorizes any request.

### UC2: Browse the dataset catalogue (analyst, admin)
- Analysts see only `published` datasets in the catalogue; admins see all and can filter by status.
- A `draft` or `validating` dataset requested by an analyst returns `404`, not `403`, so its existence
  is not revealed.
- An `archived` dataset is not listed, but stays readable by id (details and readings), so saved analyses on it
  keep working (UC5).

### UC3: Explore readings (analyst, admin)
- Filter by station, region, time interval and value ranges; sort by `recordedAt`, `temperatureC`,
  `humidityPct`, `windSpeedMs` or `precipitationMm`, ascending or descending.
- Results are paginated with a cursor; each page has at most `limit` rows (default 50, maximum 500).
- Walking all pages with the same filters and sort returns every matching reading **exactly once** (invariant I2).
- Invalid parameters (unknown sort field, `from` after `to`, `limit` > 500, malformed cursor) return `400` with
  field-level details.

### UC4: Aggregate readings (analyst, admin)
- Group by station, region, day or month; metrics: count, average/minimum/maximum temperature, average
  humidity, maximum wind speed, total precipitation.
- The same filters as UC3 apply. Aggregation runs in the database; the server never loads all rows into memory.

### UC5: Save and reuse an analysis (analyst, admin)
- A user saves the current filters, grouping, metrics and chart type under a name unique among *their* analyses.
- A user lists, opens, renames and deletes only their own analyses; another user's analysis returns `404`.
- An analysis on an archived dataset can still be opened and run, but not edited.

### UC6: Export results (analyst, admin) *(M3)*
- Filtered readings or an aggregation result download as CSV.
- Exports stream from the database, so memory use does not grow with result size.

### UC7: Compute client-side indicators *(M3, WRK)*
- In the browser, for the selected readings, compute per station a moving average and standard deviation of
  temperature and flag anomalies (|z-score| > 3), plus a temperature histogram.
- With the worker enabled, the UI keeps responding to input during the computation.
- The worker and main-thread versions return identical results for the same input (invariant I1).

### UC8: Curate datasets (admin)
- Create a dataset, load readings into it while it is `draft`, submit it, archive it (transitions per §3).
- *(M3)* Import or refresh stations from the registry; importing the same station twice updates it instead of creating
  a duplicate. If the registry fails or times out, the import reports `502` and changes nothing.
- An analyst calling any of these endpoints receives `403`.

## 5. Business rules and invariants

| ID | Rule | Enforced at |
|---|---|---|
| **I1** | Indicator computations return the same result in a Web Worker and on the main thread for the same input | Shared pure computation module; equivalence test *(M3)* |
| **I2** | Server pagination never loses or duplicates a reading. **Assumption:** the dataset is not modified while it is paged; this holds for every non-`draft` dataset because its readings are read-only | Keyset (cursor) pagination ordered by `(sortField, id)`; property test over all pages |
| **I3** | An analyst cannot perform admin operations; nobody can read or change another user's saved analyses | Authorization middleware and ownership checks in queries |
| **I4** | Dataset status changes only along the transitions in §3; readings change only while their dataset is `draft` | Service-layer state machine; each transition is one conditional `UPDATE ... WHERE status = <from>`; database triggers reject inserting or changing readings of a non-`draft` dataset |
| **I5** | Readings satisfy physical ranges: −60 ≤ `temperatureC` ≤ 60; 0 ≤ `humidityPct` ≤ 100; `windSpeedMs` ≥ 0; `precipitationMm` ≥ 0; `(datasetId, stationId, recordedAt)` is unique | Database `CHECK` and `UNIQUE` constraints, plus request validation |

## 6. Non-functional requirements

- **Data volume:** at least 100,000 seeded readings, generated by a deterministic seed script.
  Workload details: [`capacity.md`](capacity.md).
- **Security:** passwords hashed with scrypt; httpOnly session cookie; parameterized queries only (Sequelize);
  no password hashes or session ids in responses or logs. Details: [`architecture.md`](architecture.md#6-security).
- **Errors:** every error response is `{ "error": { "code", "message", "details"? } }`.
- **Responsive UI** with loading and error states *(M3)*.

## 7. Out of scope

Self-registration flows beyond a basic sign-up, real-time updates, multi-tenancy, offline mode, and the
optional WRK extensions (cancellation, typed-array transfer) unless time allows in M3.
