# Workload profile and capacity

M1 records the workload assumptions. The load test at three levels and the capacity estimate are delivered in M3.

## 1. Data volume

| Item | Seeded amount | Notes |
|---|---|---|
| Stations | 50 | about 6 per region, across 8 regions |
| Readings | **100,000** | 50 stations × 2,000 hourly readings (≈ 83 days, from 2026-01-01T00:00Z) in one published dataset |
| Datasets | 4 | the large published one, plus one each in `draft`, `validating`, `archived` for workflow tests |
| Users | 1 admin + 20 analysts | fixed passwords, documented in the README for the demo only |
| Saved analyses | 3 per analyst | |

The seed uses a fixed pseudo-random seed, so every run produces identical rows. A size parameter
(`--readings=N`) allows larger runs (e.g. 1,000,000) for DBP experiments.

Values follow simple seasonal and daily curves plus noise, so aggregates and anomaly detection produce
meaningful, non-uniform results.

## 2. Users and traffic (assumed)

- **Concurrent users:** up to 50 analysts and 2 admins (a class-sized demo).
- **Think time:** 1–3 s between requests per user.

| Operation | Share of requests |
|---|---|
| Readings page (`GET /datasets/:id/readings`) | 55% |
| Aggregates (`GET /datasets/:id/aggregates`) | 20% |
| Catalogue and dataset detail | 10% |
| Saved analyses (list, open, save) | 10% |
| CSV export | 4% |
| Admin operations | 1% |

## 3. Service objectives

| Operation | p95 latency | Error rate |
|---|---|---|
| Readings page, catalogue, saved analyses | ≤ 300 ms | < 1% |
| Aggregates | ≤ 800 ms | < 1% |
| CSV export of 10,000 rows | ≤ 3 s | < 1% |

## 4. Load test plan *(M3)*

Tool: k6. Three levels: **10**, **25** and **50** virtual users, 2 minutes each after a 30-second warm-up, with
the operation mix above. Reported: throughput, p50/p95 latency, error rate, CPU and memory of the Node
process, and the machine and Node version used. The expected bottleneck is SQLite's single writer and
unindexed scans on `Readings`; DBP measurements will confirm or refute this.
