# Workload profile and capacity

M1 records the workload assumptions. The load test at three levels and the capacity estimate are delivered in M3.

## 1. Data volume

| Item | Seeded amount | Notes |
|---|---|---|
| Stations | 50 | about 6 per region, across 8 regions |
| Readings | **100,000** | 50 stations × 2,000 hourly readings (≈ 83 days, from 2026-01-01T00:00Z) in one published dataset |
| Datasets | 3 | the large published one, plus a 240-reading `draft` and a 240-reading `archived` sample. No `validating` one: startup would reset it to `draft` (see requirements §3) |
| Users | 1 admin + 20 analysts | fixed passwords, documented in the README for the demo only (analysts added with authentication, v0.4) |
| Saved analyses | 3 per analyst | added with saved analyses (v0.6) |

The seed uses a fixed pseudo-random seed (mulberry32), so every run produces identical rows. A size parameter
(`npm run seed -- --readings=N`) allows larger runs (e.g. 1,000,000) for DBP experiments. 100,000 readings
seed in about 2 s and produce a 12 MB SQLite file.

Values follow simple models so aggregates and anomaly detection produce meaningful, non-uniform results:

- **Temperature:** regional base (colder in Centru and the north, warmer on the coast), −6.5 °C per 1,000 m of
  elevation, warming of 9 °C from January to late March, a daily cycle peaking at 15:00, autocorrelated noise,
  and rare spikes of ±8–14 °C (probability 0.05% per reading) for anomaly detection to find.
- **Precipitation:** rain episodes that start with 3% probability per hour and continue with 70%.
- **Humidity** follows the daily cycle inversely and rises during rain; **wind** is log-normal (median ≈ 2.7 m/s).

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
