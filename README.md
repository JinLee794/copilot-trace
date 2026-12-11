# Copilot Trace

Copilot Trace (TRACE) is an unofficial, local-first desktop app for replaying a local GitHub Copilot CLI session as a paper diorama. Use it to answer questions like *What did I ask for? Which test failed? What did I tell Copilot to do next? Was this file edited after the last test run?* Every replay starts from a log, not a reconstruction of what the model was thinking.

[![A 17-second preview of the TRACE tour: the kickoff request in a paper dialogue box, then Follow replaying the session with a Copilot line, up to a recorded question](docs/media/trace-tour-preview.gif)](docs/media/trace-tour.mp4)

*Preview of the tour. [Watch the full 60-second tour (MP4)](docs/media/trace-tour.mp4): kickoff request, Follow replay, a Copilot line, a failed test, the review board, a beat, a file diff and the Architecture map, all on the fictional demo.*

[Run the demo](#run-the-demo) · [Walk through the demo](#walk-through-the-demo) · [Explore your own session](#explore-your-own-session) · [Review a GitHub pull request](#review-a-github-pull-request) · [Keyboard](#keyboard) · [Privacy and safety](#privacy-and-safety) · [Support](#support) · [Development](#development)

## Run the demo

With **Git, Node.js 22.12 or newer, and npm**, run:

```sh
git clone https://github.com/JinLee794/copilot-trace.git
cd copilot-trace
npm ci
npm run dev
```

The app opens on **Fictional demo**. You don't need a Copilot log or a repository of your own to follow the walkthrough below; every screenshot and the tour come from that demo. For a production build and local preview, run `npm run build` and then `npm start`.

## Walk through the demo

### Hear the request

The replay opens with the request that started the session. A flat paper profile at the left edge of the stage says it in a dialogue box, typed out at a readable pace. Click the box, or press `Enter` or `Space` on it, to show the whole line at once; **Show all** expands a long request. The **Recorded** tag means the words are quoted from the log.

![The kickoff request in a paper dialogue box at the start of the fictional demo. A profile cutout at the left edge of the stage says it; the tag reads You asked, 00:03, Recorded.](docs/screenshots/kickoff.png)

### Follow a decision

The demo user asks for sessions to refresh before people get signed out. In **Process**, press `K` to jump between notable steps until Copilot asks whether to keep the 30-minute session length. The inspector shows **Keep 30 minutes** because that's what the user answered. It's a replay, not a question you can answer now. Use `←` and `→` to step through what happened next, or `Space` to play and pause.

![TRACE paused at a recorded question. The paper diorama marks the stop, the timeline shows when it happened, and the inspector shows the recorded answer: Keep 30 minutes.](docs/screenshots/process.png)

### Hear Copilot out

Turn on **Follow Copilot** (`F`) and press `Space`. The flat Copilot cutout flies along the event path and, at a few moments, says about one sentence quoted verbatim from its own recorded messages: here, right after the failed test run. The words are recorded; *which* messages get a box is a rule, so each box is labelled **Heuristic moment** with the rule that picked it. A stretch with no public message gets no box. Click the tag to open the whole recorded message in the inspector. Follow pauses where a line begins and **Play** carries on; change that under **Pause at dialogue** in Display settings (In Follow, Always or Never).

![Follow replaying the fictional demo. The Copilot cutout stands on session.ts and a dialogue box quotes its recorded message: The refreshed session got two windows instead of one. Fixing the arithmetic.](docs/screenshots/copilot-line.png)

### Inspect a failed test

Switch from **Scene** to **List**, turn on **Failed only**, and select **Run the refresh tests**. The inspector distinguishes what the log says (`npm test -- refresh` exited with code `1`) from what TRACE infers (the command name looks like a test). Open **Evidence** to see the sanitized record and its source line. **Clear filters** to see the later test run that passed.

![The List view filtered to failed steps. The inspector shows the failed command, exit code 1 as Recorded, the test-like name as Heuristic, and the assertion output.](docs/screenshots/failed-test.png)

### Review the final changes

Open **Final changes**. Before you read a diff, the review board shows *what* changed and *how* the session went about it. Areas of the repository are paper islands, placed by the Architecture map of the compared head; changed files stand on them as cutouts whose shape says added, modified, deleted or renamed, and areas nothing touched stay muted. The recorded session runs along the bottom as beats (explore, edit, check, command, question, skill, delegation, failure), grouped by request. The panel keeps Git facts and session associations apart and says whether a check was recorded after the last edit: in the demo, none was.

![The Final changes review board on the fictional demo: changed areas as paper islands, the kickoff request as the opening line, recorded beats along the bottom, and a summary of what changed and how the session went.](docs/screenshots/review-board.png)

Select a beat to draw its numbered route over the islands and list its recorded steps. Beats with a speech mark carry a Copilot line, which the board shows below the islands. **Previous** and **Next** move between beats; **Open in Process** returns to the replay at that beat. The route shows order, not cause.

![A selected edit beat on the review board: its numbered route between islands, the Copilot line it carries, and its recorded steps in the panel.](docs/screenshots/review-beat.png)

### Compare the result with the replay

Select `config/session.json` in **Changed files**. The diff shows that the session length stayed at 30 minutes and a five-minute refresh window was added. Its linked evidence puts the full test run **before** this last edit. Choose **Open last recorded edit** to return to the log entry behind the change, or **Back to review** to return to the board.

![Final changes for config/session.json. The diff adds refreshWindowMinutes, and the linked evidence places the edit after the full test suite.](docs/screenshots/final-changes.png)

### See the shape of the repository

**Architecture** reads the repository as a map of parts stacked in tiers, from the interface at the front to infrastructure at the back, with the connections between them, entry points and findings to check. The **This session** lens overlays what the session read, edited or failed on. The demo has its own invented repository, so the tab works on first launch.

![The Architecture map of the fictional acme-portal repository: parts in six tiers, their connections, and the inspector listing findings and seams between parts.](docs/screenshots/architecture.png)

## Explore your own session

1. Click the **session name** at the top left. In **Open a session**, pick a discovered session under `~/.copilot/session-state`, or choose **Open an events.jsonl file…** to browse to a local log.
2. Press `/` to search steps, files or commands. If a message seems missing, enable **Replies**, which is off by default. Click the **record count** at the bottom right for the import report: it lists malformed lines, oversized records and event types TRACE didn't recognize.
3. For a Git comparison, open **Final changes**. If TRACE can't find the original checkout, use **Choose repository…** and select it yourself. Pick **Base** and **Compare** to inspect local refs or uncommitted changes. This reads local Git state; it doesn't fetch anything or reconstruct the files as they were at every step. To read a pull request from GitHub, see the next section.

## Review a GitHub pull request

Final changes and Architecture can also read a **GitHub pull request**, which helps when it is too large to read file by file. It is read-only: TRACE never posts, replies to, resolves or approves anything, and never creates, changes or merges a pull request.

1. Sign in once with the [GitHub CLI](https://cli.github.com): `gh auth login`. TRACE reads GitHub through the `gh` you are already signed in with and keeps no token of its own.
2. Choose **Pull request** in the top bar and enter `https://github.com/owner/repo/pull/123` or `owner/repo#123`. You can also choose a **local clone** of the repository. The Architecture map, and the import links in the change brief, need a clone that already holds the pull request's head commit; TRACE never fetches into it or changes it. Without one, TRACE reads file contents from GitHub as you open them.
3. Choose **Open pull request**. TRACE pins one **base → head** pair of commit ids, and the file list, diffs, review feedback and Architecture map all read against that pair, so Final changes and Architecture can never show two different revisions. A banner says **GitHub pull request revision · not a local session** and shows the pinned ids. **Check for new commits** asks GitHub whether the head or base moved and changes nothing on screen, **Re-pin** moves to the current head and reads the feedback again, and **Close** returns Final changes and Architecture to your session. The open session and its steps stay as they were while a pull request is open.

The right panel has two tabs.

- **Change brief.** The counts come from GitHub's file list: files by added, modified, renamed and deleted, additions and deletions where GitHub gives them, and the largest areas by folder. **How the changed files relate** (**Derived**) counts import links among the changed files and names those most imported by others; it needs a local clone. **Suggested reading route** (**Heuristic**) puts code first, then tests, docs and configuration, then deleted files. With a clone, a file comes after the changed files it imports; without one, files are grouped by folder. It is an order to read in, not a ranking: there is no risk, impact or approval score, and TRACE does not guess what the author or an agent meant.
- **Review feedback.** Three streams from GitHub: **Threads** (inline review threads with their reply chains), **Discussion** (comments on the pull request as a whole) and **Reviews** (review summaries). Each item shows its author's login and kind from GitHub's author record: **Copilot** only when that record is a bot account with one of Copilot's logins (never from the wording of a comment), **Bot** for any other bot, **Human** otherwise. Filter by author kind and by open, resolved or outdated. A thread that GitHub marks **outdated**, or anchors to another commit, has no pin on a line of the pinned revision; it stays on its file and links to the original revision when GitHub provides one. A discussion comment or review summary is not attached to a file by GitHub, and TRACE never places one from its wording. A comment is what its author wrote, a claim or a question; TRACE does not treat it as a confirmed defect.

Threads show as pins on the changed-files list and on the review board's file cutouts, and in the diff gutter. Each pin carries a shape and a short label as well as a colour: filled for open, hollow for resolved, dashed when there is no current line. Selecting a pin, a thread or a board cutout opens the file at the right side and line of the diff, with the full discussion beside it. The feedback list is an ordinary keyboard-operable list, so none of this needs the 3D view or a pointer.

**Discussion mentions.** A comment on the pull request as a whole sometimes links to a changed file, as a scanner's comment does with one link per finding. TRACE places such a comment on that file only when the link is explicit and checkable: an `https` link into this pull request's own repository (or, for a fork, its head repository) that is either a permalink to a file at a commit (`…/blob/<commit>/<path>`, with an optional `#L12` or `#L12-L18`) or a link to a file in a commit's diff (`…/commit/<commit>#diff-<hash>R157`, or the same under `…/pull/N/commits/<commit>`), where `<hash>` is the SHA-256 of the file's path and that path is one of the pull request's changed files. A path written in a sentence or table cell, a branch or `Files changed` link, a link into another repository, and an anchor that matches no changed file are never placed. The file shows a hollow, dotted **link chip** (not a thread pin, and not drawn on the board or the diff) and, under its diff, a **Mentioned in the discussion** list. Each entry is labelled **Discussion mention** (or **Review summary mention**), **Resolution unknown** and **Derived**, keeps the link as written, and shows the commit, side and line it named. Choosing one opens the file with the whole comment under its diff. TRACE did not read that commit and does not check the line, so a mention says where the comment pointed on the date it was written, not that what it said is true or still applies. Mentions are found only in the comments that are loaded, and the file says how much of the discussion that is. The author filter applies to them; open and resolved do not.

Large pull requests stay bounded. The file list is read 100 files at a time up to GitHub's own limit of 3,000, then checked against GitHub again: if the head or base moved while it was being read, TRACE retries and otherwise says so, rather than mixing revisions. Threads and comments load 30 at a time with **Load more**, list rows carry only an excerpt, the full text is fetched when you open an item, and long lists mount only the rows on screen. When something is partial, the interface says so: a file list GitHub capped, **N of M loaded** feedback, a thread cut after 100 replies, files GitHub listed without line counts, and any difference between GitHub's own totals for the pull request and its file list.

TRACE reads only. `gh` is run with fixed read-only queries and `GET` requests; see [Privacy and safety](#privacy-and-safety) and [Pull request limits](#pull-request-limits).

## Use TRACE as a Copilot canvas

The same Process, Final changes and Architecture views can open as a panel beside a GitHub Copilot app conversation. The repository ships a canvas extension in [`.github/extensions/copilot-trace`](.github/extensions/copilot-trace); the desktop app is unchanged and still builds and runs as before.

### Install the extension

You need Node.js 22.12 or later and the GitHub Copilot app, which draws canvases. Clone this repository, then choose where the canvas should be available:

| | In this repository only (project extension) | In every repository (user extension) |
| --- | --- | --- |
| Install | `npm ci && npm run build:canvas` | `npm ci && npm run install:canvas` |
| What it does | Builds the canvas into `out/canvas/`. Copilot finds the extension in `.github/extensions/copilot-trace` whenever a conversation works in this repository. | Builds the canvas and copies a self-contained extension (its three files and the built canvas) to `~/.copilot/extensions/copilot-trace`, or `$COPILOT_HOME/extensions/copilot-trace` when `COPILOT_HOME` is set. It needs nothing from the clone afterwards. |
| Update | Pull, then run `npm run build:canvas` again | Pull, then run `npm run install:canvas` again |
| Remove | Delete `out/canvas/` | Delete `~/.copilot/extensions/copilot-trace` |

After installing or updating, ask Copilot to reload extensions, or start a new conversation. To check, ask Copilot to list extensions: `copilot-trace` shows as **dormant**, which means the **TRACE** canvas is available and the extension's process starts only when a TRACE canvas opens. If opening the canvas reports that it is not built or the install is incomplete, run the install command again.

In a conversation working in this repository, the project extension takes the place of a user install of the same name. Sharing the extension as a gist from the Copilot app does not work: the built page is larger than a gist file may be.

### Open and drive a panel

1. Ask Copilot to open the TRACE canvas, or call `open_canvas` with canvas id `trace` and any of:

   | Input | Meaning |
   | --- | --- |
   | `sessionId` | A session id under `~/.copilot/session-state` (or `$COPILOT_HOME/session-state`), or `"current"` for the conversation that opens the canvas |
   | `eventsPath` | An absolute path to a local `events.jsonl` |
   | `repositoryPath` | An absolute path to a local Git repository for **Final changes** and **Architecture** |
   | `view` | `process`, `changes` or `map` |
   | `renderer` | `scene` (the paper diorama) or `list` (no WebGL needed) |

   With no session given, the panel opens the session picker.
2. Copilot can drive an open panel with canvas actions: `open_session`, `show_view`, `get_state`, `list_sessions` and `choose_repository`. `get_state` and `list_sessions` return counts, labels, ids and titles, never log content.

What differs from the desktop app:

- There is no native file dialog. Pick a session in the panel, or have Copilot name one by id or path. **Choose repository…** offers the session's own repository, ones Copilot named, the conversation's working folder and repositories recent sessions worked in.
- Reopening a panel with the same instance id shows the same panel and session again. A second panel on the same log reuses its parsed copy, also when the panel belongs to another conversation.
- The page stops drawing while the panel is hidden, caps the scene's pixel ratio at 1.5 and playback at 30 frames per second, and lists the steps instead of drawing them when WebGL is unavailable.
- **Pull request** works in a panel too, through the `gh` you are signed in with on this computer. The local clone choices are the same ones **Choose repository…** offers. A pull request is not restored when a panel's page reloads or the panel is reopened; open it again. The canvas actions listed above don't open pull requests.
- **Theme** (Display settings) follows your system until you choose, and the choice lasts for that launch only: a panel is served from a random local port and browser storage is kept per port, so the next launch starts from System again. The desktop app remembers it.

### Resource limits across conversations

Each Copilot conversation that opens a TRACE panel runs its own extension process. The expensive work is shared by all of them for one OS user on one computer:

| Shared by every conversation of the user | Limit |
| --- | --- |
| Parsing logs | One log at a time; three more may wait, further requests are refused as busy. A log being parsed for one conversation is not parsed again for another, nor while it stays cached and unchanged. |
| Parsed sessions kept in memory | One cache, 192 MiB in total, bounded by size rather than entry count. `TRACE_CANVAS_CACHE_MB` (1–4096) sets it; the value of the process that coordinates applies. |
| Repository analyses (Architecture) | One at a time; two more may wait. |
| Live 3D scenes | Two. Any other view lists the steps, says why, and draws the scene as soon as one of the two closes. A hidden panel gives its scene back after 5 seconds. |

Each conversation's process also keeps, for itself only: at most four open panels, its loopback server, and Git comparison and repository details bounded by count. It also holds pull request revisions in memory (four at a time) and reads them two at a time with two more waiting, through at most four `gh` processes at once; unlike the limits above, these are not shared between conversations. A process holds a parsed log only while sending it to its page. Each page holds its own copy of the session it shows; pages in different panels cannot share memory.

How it works: the first TRACE process that needs the shared limits coordinates them for the others over a socket in `$COPILOT_HOME/extensions/copilot-trace/artifacts/coordination` (by default `~/.copilot/…`; a user install keeps its files beside this folder and updating it leaves the folder alone). There is no separate background service; the coordinating process is an ordinary extension process. It keeps coordinating while other conversations use it, and stops 15 seconds after the last one leaves. When its conversation ends or the process crashes, another TRACE process takes over, starting with an empty cache, and its views ask for their scenes again; a view that no longer fits lists its steps. Every process still ends with its Copilot connection and leaves nothing running.

Conversations share a pool only when they run the same build of TRACE. A different build, such as a user install next to a newer checkout of this repository, keeps its own pool, so a parsed session is never handed to a build that might read it differently; the limits then hold per build.

If the folder or socket cannot be used, or `TRACE_COORDINATION=off` is set, the limits apply to that conversation only, and `get_state` says so: `engine.pool.role` is `local`, with a `note` giving the reason. Otherwise `engine.pool` reports `leader` or `client`, how many conversations share the pool, and the shared cache, parse, analysis and scene counts. `TRACE_COORDINATION_DIR` moves the folder (tests use it). Coordination is tested on macOS; on Windows it uses a named pipe and is untested.

## What the evidence can tell you

| Label | How to read it |
| --- | --- |
| **Recorded** | The log contains it: a command returned exit code `1`, a user selected an answer, or Copilot wrote the words in a dialogue box. |
| **Derived** | TRACE calculated it from recorded fields, such as a duration from two timestamps, or read it from code by a fixed rule, such as an import on the Architecture map. A quiet gap means no records were observed, not that Copilot was idle or thinking. |
| **Heuristic** | TRACE inferred it from wording, timing or order: a command that looks like a test, which messages get a dialogue box, the tier a part sits in, or the suggested reading route for a pull request. “No recorded check after the last edit” does not rule out a test in CI or another session. |
| **GitHub record** | Used only for a pull request: a value GitHub returned for the pinned revision, such as its changed files, line counts, review threads, authors, and whether a thread is resolved or outdated. TRACE shows it as received; it doesn't confirm a comment's claim. Which changed file a discussion comment's link points to is **Derived**: TRACE matched the link's path, or the SHA-256 of its path, against GitHub's file list. |

A file linked to a step means the log **named that path**; it doesn't establish who authored every line in today's diff. The event format can change: TRACE imports the event types it understands and reports the rest rather than claiming complete coverage.

## What works

- **Process.** Replay, pause, scrub, step, change speed, follow the playhead with the camera, and jump between notable steps (failures, questions, interruptions, corrections). See the same selection as a paper diorama or a flat list; search and filter by event kind, failures, quiet gaps and file types. The inspector shows sanitized raw evidence with line and byte references, and the import report calls out malformed, oversized and unsupported records.
- **Zooming a busy session.** Zoom the timeline with `+` `−` `0`, `Ctrl` + scroll or a pinch. Group it **by prompt, session, agent or day**: a band above the lanes shows each group, with a mark where one had failures or questions. Click a group to zoom to it, drag across the band (or hold `Shift` and drag anywhere) to zoom to a range, and use **Back** or `Esc` (while paused) to undo. **Focus** squeezes every group but the one at the playhead, so that one gets the room; click a squeezed group to open it. When steps are too narrow for a chip, each pixel column is drawn as a density strip (brightness is how many steps share it, a red stub is the share that failed) instead of overpainted chips. Groups are only a way to read the recorded steps. A session counts as resumed at a recorded resume marker, or after an hour with no records.
- **Story dialogue.** The kickoff request and each later request are said by a profile cutout; the Copilot cutout says about one sentence quoted verbatim from its recorded messages (or `report_intent` text, when the log has it) at a few moments: its first reply to a request, right after a failure, before a retry, after an answered question, before the first edit in a new area, before a new kind of step, and its last message. Lines are rate-limited and deduplicated, end at the next request, line or recorded question, follow the playhead when you scrub, and are announced politely to screen readers. Reduced motion shows each line at once. Reasoning fields are never read, and nothing is paraphrased or generated.
- **Final changes.** Compare a repository's base and head, or its working tree, read-only. The review board groups changed files by area and the session by beat; selecting an area or beat focuses the board, lists its recorded steps and moves the timeline, and a changed file opens its diff with the recorded steps that name it. **Replay** swaps the board for the diorama. Island height is uniform and ranks nothing; a recorded test run is not coverage.
- **Architecture.** A static analysis of a repository drawn as a 2.5D paper map: imports, IPC channels, HTTP routes matched to the requests that call them, data and external services, and what Dockerfiles, Compose files and CI workflows build and run. Entry points and findings (import cycles, layer breaks, imports of files that are not there, large files, parts no test imports, files nothing imports, requests no route serves) come with the lines that back them. On crowded maps, **Folders** folds related parts into districts, hub badges mark parts many others depend on, and large connection sets stay hidden until you point at a part or choose **Show all**.
- **Pull requests.** Pin a GitHub pull request at one base and head commit and read it in Final changes and Architecture: a change brief from GitHub's file list, a heuristic reading route, and GitHub's own review threads, discussion comments and review summaries with who wrote them and whether each is open, resolved or outdated, pinned to the files and lines they belong to. Links in a discussion comment to a changed file are shown on that file as mentions, with their resolution marked unknown. Read-only; see [Review a GitHub pull request](#review-a-github-pull-request).
- **Paper materials.** Directory lanes are stepped cardstock platforms; the review board has paper grain, fluted cardboard edges, offset paper shadows and die-cut cutouts with small fixed tilts seeded by path, so every render is identical. Heights and tilts are decoration and encode nothing.
- **Light and dark.** Warm ivory and ink by day, warm charcoal and copper by night, with terracotta and copper as the only action colour and the paper itself staying ivory in both. **Display settings** (the sliders button in the top bar) → **Theme** offers System (the default, which follows your operating system), Light and Dark. Switching repaints the page, the timeline and the 3D scene in place, so the open session or pull request, the playhead and the selection stay where they were. The desktop app remembers the choice; a Copilot canvas does so for that launch only. See [DESIGN.md](DESIGN.md#themes).

## Keyboard

Press `?` in the app for this list and the definitions above.

| Where | Keys | Action |
| --- | --- | --- |
| Process | `Space` | Play or pause |
| | `←` `→` | Previous or next step (`Shift` moves five) |
| | `Home` `End` | First or last step |
| | `J` `K` | Previous or next notable step; with none left, the start or the end |
| | `F` | Follow Copilot with the camera |
| | `G` | Group the timeline: by prompt, session, agent or day, then off |
| | `C` | Collapse every timeline group except the one at the playhead |
| | `1` `2` `3` | Overview, Follow or Inspect camera |
| | `[` `]` | Slower or faster playback |
| | `E` | Show or hide raw evidence for the selected step |
| | `/` | Search |
| Timeline (focused) | `+` `−` `0` | Zoom in, zoom out, fit the whole session |
| | `↑` `↓` | Previous or next group |
| | `Esc` | Pause playback; when paused, undo the last zoom |
| | Click a group · drag the band · `Shift` + drag | Zoom to a group · zoom to a range · zoom to a range from the lanes |
| Dialogue | `Enter` `Space` | On a focused dialogue box, show the whole line (a click does the same) |
| Review board | `←` `→` `↑` `↓` | Move between areas |
| | `Enter` `Space` | Select the focused area |
| | `Esc` | Let go of the selected area or beat |
| | `+` `−` `0` | Zoom in, zoom out, fit the whole board |
| Architecture | `←` `→` `↑` `↓` | Move between parts |
| | `Enter` `Space` | Select the focused part |
| | `Esc` | Clear the selection |
| | `+` `−` `0` | Zoom in, zoom out, fit the whole map; drag, scroll and double-click do the same with a pointer |
| Pull request feedback | `↑` `↓` `Page Up` `Page Down` `Home` `End` | Move through the list of threads, discussion comments or review summaries |
| | `Enter` `Space` | Open the focused item with its full discussion; **Back to the list** returns |
| Changed files | `↑` `↓` `Page Up` `Page Down` `Home` `End` | Select another file and open its diff (in a pull request, with the pins on its lines) |

## Privacy and safety

TRACE reads logs and repositories without changing them or executing commands found in a log.

- Filesystem access, session discovery, parsing, evidence reads and Git operations stay in Electron's main process. The renderer receives opaque handles and a narrow preload bridge, not arbitrary filesystem access.
- Imported content is displayed as inert text. Reasoning/thinking field values are withheld from imported and raw evidence views; their field names may remain visible in sanitized evidence. Secret-looking values are masked.
- The renderer has no network access. The only page permission is sanitized clipboard writing.
- Reading a pull request is the one thing that reaches the network. It happens in the main process (the extension process in the canvas) through the `gh` you are signed in with, and it is read-only by construction: a fixed set of GraphQL queries and REST `GET` requests, with no mutation, no request body, and no `gh pr comment`, `review` or `merge`. TRACE sends only the repository, pull request number, commit ids, file paths and GitHub's own ids and paging cursors that it is asking about, each validated before anything runs; it never sends your session, its files or the contents of your clone. `gh` runs without a shell, with a scrubbed environment and time and size limits, and its error text is shown with your home folder abbreviated. Only `github.com`, `*.ghe.com` and hosts listed in `TRACE_GITHUB_HOSTS` are accepted. Comment text is shown as inert text: never run, rendered as markup or turned into links. The links beside it are GitHub's own record URLs, shown only when they are plain `https` addresses without credentials, and the desktop app opens one only on an accepted GitHub host. A revision is held in memory only (four at a time) and never written to disk.
- In the Copilot canvas, the extension process takes the main process's place. It listens on `127.0.0.1` only, on a random port, under an unguessable per-panel path. It answers only requests addressed to that loopback host, refuses API calls from another origin or not sent as JSON, and serves the page with a policy that allows connections to its own origin only. The page never sends a file path: it names sessions by id, and logs or repositories Copilot named by path through references that only that panel can use.
- Conversations share limits through a folder only the user can open (`0700`). A process must present the folder's secret (`0600`) before the coordinating process answers it. The socket carries log paths to parse, the parsed session for a path the asking process named itself, analysis permits, opaque view names and counts. It never carries panel references, evidence, repositories or which logs other conversations have open. The coordinating process checks the file again on every request, so a removed or changed log is never served from the cache.
- Git is invoked without a shell and through a read-only command allowlist. Hooks, external diff, pager, fsmonitor, protocol-ext and configured content filters are neutralized or disabled; worktree inspection fails closed if filter configuration cannot be handled safely. Lazy fetching of missing objects is disabled, so a partial clone never reaches for the network.
- Architecture reads a repository through the same guarded service: it lists files with `ls-files`/`ls-tree` and reads blobs with `cat-file`, or reads the working tree through the guarded file reader, and runs the analysis in a worker thread with a time limit. It never runs a build, a script, a package manager or any code from the repository, and it does not use the network.

Git inspection has practical limits: a time-of-check/time-of-use window remains between filter scanning and a Git command; submodule-only changes are ignored; LFS-style filtered files may appear modified against pointers; and reading a submodule path as file content is unsupported. Ref lists are capped at 300.

## Support

The app has been exercised on **macOS arm64**. Windows is untested; no Linux compatibility claim is made here. Import is best-effort as Copilot's event format changes. If 3D rendering is unavailable, the same steps are available in **List**.

For an import or display problem, [open a project issue](https://github.com/JinLee794/copilot-trace/issues) with your OS, Node version, steps to reproduce, and whether it happens in the fictional demo. For import issues, share counts or event type names from the import report, not a private log. Prompts, paths, command output and screenshots can still contain sensitive information.

## Development

```sh
npm run typecheck
npm test
npm run e2e
```

The e2e suite builds and launches the real Electron app, then exercises playback, search, filters, evidence, the story dialogue, the review board, Git comparisons, Architecture, read-only behavior, the Light, Dark and System themes, layout sizes and renderer boundaries. It uses committed synthetic data and throw-away repositories; it does not read a real Copilot log.

`tests/theme.test.ts` guards the two themes: the canvas and 3D palette in `src/renderer/src/scene/theme.ts` must equal the CSS tokens in `base.css`, text, focus rings and field edges must keep their contrast floors on every surface (chip text as painted on the timeline), and no purple may come back.

The pull request tests (`tests/pr-*.test.ts`, `tests/github.test.ts`) use only invented data, labelled as such in `tests/prFixtures.ts` and `tests/pr-mentions.test.ts`: the repository is `acme-synthetic/widgets`, and no real review comment is reproduced. They cover pagination, a capped 3,000-file list, a pull request that moves while it is being read, outdated and other-revision anchors, reply chains, the Copilot, bot and human distinctions, links in discussion comments to changed files (including links that must stay unplaced), and a pull request whose head lives in a fork (every read goes through the base repository, and a fixture that cannot serve it fails explicitly). `tests/fixtures/fake-gh.mjs` is a stand-in `gh` that records what it is asked, so `tests/github.test.ts` can assert that nothing but read-only requests is ever sent. `tests/pr-live.test.ts` reads real public pull requests and is skipped unless `TRACE_LIVE_GITHUB=1` is set; it needs a signed-in `gh` and is read-only as well. Its checks include a scanner comment on one pull request (whose two file links must be found as mentions) and a fork pull request on a public repository (whose head files must load).

Regenerate the screenshots and the tour from the real app on the fictional demo. Both build first, point session discovery at an empty temporary folder, and check the window text for the home directory and user name before every capture:

```sh
npm run screenshots   # docs/screenshots/*.png, light theme
npm run record:tour   # docs/media/trace-tour.mp4 and trace-tour-preview.gif, light theme
node scripts/media.mjs screenshots --theme dark --out /tmp/trace-dark   # the same shots in the dark theme (build first with npx electron-vite build)
```

The tour needs ffmpeg with libx264 (set `FFMPEG` to its path if it is not on `PATH`). The script emulates the system appearance, so the app's own Theme setting stays on System and the result does not depend on your computer.

Benchmark the streaming importer with a local log:

```sh
TRACE_BENCH_FILE="$HOME/.copilot/session-state/<session-id>/events.jsonl" npm run bench:import
```

Add `TRACE_BENCH_DUMP=1` to print per-step titles. Benchmark output can contain text from the chosen log; keep it private.

`TRACE_SESSION_ROOT`, `TRACE_E2E_FILE` and `TRACE_E2E_REPO` are test/automation overrides read by Electron's main process. They are not renderer inputs or general application settings. The e2e and media scripts set them to temporary synthetic data. The canvas server also honours `TRACE_SESSION_ROOT`. `TRACE_GITHUB_HOSTS` (hosts, separated by spaces or commas, for GitHub Enterprise Server) and `TRACE_GH_BIN` (an absolute path to the `gh` executable) are read by the main process and the canvas server when a pull request is opened; `gh` is otherwise found on `PATH`.

The Copilot canvas is built separately from the desktop app with `npm run build:canvas` ([vite.canvas.config.ts](vite.canvas.config.ts)): the unchanged renderer with an HTTP bridge (`src/canvas/web`) goes to `out/canvas/web`, and the loopback server (`src/canvas/server`) with the desktop app's parse and analysis workers goes to `out/canvas/server`. The server bundle imports only Node built-ins, which is what lets [`scripts/install-canvas.mjs`](scripts/install-canvas.mjs) (`npm run install:canvas`) copy it into a self-contained user extension. `npm test` covers the server, its limits and the extension, including a check that a built server parses in its worker and that its process exits with its connection, a check that an installed copy serves panels on its own and keeps its `artifacts/` folder, and a check with two independent extension processes: their simultaneous start, opens of the same and of different logs, the shared cache budget, the two-scene limit and its list fallback, a crash of the coordinating process, and a clean exit of both.

Design direction and history are in [DESIGN.md](DESIGN.md); product scope is in [PRODUCT.md](PRODUCT.md).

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

### Pull request limits

A pull request is a snapshot of what GitHub said at one moment, read through `gh`.

- **One revision, checked twice.** The file list is read page by page from GitHub's file endpoint, which reads the live pull request rather than fixed commits. TRACE checks the head and base before and after, retries once, and otherwise reports that the pull request changed while it was being read instead of mixing two revisions. After that, nothing on screen changes until you choose **Re-pin**.
- **GitHub's own ceilings.** GitHub lists at most 3,000 changed files for a pull request. A longer pull request opens with the first 3,000, says it is partial, and shows the total GitHub reports. The whole raw diff is never required: GitHub refuses it for very large pull requests, so each file's diff is read when you open it.
- **Counts GitHub doesn't give.** GitHub's pull request totals can differ from the sum over its file list, and it lists some files of a large pull request with no patch and zero counts (51 of the 135 files in one 135-file pull request that was checked). TRACE shows those as **no counts** (or **binary**) rather than as unchanged, and says when the totals differ. Why GitHub does this is inferred, not documented.
- **Feedback is paged.** Threads and comments load 30 at a time. Pins, board badges and counts reflect only what has loaded and say "N of M loaded"; a thread on a file outside the listed changes (for example beyond the 3,000-file cap) is counted but has nowhere to pin, and the board says so. A thread shows its first 100 replies; the rest is on GitHub. Text is cut at a fixed length and says so.
- **Anchors.** A thread GitHub marks outdated, or anchors to another commit, has no line on the pinned revision, so it is pinned to its file only, and its original revision is linked only when GitHub provides one. GitHub does not attach a discussion comment or review summary to a file, so TRACE places one only through a link inside it that it can verify (below), never from its wording.
- **Discussion mentions.** TRACE reads only explicit links: a blob permalink whose path is a changed file, or a commit-diff link whose `#diff-` hash is the SHA-256 of a changed path, in this pull request's own repository (or its head repository, for a fork). It matches the current name of a renamed file and its previous name (a link to the old name is flagged as such). A name that two changed files could share, a path in plain text, a table cell or a dashboard link, a branch, tree, compare or `Files changed` link, a link into another repository, a hash that matches nothing and the old MD5 diff anchors stay unplaced. A bad line number or a range whose two ends name different sides keeps the file and drops the line. Only the first 16,000 characters of a comment are scanned, a link over 800 characters is ignored, and at most 25 links are kept per comment (the rest are counted). TRACE never reads the commit a link names, never checks that the commit belongs to the pull request or that the line exists, and never draws a mention on a diff line, the gutter or the board: it says what the comment pointed at, with its resolution unknown. A mention appears only once its comment is loaded, so a file's mention list says how much of the discussion that is and offers **Load more**.
- **Authors and kinds.** Copilot is recognised only from GitHub's author record: a bot account with one of Copilot's logins. A Copilot comment made through another account, or a bot GitHub reports differently, is shown as what GitHub says it is. An account GitHub no longer returns is shown as unavailable.
- **Local clone.** The Architecture map and the import links in the change brief need a local clone that already holds the pinned head commit. TRACE never fetches into it, so a clone that lacks the commit gets no map and the brief says why. Everything else works without a clone.
- **Forks.** A pull request from a fork pins the same base and head commits. Every read (the file list, the merge base, file contents and diffs) goes through the pull request's base repository, which GitHub answers for a fork's head commit; the banner says which repository the head came from. This was checked with a deterministic fixture (a fixture that serves only the fork fails explicitly rather than falling back) and, read-only, on a real public fork pull request. A head commit that GitHub does not serve through the base repository is reported as not found; TRACE does not read it from anywhere else.
- **Not stored, not restored.** Revisions live in memory only, four at a time, and are not restored when the canvas page reloads.
- **Not covered.** TRACE doesn't write to GitHub, doesn't rate or summarise a pull request with a model, and doesn't compute risk, impact or approval scores. The change brief's counts are GitHub's; the reading route is a heuristic order.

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
