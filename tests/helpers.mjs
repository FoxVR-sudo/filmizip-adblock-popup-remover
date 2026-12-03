/**
 * Loads the extension's scripts into jsdom or a bare VM context with a fake
 * `browser` API, the way the browser would: as plain scripts, not modules.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import { JSDOM } from "jsdom";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

export function source(file) {
    return readFileSync(join(root, file), "utf8");
}

export const tick = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Waits until `predicate` holds. Fixed sleeps are flaky here: Windows timers
 * tick in ~15 ms steps, so a burst of jittered async calls can take several
 * times longer than the same burst on Linux.
 */
export async function waitFor(predicate, timeout = 5000) {
    const deadline = Date.now() + timeout;

    while (!predicate()) {
        if (Date.now() > deadline) {
            return;
        }

        await tick(10);
    }
}

/**
 * A page with page-script.js installed. `opened` records every call that got
 * past the guard to the "native" window.open, `blocked` every block event.
 */
export function loadPageScript(url = "https://filmizip.com/film/1") {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
        url,
        runScripts: "outside-only",
        pretendToBeVisual: true
    });
    const win = dom.window;
    const opened = [];
    const blocked = [];

    // jsdom has no window.open; this stand-in is what the guard captures as
    // the native one.
    win.open = (target) => {
        opened.push(String(target));
        return {};
    };

    win.eval(source("page-script.js"));
    win.document.addEventListener("popup-blocker:blocked", (event) => blocked.push(event.detail));

    return { win, opened, blocked };
}

/** A page with content.js installed and a minimal fake extension API. */
export function loadContentScript(stored = {}, url = "https://filmizip.com/") {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", { url, runScripts: "outside-only" });
    const win = dom.window;
    const sent = [];

    win.chrome = {
        runtime: {
            sendMessage: async (message) => {
                sent.push(message);
            },
            onMessage: { addListener() {} }
        },
        storage: {
            local: { get: async () => stored },
            onChanged: { addListener() {} }
        }
    };

    win.eval(source("content.js"));

    return { win, sent };
}

/**
 * Fake extension API for background.js. Every async call yields for a random
 * few milliseconds, so concurrent callers really interleave.
 */
export function fakeBackgroundApi({ session = {}, local = {}, origins = [], manifestMatches = [] } = {}) {
    const jitter = () => tick(Math.random() * 5);
    const listeners = { message: [], added: [], installed: [], storage: [] };
    const state = { session, local, registered: [], duplicateErrors: 0, matches: null, badge: {}, rules: [], registerCalls: 0, ruleUpdates: 0 };

    const api = {
        runtime: {
            getManifest: () => ({ content_scripts: [{ matches: manifestMatches }] }),
            onMessage: { addListener: (fn) => listeners.message.push(fn) },
            onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
            onStartup: { addListener() {} }
        },
        permissions: {
            getAll: async () => ({ origins }),
            contains: async ({ origins: asked }) => asked.every((origin) => origins.includes(origin)),
            onAdded: { addListener: (fn) => listeners.added.push(fn) },
            onRemoved: { addListener() {} }
        },
        scripting: {
            async getRegisteredContentScripts() {
                await jitter();
                return state.registered.map((id) => ({ id }));
            },
            async unregisterContentScripts({ ids }) {
                await jitter();
                state.registered = state.registered.filter((id) => !ids.includes(id));
            },
            async registerContentScripts(scripts) {
                await jitter();

                for (const script of scripts) {
                    if (state.registered.includes(script.id)) {
                        state.duplicateErrors += 1;
                        throw new Error(`Duplicate script id ${script.id}`);
                    }

                    state.registered.push(script.id);
                }

                state.matches = scripts[0].matches;
                state.registerCalls += 1;
            }
        },
        declarativeNetRequest: {
            async getDynamicRules() {
                await jitter();
                return structuredClone(state.rules);
            },
            async updateDynamicRules({ removeRuleIds = [], addRules = [] }) {
                await jitter();

                const kept = state.rules.filter((rule) => !removeRuleIds.includes(rule.id));

                for (const rule of addRules) {
                    if (kept.some((existing) => existing.id === rule.id)) {
                        throw new Error(`Duplicate rule id ${rule.id}`);
                    }
                }

                state.rules = [...kept, ...structuredClone(addRules)];
                state.ruleUpdates += 1;
            }
        },
        storage: {
            onChanged: { addListener: (fn) => listeners.storage.push(fn) },
            local: {
                async get(keys) {
                    await jitter();
                    return Object.fromEntries(keys.filter((key) => key in state.local).map((key) => [key, state.local[key]]));
                }
            },
            session: {
                async get(key) {
                    await jitter();
                    return { [key]: state.session[key] && structuredClone(state.session[key]) };
                },
                async set(items) {
                    await jitter();
                    Object.assign(state.session, structuredClone(items));
                },
                async remove(key) {
                    delete state.session[key];
                }
            }
        },
        action: {
            setBadgeText: ({ tabId, text }) => {
                state.badge[tabId] = text;
            },
            setBadgeBackgroundColor() {}
        },
        tabs: { onRemoved: { addListener() {} } }
    };

    return { api, listeners, state };
}

/** Starts background.js in a fresh context, as Firefox does after an unload. */
export function startBackground(api) {
    vm.runInNewContext(source("background.js"), { browser: api, console, setTimeout, structuredClone });
}
