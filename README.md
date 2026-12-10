# TRACE

TRACE (Copilot Trace) is an unofficial, local-first desktop explorer for GitHub Copilot session logs. It turns recorded public messages and actions into a replayable timeline, with the original records available as evidence. It does not expose hidden model reasoning.

The app opens on a clearly labelled fictional demo. To inspect real data, use **Open a session** to choose a local `events.jsonl` file or load a discovered session from `~/.copilot/session-state`. Imported logs are read-only.

![TRACE paused at a recorded question in the fictional demo](docs/screenshot-demo.png)

Directory lanes are drawn as stepped paper platform islands; island heights are decorative only. The earlier continuous-lane look is kept for comparison in `docs/screenshot-demo-before-platforms.png`.

## What works

- Replay, pause, scrub, step, change speed, follow the playhead, and jump between notable events.
- Explore the same selection in the paper diorama or a flat list. Use search and filters for event kinds, failures, quiet intervals and file types.
- Inspect sanitized raw evidence and line references. The import report calls out malformed, oversized and unsupported records.
- Compare a selected repository's base/head and working tree in **Final changes**. The app marks files named by recorded steps; it does not invent attribution for other changes.
- Keep provenance explicit: **Recorded** facts come from source records, **Derived** details are calculated from those facts, and **Heuristic** labels are interpretations.

The event format can change. TRACE imports the event types it understands and reports unsupported types rather than claiming complete coverage. A quiet interval means only that no records were observed during that interval; it is not evidence of hidden thoughts.

## Run locally

Requires Node.js 22.12 or newer and npm.

```sh
npm install
npm run dev
```

For a production build and local preview:

```sh
npm run build
npm start
```

## Checks and measurements

```sh
npm run typecheck
npm test
npm run e2e
```

The e2e suite builds and launches the real Electron app, then exercises playback, search, filters, evidence, Git comparisons, read-only behavior, layout sizes and renderer boundaries. It uses committed synthetic data and throw-away repositories; it does not read a real Copilot log.

Capture the fictional demo at its recorded question:

```sh
npm run e2e -- --screenshot docs/screenshot-demo.png
```

Benchmark the streaming importer with a local log:

```sh
TRACE_BENCH_FILE="$HOME/.copilot/session-state/<session-id>/events.jsonl" npm run bench:import
```

Add `TRACE_BENCH_DUMP=1` to print per-step titles. Benchmark output can contain text from the chosen log; keep it private.

`TRACE_SESSION_ROOT`, `TRACE_E2E_FILE` and `TRACE_E2E_REPO` are test/automation overrides read by Electron's main process. They are not renderer inputs or general application settings. The e2e runner sets them to temporary synthetic data.

## Privacy and safety

- Filesystem access, session discovery, parsing, evidence reads and Git operations stay in Electron's main process. The renderer receives opaque handles and a narrow preload bridge, not arbitrary filesystem access.
- The app does not write to session logs or repositories. Imported content is displayed as inert text; commands found in logs are never executed.
- Reasoning/thinking field values are withheld from imported and raw evidence views. Their field names may remain visible in sanitized evidence.
- The renderer has no network access. The only page permission is sanitized clipboard writing.
- Git is invoked without a shell and through a read-only command allowlist. Hooks, external diff, pager, fsmonitor, protocol-ext and configured content filters are neutralized or disabled; worktree inspection fails closed if filter configuration cannot be handled safely.

Git inspection has practical limits: a time-of-check/time-of-use window remains between filter scanning and a Git command; submodule-only changes are ignored; LFS-style filtered files may appear modified against pointers; and reading a submodule path as file content is unsupported. Ref lists are capped at 300.

## Measured on one machine

These are observations, not performance guarantees. On macOS arm64 with Node 22.22.1, Electron 45.6.0 and a roughly 120 Hz display, a 932.1 MiB local log imported in 968 ms in the importer benchmark (82.3 MiB heap delta, 220.7 MiB peak process RSS). It contained 111,891 records and 15,523 imported steps; 358 oversized records and 1,559 unsupported events were reported. Opening it through Electron took 979 ms to show the report.

With Replies shown, the UI timeline reached 15,015 visible steps (11,698 with the default Replies filter off). Overview and Follow playback measured 120.0 and 121.7 frames/s, with 20 and 19 draw calls respectively. After pausing, the scene produced no additional frames during a 700 ms idle sample. Results vary by display, hardware and session.

## Current limits

- Session parsing is best-effort against the event shapes currently recognized by the importer; unknown types are surfaced, not interpreted.
- `subagent.*` event schemas have not been independently verified. Oversized records are reported but not fully retained.
- Non-UTF-8 Git paths are unsupported. Windows has not been tested; Git pager hardening was tested on macOS.
- The minimum window size (960 × 620) is functional but leaves a short scene viewport.
- Three.js currently emits an upstream `THREE.Clock` deprecation warning through React Three Fiber; it does not prevent rendering.
