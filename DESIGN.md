# TRACE design direction

## Surface and mode

TRACE is a desktop tool for operating on a session: scanning, replaying, filtering and inspecting evidence. Its interface prioritizes legibility and precise controls, with a distinctive illustrated scene rather than a generic analytics dashboard.

## Visual world

The central scene is a shallow 2.5D paper diorama. Each directory lane is a faded, sunken paper bed; upright file cards stand on separate layered lavender, cornflower and sage cardstock islands with die-cut corners and pale cut edges, stepped at slightly different heights like platforms. A short plank bridge joins only islands split from one nearby run of cards. Island height is a fixed decorative rhythm and must never encode severity, progress or performance; a fine route ribbon traces the event path; amber flags mark recorded questions. An original flat charcoal-and-cream goggles-faced avatar moves as the playhead. Keep forms cut-paper and softly shadowed: not metallic, glossy, photorealistic or rounded toy-like.

The shell is dark ink-navy, framing a warm ivory paper stage. The palette is defined in `src/renderer/src/styles/base.css`: ink `#0b0f1e`–`#252f58`, text `#e8eaf6`, lavender `#b9b4f5`, cornflower `#7f9cf5`, sage `#9cc5a1`, amber `#f2b84b`, coral `#ef7a6b`, ivory `#f6efdf` and paper `#fbf6ea`. Event-kind colors stay consistent across the timeline, lists and inspector.

## Information architecture

- **Process:** session controls and search above the filter bar; file/event navigation on the left; diorama or flat list at center, with the story dialogue at the stage's lower left; selected-step evidence inspector on the right; synchronized playback timeline below.
- **Final changes:** read-only repository base/head and working-tree comparisons, with explicit markers only where recorded steps name files. The centre opens on the review board (Board/Replay switch), with the kickoff request as its opening line and the beat strip along its bottom; the right panel is a review summary that becomes area or beat detail, and the diff of a changed file is one step deeper with Back to review.
- **Architecture:** the same three-column shell. Left: the source to read, a count of what was read, and Parts, Findings and Entries lists that the top-bar search filters. Center: the architecture map on the ivory stage, with lens, tilt, test and zoom controls above it. Right: an overview (findings, seams between parts, what each tier means) that becomes an inspector for the selected part, connection, finding, entry point or seam, with the lines of code that back each claim. The playback transport and the three.js stage are not mounted on this tab.
- **Display settings:** camera mode, scene/list center view, motion preference, pause at dialogue and render statistics.
- **Help sheet (`?`):** keyboard shortcuts for Process, the timeline, the dialogue, the review board and Architecture, and the Recorded/Derived/Heuristic definitions.

## The review board

The board answers "what changed, and how did the session get there" before any diff is read. It reuses the architecture map's analysis and island placement for the compared head, drawn as flat cardstock islands of uniform height in the same tier colours, so the Architecture tab and the board read as one world. Parts nothing touched stay muted; place-card labels sit below each island. Changed files stand as upright cutouts whose silhouette carries the change kind (folded corner modified, plain added with +, dashed deleted, tabbed renamed) so colour is never the only cue. The session is grouped into chronological beats (`src/core/review.ts`), shown as a chip strip by request and, for the selected chapter, as a dashed numbered route between islands with the flat avatar on the current beat. The route encodes order only, never cause or dependency. The summary keeps Git facts and session associations apart, states when no check was recorded after the last edit, and never shows a score, risk or intent. Board layout is pure (`src/core/reviewBoard.ts`) and the board is SVG, so it costs nothing while idle.

The board is drawn as handmade paper craft: a fine grain on island tops, fluted corrugated cardboard on the front and side edges under a thin laminated liner, a hard offset paper shadow under each island, slightly hand-cut corners, and cutouts with a white die-cut margin, their own offset shadow and a small fixed tilt. Every imperfection is seeded by the island key or file path, so it is identical on every render. The material is two shared SVG patterns (`rv-grain`, `rv-flute`) and plain shapes, with no filters, so its cost grows only linearly with what is drawn. Texture never sits under text: labels stand on the table in front of the islands, and the only in-island text (`+N more`) carries an ivory halo. Height still means nothing. The Replay diorama and the Architecture map keep their own materials for now.

## The architecture map

The map uses the diorama's paper language, not a diagram toolkit's. Tiers are flat cardstock slabs in an oblique cabinet projection (x shifts with depth, y rises with it), stacked from the interface at the front to infrastructure at the back so a request can be read as travelling away from the viewer. Parts are extruded paper blocks: width follows the file count and height follows lines of code, so a large part looks large. Each tier has its own cardstock family, defined as `--top`, `--front` and `--side` custom properties under `[data-tier]` in `src/renderer/src/styles/map.css`: interface lavender `#e6e3fb`/`#c9c4f4`/`#a49cea`, bridge cornflower `#d3defc`/`#b3c6f8`/`#8aa5ee`, services sage `#dcedde`/`#bddcc1`/`#98c09f`, shared core straw `#f4ebd0`/`#e6d8b0`/`#c9b88a`, data and external amber `#fde8bb`/`#f6d28d`/`#dcb35f`, infrastructure slate `#d8deec`/`#bcc6dc`/`#97a4c4` and tests and tooling grey `#e8e9f2`/`#d4d6e6`/`#b0b3cc`. Dashed outlines mark things the repository only refers to (external services), so a dashed block is never mistaken for code the repository contains.

Connections keep one color and dash per kind, and every kind is also named in the legend and the connection inspector, so color is never the only cue. Coral pins count findings on a part and a play-triangle pin marks an entry point. Labels sit on the blocks; edge labels appear on hover, selection or focus, and for every connection in the Request flow lens when it has 14 or fewer. Above 30 connections, the map draws only connections relevant to the current focus until the person chooses **Show all**. Hub badges mark parts with at least 10 dependents without drawing every edge. When a map is crowded, folder districts fold related parts into one block; districts can be opened independently, with their members clustered and outlined on their tier. Block heights grow slowly with lines of code, and rows leave enough space for tall blocks to avoid obscuring the row behind. Block text keeps a minimum on-screen size when the whole map is fitted into a narrow stage (it grows by up to 30 percent and long names are shortened to match); zooming restores full names. Tall is the default tilt because the stage is nearly square; Flat and Balanced remain available.

The same honesty rules as the diorama apply. Distance on the map means nothing by itself, only tier order and drawn connections carry meaning. Every fact in the inspector carries a pill: **Derived** for anything read from the code by a fixed rule, **Heuristic** for the tier a part is placed in and for runtime guesses, and **Recorded** only for session activity. Heuristic claims state their reasons ("folder name `cache` suggests data"). A finding is worded as something to check, never as a defect, a grade or a score, and a lower-confidence tier is never used to accuse a layer break. The fictional demo repository is labelled like the demo session.

## Story dialogue

The replay is staged like a paper puppet theatre. A flat, original head-profile cutout on a craft stick stands at the left edge of the stage and says the request that started the session; the flat Copilot cutout says later lines. The box is an ivory card with a die-cut white margin, a hard offset paper shadow, a small fixed tilt per speaker and a folded tag that names the speaker ("You asked", "Copilot said", "Another session sent") and the time. Text is real DOM text: selectable, typed out at about 60 characters a second (faster with playback speed), shown whole on click, Enter or Space, shown at once with reduced motion, and announced through one polite live region. A typed line is not typed again when the playhead returns to it.

Truth rules: Copilot's words are verbatim excerpts of its recorded public output (assistant messages, `report_intent` text), about one sentence, cut at a word and never inside one. Reasoning fields are never read, and nothing is generated, summarised or paraphrased. Which messages get a box is a fixed, rate-limited rule (`src/core/dialogue.ts`), labelled **Heuristic moment** with the rule that picked it; requests are labelled **Recorded**. No public message means no box. A line stays up for a few work steps and ends at the next request, the next line or a recorded question, so a question always has the stage to itself. On the review board the box sits in a strip reserved below the islands, at most two lines, and picking a beat shows that beat's line. **Pause at dialogue** defaults to Follow, where the camera is already following the story, and never blocks scrubbing or the controls.

## Zooming the timeline

A long session is bursts of work separated by long silences, so the timeline's axis is by order, not clock time, and a silence over 30 seconds is a break marker. Past a few thousand steps no chip fits, so steps narrower than 3 pixels are counted per pixel column and drawn as a strip: brightness is how many steps share the column (relative to the busiest column in that lane), the colour is the kind most of them have, and a coral stub from the bottom edge is as tall as the share that failed, so a few failures among thousands do not paint every column. A recorded question stays full height. Breaks too thin to see are left out.

**Group by** adds a band between the ruler and the lanes: prompts (a group starts at each user message), sessions (at a recorded resume, or after an hour with no records, judged over the whole log so a filter never adds or removes a boundary), agents (a run of one sub-agent, or the main agent) and days (local calendar days). A recorded gap never starts a group. Blocks carry their label when it fits; a coral dot or underline says a group had failures and an amber diamond that it asked a question. Hovering a block shows its label, when it starts, step count, duration and failures. **Focus** collapses every group except the one at the playhead to a fixed width, keeping each step's share of its group, and the focused group is reframed whenever the playhead enters another one. A group is a reading aid over the same recorded steps; it adds no facts.

Previous views are kept as fractional step positions, so Back still works after Focus or a grouping change reshapes the axis. The band is not a second control surface for the keyboard: with the timeline focused, `↑` and `↓` move the playhead to the previous or next group.

## Interaction and accessibility

Overview, Follow and Inspect camera modes use a controlled oblique orthographic view. Playback, scrubbing, event selection and the inspector stay synchronized. The avatar stops at recorded questions. Reduced motion snaps framing instead of following animated movement; the flat-list view is the non-spatial alternative. Keyboard controls complement visible buttons and native form controls; focus indicators and readable text remain part of the shell.

The architecture map is an SVG, so it is real text and focusable elements, not pixels. Every block is a button in one tab stop (roving tabindex): arrow keys move to the nearest block in that direction, Enter or Space selects, Escape clears, `+`, `-` and `0` zoom and fit, and the wheel, drag and double-click do the same with a pointer. Each block has an accessible name with its tier, size and finding count, and the Parts, Findings and Entries lists on the left are the non-spatial alternative to the scene. The map never relies on motion, and reduced motion removes its transitions. Selection and focus are drawn with an outline and a raised top face, not color alone.

## Craft constraints

Keep the paper stage the visual focal point while preserving clear labels and useful evidence. Use the scene as a map of recorded chronology, not as an explanatory model of hidden reasoning. Do not imply that spatial distance is causal, that a quiet interval contains unobserved work, or that unrecorded repository changes were made by Copilot.

## Screenshots and tour

The README's screenshots (`docs/screenshots/`) and tour (`docs/media/`) are captured from the real Electron app on the fictional demo by `scripts/media.mjs` (`npm run screenshots`, `npm run record:tour`) at 1480 × 920. Regenerate them whenever the UI they show changes, rather than editing images by hand. The tour's pointer and captions are an overlay drawn by the script for the recording only; they are not part of the app.

## Design history

Earlier looks, kept for comparison and not current:

- `docs/history/process-before-platforms.png`: the diorama with continuous directory lanes, before the stepped paper platform islands.
- `docs/history/final-changes-before-board.png`: Final changes as a per-file replay, before the review board.
- `docs/history/review-board-before-paper.png`: the review board before its paper material (grain, fluted cardboard edges, die-cut cutouts), and before the story dialogue.
