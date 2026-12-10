# TRACE

TRACE (Copilot Trace) is an unofficial, local-first desktop explorer for GitHub Copilot session logs. It turns recorded public messages and actions into a replayable timeline, with the original records available as evidence. It does not expose hidden model reasoning.

The app opens on a clearly labelled fictional demo. To inspect real data, use **Open a session** to choose a local `events.jsonl` file or load a discovered session from `~/.copilot/session-state`. Imported logs are read-only.

![TRACE paused at a recorded question in the fictional demo](docs/screenshot-demo.png)

Directory lanes are drawn as stepped paper platform islands; island heights are decorative only. The earlier continuous-lane look is kept for comparison in `docs/screenshot-demo-before-platforms.png`.

The replay opens with the request that started the session. A flat paper profile at the left edge of the stage says it in a dialogue box, and the Copilot cutout says short verbatim lines from its own recorded messages at a few notable moments.

![The kickoff request in a paper dialogue box at the start of the fictional demo](docs/showcase/dialogue-kickoff.png)

![A Copilot line, quoted from its recorded message right after a failed test run, while Follow replays the fictional demo](docs/showcase/dialogue-copilot.png)

### More views

**Final changes** opens on a review board: changed areas of the repository as paper islands, a summary of what changed and how the session went about it, and the recorded beats.

![The Final changes review board in the fictional demo: changed areas, summary and recorded beats](docs/screenshot-review.png)

With a beat selected, the board draws its numbered route and the panel lists its recorded steps: `docs/screenshot-review-beat.png`. Selecting a changed file goes one step deeper, to its diff and the recorded steps that name it.

![TRACE Final changes with one file selected in the fictional demo: its recorded steps and diff](docs/showcase/final-changes.png)

**Architecture** turns a repository into a navigable map of components, connections, entry points and infrastructure.

![TRACE Architecture map of the fictional acme-portal repository](docs/showcase/architecture.png)

The earlier Final changes view, a per-file replay, is kept for comparison in `docs/screenshot-review-before.png`. The same board before its paper material (grain, fluted cardboard edges, die-cut cutouts) is in `docs/screenshot-review-before-paper.png`.

## What works

- Replay, pause, scrub, step, change speed, follow the playhead, and jump between notable events.
- Read the session as a story: the kickoff request and each later request appear in a paper dialogue box spoken by a profile cutout, and the Copilot cutout speaks about one sentence quoted verbatim from its own recorded messages (or `report_intent` text, when the log has it) at a few moments: its first reply to a request, right after a failure, before a retry, after an answered question, before the first edit in a new area, before a new kind of step, and its last message. Which messages get a box is a **Heuristic**, said on each box; the words are **Recorded**. Stretches with no public message get no box, reasoning fields are never read, and nothing is paraphrased or generated. Lines are rate-limited and deduplicated, end at a recorded question, follow the playhead when you scrub, type out at a readable pace (click, Enter or Space shows the whole line; reduced motion shows it at once), and are announced politely to screen readers. Long requests are cut at a word with **Show all**; the tag opens the whole recorded message in the inspector. **Pause at dialogue** (Display settings) stops playback where a line begins: in Follow by default, or always, or never. The review board opens with the kickoff request and marks the beats that carry a Copilot line.
- Explore the same selection in the paper diorama or a flat list. Use search and filters for event kinds, failures, quiet intervals and file types.
- Inspect sanitized raw evidence and line references. The import report calls out malformed, oversized and unsupported records.
- Compare a selected repository's base/head and working tree in **Final changes**. The app marks files named by recorded steps; it does not invent attribution for other changes.
- Start Final changes on the **review board**: a 2.5D paper board that shows *what* changed and *how* the session went about it. Areas of the repository are paper islands placed by the Architecture map of the compared head (or grouped by folder when no map is available), with changed files as cutouts whose shape says added, modified, deleted or renamed; untouched parts stay muted. The recorded session is grouped into chronological beats (explore, edit, skill, command, question, failure) shown as chips and as a numbered route over the islands. The summary lists changed areas, the observed approach and whether any check was recorded after the last edit. Selecting an area or beat focuses the board, shows its recorded steps and moves the timeline; a changed file opens its diff, and **Back to review** returns. **Replay** swaps the board for the diorama. Paths named in the log are associations, not proof the session authored a change; the route shows order, not cause; a recorded test run is not coverage. Island height is uniform and ranks nothing.
- Read a repository's structure in **Architecture**: a static analysis drawn as a 2.5D map of parts (folders and packages) stacked in tiers from the interface at the front to data and infrastructure at the back. Edges show imports, IPC channels, HTTP routes matched to the requests that call them, data and external services, and what Dockerfiles, Compose files and CI workflows build and run. Entry points and findings (import cycles, layer breaks, imports that point at files that are not there, large files, parts no test imports, files nothing imports, requests no route serves) are listed with the lines that back them. On crowded maps, **Folders** folds related parts into districts that can be opened individually; high-dependency parts get hub badges, and large connection sets stay hidden until you point at a part or choose **Show all**. The **This session** lens overlays what the Copilot session read, edited or failed on, and what the final changes touched. The fictional demo has its own invented repository, so the tab works on first launch.
- Keep provenance explicit: **Recorded** facts come from source records, **Derived** details are calculated from those facts, and **Heuristic** labels are interpretations. In Architecture nothing is Recorded except session activity: imports, routes and channels are Derived from the code, and the tier a part sits in is a Heuristic.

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

Capture the Architecture and file-level Final changes screenshots shown above. The runner uses only the fictional demo and checks that local paths are not visible before saving:

```sh
npm run e2e -- --showcase-dir docs/showcase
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
- Git is invoked without a shell and through a read-only command allowlist. Hooks, external diff, pager, fsmonitor, protocol-ext and configured content filters are neutralized or disabled; worktree inspection fails closed if filter configuration cannot be handled safely. Lazy fetching of missing objects is disabled, so a partial clone never reaches for the network.
- Architecture reads a repository through the same guarded service: it lists files with `ls-files`/`ls-tree` and reads blobs with `cat-file`, or reads the working tree through the guarded file reader, and runs the analysis in a worker thread with a time limit. It never runs a build, a script, a package manager or any code from the repository, and it does not use the network. Evidence lines are redacted like the rest of the app.

Git inspection has practical limits: a time-of-check/time-of-use window remains between filter scanning and a Git command; submodule-only changes are ignored; LFS-style filtered files may appear modified against pointers; and reading a submodule path as file content is unsupported. Ref lists are capped at 300.

## Measured on one machine

These are observations, not performance guarantees. On macOS arm64 with Node 22.22.1, Electron 45.6.0 and a roughly 120 Hz display, a 932.1 MiB local log imported in 968 ms in the importer benchmark (82.3 MiB heap delta, 220.7 MiB peak process RSS). It contained 111,891 records and 15,523 imported steps; 358 oversized records and 1,559 unsupported events were reported. Opening it through Electron took 979 ms to show the report.

With Replies shown, the UI timeline reached 15,015 visible steps (11,698 with the default Replies filter off). Overview and Follow playback measured 120.0 and 121.7 frames/s, with 20 and 19 draw calls respectively. After pausing, the scene produced no additional frames during a 700 ms idle sample. Results vary by display, hardware and session.

## Current limits

- Session parsing is best-effort against the event shapes currently recognized by the importer; unknown types are surfaced, not interpreted.
- `subagent.*` event schemas have not been independently verified. Oversized records are reported but not fully retained.
- Non-UTF-8 Git paths are unsupported. Windows has not been tested; Git pager hardening was tested on macOS.
- Dialogue moments are picked by fixed rules from the order of recorded steps, not by understanding the text; a line shows what Copilot wrote at that point, not why it acted. Only one line is up at a time, and in Overview a box can sit over cards at the front of the stage. `toolRequests[].intentionSummary` is not used.
- The minimum window size (960 × 620) is functional but leaves a short scene viewport.
- Three.js currently emits an upstream `THREE.Clock` deprecation warning through React Three Fiber; it does not prevent rendering.

### Architecture limits

The Architecture map is a static reading of source text, so it shows what the code says, not what runs.

- Imports are read for TypeScript/JavaScript (including Vue and Svelte scripts), Python, Go, C#, Java, Kotlin, Rust, Ruby, PHP and C/C++. Other languages count toward lines of code but add no edges; the map says so in its notes.
- Dynamic imports with computed paths, path aliases the analyzer cannot see, generated code, dependency injection, reflection, plugin loading and framework conventions are not followed. A folder nothing imports may be loaded by convention.
- Parts are folders and packages grouped by a rule; tiers (interface, bridge, services, shared core, data, infrastructure) come from folder names, imports, frameworks and signals in the code. They are labelled **Heuristic**, shown with the reasons, and never used to call something a violation when the placement is low-confidence. A layer break is a warning only when at least one of the two placements is confident; two guesses from folder names alone give a note. Findings are structural observations to check, not scores of quality or risk. A folder and one of its own subfolders importing each other is normal and is not reported as parts that import each other; a loop between their files is listed as a note.
- A statement that something is missing ("nothing receives this channel", "no route serves this request") is an absence in the text that was read, so it is labelled **Heuristic**.
- Routes and requests are matched by path text. A request built from variables, a proxy, or a route registered by a framework convention may be missed or reported as having no route.
- Code that sits inside ordinary quoted strings (test fixtures, sample files) is skipped by a line-level guard; a regular-expression literal containing a quote, or a raw string that spans lines in Go, Java or Ruby, can still be misread.
- Infrastructure files (Dockerfiles, Compose, Kubernetes, Helm, Terraform, Bicep, GitHub Actions and other CI pipelines, hosting-platform and serverless descriptors) are read as text with a small forgiving reader. They are never executed, rendered or fetched. Templated values (`{{ }}`, unresolved `${VAR}`) are never guessed, secret-looking values are masked, and shapes the reader does not know are skipped, so an asset can show fewer facts than its file holds.
- At most 6,000 files, 48 MiB of text and 512 KiB per file are read; larger repositories are cut off and the map says so. Analysis stops after two minutes.
- Session activity is matched to parts by file path. The folder that sits in front of the repository's files in the session's paths is worked out from the files that match, and same-named files from another folder are left out; when too little matches to tell, matching falls back to the end of the path, so a file renamed after the session may not match. The "N changed" marks use the Final changes comparison only when it is for the same repository and its head is the snapshot the map was read from.
