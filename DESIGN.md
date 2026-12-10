# TRACE design direction

## Surface and mode

TRACE is a desktop tool for operating on a session: scanning, replaying, filtering and inspecting evidence. Its interface prioritizes legibility and precise controls, with a distinctive illustrated scene rather than a generic analytics dashboard.

## Visual world

The central scene is a shallow 2.5D paper diorama. Each directory lane is a faded, sunken paper bed; upright file cards stand on separate layered lavender, cornflower and sage cardstock islands with die-cut corners and pale cut edges, stepped at slightly different heights like platforms. A short plank bridge joins only islands split from one nearby run of cards. Island height is a fixed decorative rhythm and must never encode severity, progress or performance; a fine route ribbon traces the event path; amber flags mark recorded questions. An original flat charcoal-and-cream goggles-faced avatar moves as the playhead. Keep forms cut-paper and softly shadowed: not metallic, glossy, photorealistic or rounded toy-like.

The shell is dark ink-navy, framing a warm ivory paper stage. The palette is defined in `src/renderer/src/styles/base.css`: ink `#0b0f1e`–`#252f58`, text `#e8eaf6`, lavender `#b9b4f5`, cornflower `#7f9cf5`, sage `#9cc5a1`, amber `#f2b84b`, coral `#ef7a6b`, ivory `#f6efdf` and paper `#fbf6ea`. Event-kind colors stay consistent across the timeline, lists and inspector.

## Information architecture

- **Process:** session controls and search above the filter bar; file/event navigation on the left; diorama or flat list at center; selected-step evidence inspector on the right; synchronized playback timeline below.
- **Final changes:** read-only repository base/head and working-tree comparisons, with explicit markers only where recorded steps name files. The centre opens on the review board (Board/Replay switch); the right panel is a review summary that becomes area or beat detail, and the diff of a changed file is one step deeper with Back to review.

## The review board

The board answers "what changed, and how did the session get there" before any diff is read. It reuses the architecture map's analysis and island placement for the compared head, drawn as flat cardstock islands of uniform height in the same tier colours, so the Architecture tab and the board read as one world. Parts nothing touched stay muted; place-card labels sit below each island. Changed files stand as upright cutouts whose silhouette carries the change kind (folded corner modified, plain added with +, dashed deleted, tabbed renamed) so colour is never the only cue. The session is grouped into chronological beats (`src/core/review.ts`), shown as a chip strip by request and, for the selected chapter, as a dashed numbered route between islands with the flat avatar on the current beat. The route encodes order only, never cause or dependency. The summary keeps Git facts and session associations apart, states when no check was recorded after the last edit, and never shows a score, risk or intent. Board layout is pure (`src/core/reviewBoard.ts`) and the board is SVG, so it costs nothing while idle.
- **Architecture:** the same three-column shell. Left: the source to read, a count of what was read, and Parts, Findings and Entries lists that the top-bar search filters. Center: the architecture map on the ivory stage, with lens, tilt, test and zoom controls above it. Right: an overview (findings, seams between parts, what each tier means) that becomes an inspector for the selected part, connection, finding, entry point or seam, with the lines of code that back each claim. The playback transport and the three.js stage are not mounted on this tab.
- **Display settings:** camera mode, scene/list center view, motion preference and render statistics.

## The architecture map

The map uses the diorama's paper language, not a diagram toolkit's. Tiers are flat cardstock slabs in an oblique cabinet projection (x shifts with depth, y rises with it), stacked from the interface at the front to infrastructure at the back so a request can be read as travelling away from the viewer. Parts are extruded paper blocks: width follows the file count and height follows lines of code, so a large part looks large. Each tier has its own cardstock family, defined as `--top`, `--front` and `--side` custom properties under `[data-tier]` in `src/renderer/src/styles/map.css`: interface lavender `#e6e3fb`/`#c9c4f4`/`#a49cea`, bridge cornflower `#d3defc`/`#b3c6f8`/`#8aa5ee`, services sage `#dcedde`/`#bddcc1`/`#98c09f`, shared core straw `#f4ebd0`/`#e6d8b0`/`#c9b88a`, data and external amber `#fde8bb`/`#f6d28d`/`#dcb35f`, infrastructure slate `#d8deec`/`#bcc6dc`/`#97a4c4` and tests and tooling grey `#e8e9f2`/`#d4d6e6`/`#b0b3cc`. Dashed outlines mark things the repository only refers to (external services), so a dashed block is never mistaken for code the repository contains.

Connections keep one color and dash per kind, and every kind is also named in the legend and the connection inspector, so color is never the only cue. Coral pins count findings on a part and a play-triangle pin marks an entry point. Labels sit on the blocks; edge labels appear on hover, selection or focus, and for every connection in the Request flow lens when it has 14 or fewer, to keep a dense map calm. Block text keeps a minimum on-screen size when the whole map is fitted into a narrow stage (it grows by up to 30 percent and long names are shortened to match); zooming restores full names. Tall is the default tilt because the stage is nearly square; Flat and Balanced remain available.

The same honesty rules as the diorama apply. Distance on the map means nothing by itself, only tier order and drawn connections carry meaning. Every fact in the inspector carries a pill: **Derived** for anything read from the code by a fixed rule, **Heuristic** for the tier a part is placed in and for runtime guesses, and **Recorded** only for session activity. Heuristic claims state their reasons ("folder name `cache` suggests data"). A finding is worded as something to check, never as a defect, a grade or a score, and a lower-confidence tier is never used to accuse a layer break. The fictional demo repository is labelled like the demo session.

## Interaction and accessibility

Overview, Follow and Inspect camera modes use a controlled oblique orthographic view. Playback, scrubbing, event selection and the inspector stay synchronized. The avatar stops at recorded questions. Reduced motion snaps framing instead of following animated movement; the flat-list view is the non-spatial alternative. Keyboard controls complement visible buttons and native form controls; focus indicators and readable text remain part of the shell.

The architecture map is an SVG, so it is real text and focusable elements, not pixels. Every block is a button in one tab stop (roving tabindex): arrow keys move to the nearest block in that direction, Enter or Space selects, Escape clears, `+`, `-` and `0` zoom and fit, and the wheel, drag and double-click do the same with a pointer. Each block has an accessible name with its tier, size and finding count, and the Parts, Findings and Entries lists on the left are the non-spatial alternative to the scene. The map never relies on motion, and reduced motion removes its transitions. Selection and focus are drawn with an outline and a raised top face, not color alone.

## Craft constraints

Keep the paper stage the visual focal point while preserving clear labels and useful evidence. Use the scene as a map of recorded chronology, not as an explanatory model of hidden reasoning. Do not imply that spatial distance is causal, that a quiet interval contains unobserved work, or that unrecorded repository changes were made by Copilot.
