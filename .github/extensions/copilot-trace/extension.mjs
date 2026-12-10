// Extension: copilot-trace
// TRACE as a Copilot canvas: inspect local Copilot session logs read-only as a paper diorama, a review board of the
// final changes and an architecture map.
//
// extension.json declares the canvas and its actions, so Copilot lists the canvas without starting this process; the
// process starts when a TRACE canvas is first opened. The canvas is registered from that same declaration so the two
// cannot drift apart. This file is wiring only: provider.mjs holds the handlers, and the server itself is the built
// bundle in out/canvas/ (`npm run build:canvas`), imported on the first open. `npm run install:canvas` copies these
// files with the bundle (as ./canvas) to $COPILOT_HOME/extensions/copilot-trace, for every repository.
//
// stdout carries JSON-RPC: never write to it. Diagnostics go to stderr, which lands in the extension log.

import { CanvasError, createCanvas, joinSession } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };
import { createTraceProvider } from "./provider.mjs";

const provider = createTraceProvider({
    toError: (code, message) => new CanvasError(code, message),
    log: (message) => process.stderr.write(`${message}\n`),
});

const definitions = manifest.canvases.map((declaration) =>
    createCanvas({
        ...declaration,
        actions: declaration.actions?.map((action) => ({ ...action, handler: provider.actions[action.name] })),
        open: (ctx) => provider.open(ctx),
        onClose: (ctx) => provider.onClose(ctx),
    })
);

// The engine's server, sockets, timers and workers never keep this process alive, so it ends with its connection to
// Copilot. Stopping explicitly as well frees workers and ports at once rather than at exit.
let stopping = false;
function stop() {
    if (stopping) return;
    stopping = true;
    provider.shutdown().catch(() => {});
}
process.stdin.once("end", stop);
process.stdin.once("close", stop);
process.once("SIGTERM", () => {
    stop();
    process.exit(0);
});

await joinSession({ canvases: { definitions } });
