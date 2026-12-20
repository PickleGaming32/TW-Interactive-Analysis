# WRK: Browser worker computation

**Requirement:** expensive client-side processing without blocking the UI. **Verification:** UI
responsiveness and computation time before/after the worker, correct results, progress/cancellation where relevant.

Status: **M1 alternatives** (this document). Implementation and evidence are M3.

## 1. The computation

For the readings the user selected (up to 100,000), per station, in time order:

1. moving average and standard deviation of `temperatureC` over the previous *w* readings (default *w* = 168,
   one week of hourly data);
2. z-score of each reading against its window; flag anomalies where |z| > 3;
3. a temperature histogram (1 °C bins).

Implemented naively (recomputing each window), this costs about *n* × *w* ≈ 17 million operations for
100k readings, plus sorting: enough to freeze the main thread for well over 100 ms (a "long task") on a normal
laptop. *w* is a parameter, so the cost can be raised if a machine is too fast to show the effect.

The computation is a **pure function** in `client/src/compute/` (input arrays → result object, no DOM, no
globals), used unchanged by both the main-thread path and the worker. This is how invariant I1 is guaranteed
and tested: the same function runs in Node tests and in both browser paths.

## 2. Alternatives

| Option | For | Against |
|---|---|---|
| main thread, synchronous (**baseline**) | simplest | blocks input and rendering for the whole computation: the problem to demonstrate |
| main thread, chunked with `setTimeout` / `scheduler.yield()` | no new thread | still competes with rendering; total time grows; the algorithm has to be split into resumable pieces |
| move the computation to the server | strong hardware | not the package's goal; adds load and latency per interaction |
| **dedicated Web Worker, structured clone** | real parallelism; UI stays free; simple `postMessage` API | copying 100k readings costs time and memory; startup cost |
| Web Worker with **transferable `Float64Array`s** (optional extension) | zero-copy transfer | data must be laid out as typed arrays; the sender loses access to transferred buffers |
| `SharedArrayBuffer` | shared memory, no transfer | needs cross-origin isolation headers (COOP/COEP); synchronization complexity |

**Candidate:** dedicated module worker (`new Worker(new URL(...), { type: 'module' })`, supported by Vite) with
structured clone first. Typed-array transfer is the optional extension, adopted only if the transfer cost is
significant in the measurements. Progress messages every ~5% so the UI can show a progress bar.

## 3. Measurement method

- **Computation time:** `performance.now()` around the computation, plus transfer time for the worker path.
- **UI responsiveness:** a `PerformanceObserver` for `longtask` entries (count and total duration), and an
  input-delay probe: a `requestAnimationFrame` loop records the largest gap between frames while the
  computation runs.
- Both paths are run 10 times on the same data and machine; median and maximum are reported in a table
  together with the browser and machine used.
- **Correctness:** deep-equal results between paths in an automated test (I1).
