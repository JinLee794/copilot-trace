# TRACE product brief

> Inferred from the approved implementation brief; this is a product direction, not a claim of completed user research.

## Purpose

TRACE helps people understand what happened during a GitHub Copilot session by making its recorded, observable activity navigable. It is an unofficial desktop companion for local session logs, not a model monitor or a source of hidden reasoning.

## Primary job

When reviewing a long session, a person needs to move quickly between prompts, replies, tool activity, skill invocations, user-input waits, errors, retries and file changes; inspect the records behind a timeline step; and compare the final repository changes without inventing causal links. When they do not know the codebase the session worked in, they also need to see its shape: which parts feed which, how the front end reaches the back end, where it starts, what the infrastructure around it is, and where the session's files sit in that picture.

## Intended user

Developers and reviewers who want to inspect a Copilot session stored on their own computer, understand its sequence of observable actions, or connect recorded file activity with a read-only repository comparison.

## Product principles

1. **Evidence before inference.** Distinguish recorded facts from derived relationships and heuristics. Keep source references reachable.
2. **Local-first and read-only.** Session logs and repositories remain unchanged. The application does not send local content to a service.
3. **No hidden-thought reconstruction.** Show public messages and actions only. Never display reasoning fields or treat silence as evidence of thought.
4. **Review the work, not an invented score.** Surface actual base/head and working-tree changes; do not make unsupported claims about attribution, risk or validation. The architecture map follows the same rule: its findings are structural observations with the lines behind them, never a health or quality score.
5. **Make time and questions tangible.** Keep playback, seeking and recorded pauses synchronized across the scene, timeline and inspector.
6. **Keep the demo honest.** First launch uses visibly fictional data; synthetic examples are not presented as imported user history.

## Scope of this first version

- Electron desktop shell with a fictional first-launch demo and read-only local `events.jsonl` discovery/open flows.
- The same views as a GitHub Copilot app canvas, served read-only from a loopback-only local server, with sessions and repositories chosen in the panel or named by Copilot, and with parsing, memory and live 3D scenes bounded for all of a user's conversations together.
- Searchable, filterable, replayable process view with a 2.5D paper diorama, flat-list alternative, event inspector and sanitized evidence.
- A story dialogue that stages the session as paper theatre: the kickoff request and later requests in a dialogue box spoken by a profile cutout, and a few short Copilot lines quoted verbatim from its recorded public messages at heuristically chosen, labelled moments. No generated, summarised or paraphrased text, and nothing from reasoning fields.
- Read-only Git base/head and working-tree comparison for a selected repository, opening on a review board: changed areas as paper islands placed by the architecture map, changed files as cutouts by change kind, and the session as chronological beats with their recorded steps, before any single file's diff.
- A read-only **Architecture** map of the selected repository: a static analysis that shows which parts feed which, where the front end meets the back end, the entry points, how the infrastructure files fit around the code, and where the structure looks wrong. Crowded maps can fold into explorable folder districts and quiet dense connection sets until a person focuses a part. It can overlay what a session read, edited or failed on.
- A handmade paper material (grain, cardboard edges, die-cut cutouts, deterministic imperfections) that is decoration only: no height, tilt or offset encodes a value.
- Import diagnostics and recorded/derived/heuristic provenance labels.

## Not in scope

Cloud ingestion, an LLM summary layer or generated narration, execution of commands from a session, hidden chain-of-thought, write access to session logs or repositories, fabricated historical snapshots, and unsupported risk or coverage scores. For Architecture also: running, building or installing anything from the analyzed repository, runtime tracing, live infrastructure inspection, and quality, risk or "health" scores for a codebase.
