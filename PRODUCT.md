# TRACE product brief

> Inferred from the approved implementation brief; this is a product direction, not a claim of completed user research.

## Purpose

TRACE helps people understand what happened during a GitHub Copilot session by making its recorded, observable activity navigable. It is an unofficial desktop companion for local session logs, not a model monitor or a source of hidden reasoning. It can also read a GitHub pull request, read-only, so that a person can review one that is too large to read file by file: what changed, what reviewers have already said about it, and where to start.

## Primary job

When reviewing a long session, a person needs to move quickly between prompts, replies, tool activity, skill invocations, user-input waits, errors, retries and file changes; inspect the records behind a timeline step; and compare the final repository changes without inventing causal links. When they do not know the codebase the session worked in, they also need to see its shape: which parts feed which, how the front end reaches the back end, where it starts, what the infrastructure around it is, and where the session's files sit in that picture.

When reviewing a large pull request, a person needs the same view of the change itself, at one fixed base and head: the files by kind of change, the review feedback GitHub already holds (threads, replies, discussion and review summaries, by whom, open or resolved, current or outdated) placed on the files and lines it belongs to, and a suggested order to read in, without the pull request being flattened into a score or a summary nobody wrote.

## Intended user

Developers and reviewers who want to inspect a Copilot session stored on their own computer, understand its sequence of observable actions, or connect recorded file activity with a read-only repository comparison; and reviewers who want to read a GitHub pull request, including a large one, with its existing review feedback, from a signed-in GitHub CLI.

## Product principles

1. **Evidence before inference.** Distinguish recorded facts from derived relationships and heuristics. Keep source references reachable.
2. **Local-first and read-only.** Session logs and repositories remain unchanged. The application does not send local content to a service. Reading a pull request is the one network use: read-only requests through the person's own `gh` that carry only the identifiers of what is being read. Nothing is ever written to GitHub.
3. **No hidden-thought reconstruction.** Show public messages and actions only. Never display reasoning fields or treat silence as evidence of thought.
4. **Review the work, not an invented score.** Surface actual base/head and working-tree changes; do not make unsupported claims about attribution, risk or validation. The architecture map follows the same rule: its findings are structural observations with the lines behind them, never a health or quality score. A pull request follows it too: counts are GitHub's, authors and their kind are GitHub's author records (Copilot is never inferred from wording), a review comment is a claim or a question by its author and never a confirmed defect, and a comment is placed on a file only where GitHub attached it there, or, for a pull-request-level comment, by an explicit link TRACE can match to a changed file, which is shown as a mention with its resolution unknown and never as a thread or a line.
5. **Make time and questions tangible.** Keep playback, seeking and recorded pauses synchronized across the scene, timeline and inspector.
6. **Keep the demo honest.** First launch uses visibly fictional data; synthetic examples are not presented as imported user history.
7. **Pin one revision, and say what is partial.** A pull request is read at one base and head for everything on screen. A list GitHub capped, feedback not yet loaded, a count GitHub did not give or a comment outside the changed files is stated, never presented as the whole.

## Scope of this first version

- Electron desktop shell with a fictional first-launch demo and read-only local `events.jsonl` discovery/open flows.
- The same views as a GitHub Copilot app canvas, served read-only from a loopback-only local server, with sessions and repositories chosen in the panel or named by Copilot, and with parsing, memory and live 3D scenes bounded for all of a user's conversations together.
- Searchable, filterable, replayable process view with a 2.5D paper diorama, flat-list alternative, event inspector and sanitized evidence.
- A story dialogue that stages the session as paper theatre: the kickoff request and later requests in a dialogue box spoken by a profile cutout, and a few short Copilot lines quoted verbatim from its recorded public messages at heuristically chosen, labelled moments. No generated, summarised or paraphrased text, and nothing from reasoning fields.
- Read-only Git base/head and working-tree comparison for a selected repository, opening on a review board: changed areas as paper islands placed by the architecture map, changed files as cutouts by change kind, and the session as chronological beats with their recorded steps, before any single file's diff.
- A read-only **Architecture** map of the selected repository: a static analysis that shows which parts feed which, where the front end meets the back end, the entry points, how the infrastructure files fit around the code, and where the structure looks wrong. Crowded maps can fold into explorable folder districts and quiet dense connection sets until a person focuses a part. It can overlay what a session read, edited or failed on.
- A handmade paper material (grain, cardboard edges, die-cut cutouts, deterministic imperfections) that is decoration only: no height, tilt or offset encodes a value.
- Light and dark themes in one warm paper palette (ivory, ink and terracotta by day; charcoal and copper by night; no purple), chosen under Display settings as System, Light or Dark and applied in place, without losing the open session or pull request.
- Import diagnostics and recorded/derived/heuristic provenance labels.
- Read-only review of a **GitHub pull request**, opened from its repository and number (or URL) through the user's signed-in GitHub CLI: one immutable base/head pair shared by Final changes and Architecture, shown apart from any local session; a change brief of GitHub's own counts with a derived import-link summary and a heuristic reading route; and GitHub's inline review threads with reply chains, discussion comments and review summaries, with author, Copilot/bot/human kind, open/resolved and current/outdated state taken from GitHub's records, pinned on the files, board and diff where GitHub anchored them, with a keyboard list as the non-spatial alternative. Explicit links in discussion comments to changed files (blob permalinks and commit-diff links) appear on those files as mentions of unknown resolution, apart from threads. Loading is paged and bounded for very large pull requests, and anything partial is stated.

## Not in scope

Cloud ingestion, an LLM summary layer or generated narration, execution of commands from a session, hidden chain-of-thought, write access to session logs or repositories, fabricated historical snapshots, and unsupported risk or coverage scores. For Architecture also: running, building or installing anything from the analyzed repository, runtime tracing, live infrastructure inspection, and quality, risk or "health" scores for a codebase. For pull requests also: anything that writes to GitHub (posting, replying, resolving, approving, creating or changing a pull request), fetching into or changing a local clone, a model-written summary or inferred intent for a pull request, and risk, impact or approval scores.
