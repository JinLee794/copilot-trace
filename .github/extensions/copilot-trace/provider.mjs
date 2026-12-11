// SDK-free provider logic for the TRACE canvas, so it can be tested without the Copilot runtime. extension.mjs adds
// the SDK wiring. Nothing heavy happens at import time: the built canvas server is imported on the first open, and the
// one engine it creates is shared by every panel this extension process serves.
import { access } from "node:fs/promises";
import { fileURLToPath } from "node:url";

// In the repository the built canvas is in out/canvas; an installed copy (`npm run install:canvas`) carries its own in
// ./canvas. Each looks only in its own place.
const IN_REPOSITORY = /[\\/]\.github[\\/]extensions[\\/][^\\/]+[\\/]?$/.test(fileURLToPath(new URL("./", import.meta.url)));
const DEFAULT_SERVER = IN_REPOSITORY
    ? new URL("../../../out/canvas/server/index.mjs", import.meta.url)
    : new URL("./canvas/server/index.mjs", import.meta.url);
const MAX_LIST = 50;

function iso(ms) {
    return typeof ms === "number" && Number.isFinite(ms) ? new Date(ms).toISOString() : undefined;
}

function compact(value) {
    return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined && v !== null));
}

/**
 * @param {object} options
 * @param {(code: string, message: string) => Error} options.toError  Builds the error the runtime reports (CanvasError).
 * @param {URL} [options.serverUrl]  The built server module (out/canvas/server/index.mjs, or canvas/server/index.mjs in an installed copy).
 * @param {(serverUrl: URL) => Promise<{ createEngine: (o: object) => any }>} [options.importServer]
 * @param {(message: string) => void} [options.log]
 */
export function createTraceProvider(options) {
    const { toError, log } = options;
    const serverUrl = options.serverUrl ?? DEFAULT_SERVER;
    const importServer = options.importServer ?? ((url) => import(url.href));
    let enginePromise = null;
    let engine = null;

    const fail = (error) => {
        if (error && typeof error === "object" && typeof error.code === "string" && error.name !== "CanvasError") {
            return toError(error.code, error.message);
        }
        return error;
    };

    async function loadEngine() {
        if (engine) return engine;
        if (!enginePromise) {
            enginePromise = (async () => {
                const webIndex = new URL("../web/index.html", serverUrl);
                try {
                    await access(fileURLToPath(serverUrl));
                    await access(fileURLToPath(webIndex));
                } catch {
                    throw toError(
                        "not_built",
                        IN_REPOSITORY || options.serverUrl
                            ? "The TRACE canvas is not built. Run `npm ci && npm run build:canvas` in the copilot-trace repository, then open the canvas again."
                            : "This TRACE canvas install is incomplete. Run `npm ci && npm run install:canvas` in the copilot-trace repository, reload extensions, then open the canvas again."
                    );
                }
                const module = await importServer(serverUrl);
                engine = module.createEngine({ log });
                return engine;
            })();
            enginePromise.catch(() => {
                enginePromise = null;
            });
        }
        return enginePromise;
    }

    async function withPanel(ctx, run) {
        const current = await loadEngine();
        try {
            return await run(current);
        } catch (error) {
            throw fail(error);
        }
    }

    function context(ctx) {
        return compact({ sessionId: ctx.sessionId, workingDirectory: ctx.workingDirectory });
    }

    const actions = {
        open_session: (ctx) =>
            withPanel(ctx, async (current) => {
                const input = ctx.input ?? {};
                const result = await current.openSession(ctx.instanceId, compact({ sessionId: input.sessionId, eventsPath: input.eventsPath }));
                if (result.status === "failed") throw toError("load_failed", result.message);
                return compact({ status: result.status, message: result.message, session: result.report?.session ?? undefined });
            }),
        show_view: (ctx) =>
            withPanel(ctx, (current) => {
                const input = ctx.input ?? {};
                return current.showView(ctx.instanceId, compact({ tab: input.view, renderer: input.renderer }));
            }),
        get_state: (ctx) => withPanel(ctx, async (current) => ({ panel: current.summary(ctx.instanceId), engine: await current.stats() })),
        list_sessions: (ctx) =>
            withPanel(ctx, async (current) => {
                const input = ctx.input ?? {};
                const limit = Math.min(Math.max(Number(input.limit) || 20, 1), MAX_LIST);
                const query = typeof input.query === "string" ? input.query.trim().toLowerCase() : "";
                const list = await current.hub.list();
                const matches = list.sessions.filter(
                    (s) => s.hasEvents && (!query || [s.id, s.title, s.workspaceName ?? ""].some((text) => text.toLowerCase().includes(query)))
                );
                return {
                    root: list.rootLabel,
                    total: list.total,
                    matched: matches.length,
                    sessions: matches.slice(0, limit).map((s) =>
                        compact({ id: s.id, title: s.title, workspace: s.workspaceName, updatedAt: iso(s.updatedAt), bytes: s.bytes })
                    ),
                };
            }),
        choose_repository: (ctx) => withPanel(ctx, (current) => current.offerRepository(ctx.instanceId, ctx.input?.path)),
    };

    return {
        actions,
        async open(ctx) {
            const current = await loadEngine();
            try {
                const opened = await current.open(ctx.instanceId, ctx.input ?? {}, context(ctx));
                return compact(opened);
            } catch (error) {
                throw fail(error);
            }
        },
        onClose(ctx) {
            engine?.close(ctx.instanceId);
        },
        /** Stops everything at once; used when the connection to Copilot goes away. */
        async shutdown() {
            const current = engine;
            engine = null;
            enginePromise = null;
            await current?.shutdown();
        },
        /** For tests: whether the server module has been loaded. */
        get loaded() {
            return engine !== null;
        },
    };
}
