# TRACE design direction

## Surface and mode

TRACE is a desktop tool for operating on a session: scanning, replaying, filtering and inspecting evidence. Its interface prioritizes legibility and precise controls, with a distinctive illustrated scene rather than a generic analytics dashboard.

## Visual world

The central scene is a shallow 2.5D paper diorama. Each directory lane is a faded, sunken paper bed; upright file cards stand on separate layered lavender, cornflower and sage cardstock islands with die-cut corners and pale cut edges, stepped at slightly different heights like platforms. A short plank bridge joins only islands split from one nearby run of cards. Island height is a fixed decorative rhythm and must never encode severity, progress or performance; a fine route ribbon traces the event path; amber flags mark recorded questions. An original flat charcoal-and-cream goggles-faced avatar moves as the playhead. Keep forms cut-paper and softly shadowed: not metallic, glossy, photorealistic or rounded toy-like.

The shell is dark ink-navy, framing a warm ivory paper stage. The palette is defined in `src/renderer/src/styles/base.css`: ink `#0b0f1e`–`#252f58`, text `#e8eaf6`, lavender `#b9b4f5`, cornflower `#7f9cf5`, sage `#9cc5a1`, amber `#f2b84b`, coral `#ef7a6b`, ivory `#f6efdf` and paper `#fbf6ea`. Event-kind colors stay consistent across the timeline, lists and inspector.

## Information architecture

- **Process:** session controls and search above the filter bar; file/event navigation on the left; diorama or flat list at center; selected-step evidence inspector on the right; synchronized playback timeline below.
- **Final changes:** read-only repository base/head and working-tree comparisons, with explicit markers only where recorded steps name files.
- **Display settings:** camera mode, scene/list center view, motion preference and render statistics.

## Interaction and accessibility

Overview, Follow and Inspect camera modes use a controlled oblique orthographic view. Playback, scrubbing, event selection and the inspector stay synchronized. The avatar stops at recorded questions. Reduced motion snaps framing instead of following animated movement; the flat-list view is the non-spatial alternative. Keyboard controls complement visible buttons and native form controls; focus indicators and readable text remain part of the shell.

## Craft constraints

Keep the paper stage the visual focal point while preserving clear labels and useful evidence. Use the scene as a map of recorded chronology, not as an explanatory model of hidden reasoning. Do not imply that spatial distance is causal, that a quiet interval contains unobserved work, or that unrecorded repository changes were made by Copilot.
