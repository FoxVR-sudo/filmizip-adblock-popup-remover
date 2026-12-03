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
export function loadPageScript(url = "https://filmizip.com/film/1", { userSite = false } = {}) {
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

    if (userSite) {
        win.eval(source("site-marker.js"));
    }

    win.eval(source("page-script.js"));
    win.document.addEventListener("popup-blocker:blocked", (event) => blocked.push(event.detail));

    return { win, opened, blocked };
}

/** A page with content.js installed and a minimal fake extension API. */
export function loadContentScript(stored = {}, url = "https://filmizip.com/", { userSite = false } = {}) {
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

    if (userSite) {
        win.eval(source("site-marker.js"));
    }

    win.eval(source("content.js"));

    return { win, sent };
}

/**
 * content.js inside an about:blank iframe - a frame on a host the manifest
 * does not name - with the background answering `verdict` to frameVerdict.
 */
export function loadContentScriptInFrame(verdict) {
    const dom = new JSDOM("<!doctype html><html><body></body></html>", {
        url: "https://filmizip.com/",
        runScripts: "outside-only"
    });
    const frame = dom.window.document.createElement("iframe");

    dom.window.document.body.append(frame);

    const win = frame.contentWindow;
    const sent = [];

    win.chrome = {
        runtime: {
            sendMessage: async (message) => {
                sent.push(message);
                return message.type === "frameVerdict" ? verdict : undefined;
            }
        },
        storage: {
            local: { get: async () => ({}) },
            onChanged: { addListener() {} }
        }
    };

    win.eval(source("content.js"));

    return { win, sent };
}

/**
 * Fake extension API for background.js. Every async call yields for a random
 * few milliseconds, so concurrent callers really interleave.
 *
 * `tabs` is the browser's tab list as [{ id, url }]; tabs.query filters it
 * by the url patterns the way the real API does for host-only patterns.
 */
export function fakeBackgroundApi({ session = {}, local = {}, tabs = [], legacyScripts = [] } = {}) {
    const jitter = () => tick(Math.random() * 5);
    const listeners = { message: [], installed: [], storage: [], tabUpdated: [], tabRemoved: [], tabCreated: [], navigationTarget: [] };
    const state = {
        session,
        local,
        tabs,
        registered: [...legacyScripts],
        registeredScripts: [],
        badge: {},
        rules: [],
        sessionRules: [],
        ruleUpdates: 0,
        sessionUpdates: 0,
        insertedCss: [],
        closedTabs: []
    };

    function patternMatches(pattern, url) {
        const host = new URL(url).hostname;
        const wanted = pattern.replace(/^\*:\/\//, "").replace(/\/\*$/, "");

        return wanted.startsWith("*.") ? host.endsWith(wanted.slice(1)) : host === wanted;
    }

    function ruleStore(key, counter) {
        return {
            async get() {
                await jitter();
                return structuredClone(state[key]);
            },
            async update({ removeRuleIds = [], addRules = [] }) {
                await jitter();

                const kept = state[key].filter((rule) => !removeRuleIds.includes(rule.id));

                for (const rule of addRules) {
                    if (kept.some((existing) => existing.id === rule.id)) {
                        throw new Error(`Duplicate rule id ${rule.id}`);
                    }
                }

                state[key] = [...kept, ...structuredClone(addRules)];
                state[counter] += 1;
            }
        };
    }

    const dynamicRules = ruleStore("rules", "ruleUpdates");
    const sessionRules = ruleStore("sessionRules", "sessionUpdates");

    const api = {
        runtime: {
            onMessage: { addListener: (fn) => listeners.message.push(fn) },
            onInstalled: { addListener: (fn) => listeners.installed.push(fn) },
            onStartup: { addListener() {} }
        },
        scripting: {
            async getRegisteredContentScripts({ ids }) {
                await jitter();
                return state.registered.filter((id) => ids.includes(id)).map((id) => ({ id }));
            },
            async unregisterContentScripts({ ids }) {
                await jitter();
                state.registered = state.registered.filter((id) => !ids.includes(id));
                state.registeredScripts = state.registeredScripts.filter((script) => !ids.includes(script.id));
            },
            async registerContentScripts(scripts) {
                await jitter();

                for (const script of scripts) {
                    if (state.registered.includes(script.id)) {
                        throw new Error(`Duplicate script id ${script.id}`);
                    }
                }

                state.registered.push(...scripts.map((script) => script.id));
                state.registeredScripts.push(...structuredClone(scripts));
            },
            async insertCSS({ target, files }) {
                await jitter();
                state.insertedCss.push({ ...target, files });
            }
        },
        webNavigation: {
            onCreatedNavigationTarget: { addListener: (fn) => listeners.navigationTarget.push(fn) }
        },
        declarativeNetRequest: {
            getDynamicRules: dynamicRules.get,
            updateDynamicRules: dynamicRules.update,
            getSessionRules: sessionRules.get,
            updateSessionRules: sessionRules.update
        },
        storage: {
            onChanged: { addListener: (fn) => listeners.storage.push(fn) },
            local: {
                async get(keys) {
                    await jitter();
                    return Object.fromEntries(keys.filter((key) => key in state.local).map((key) => [key, state.local[key]]));
                },
                async set(items) {
                    await jitter();
                    state.local = { ...state.local, ...structuredClone(items) };
                    listeners.storage.forEach((fn) => fn(Object.fromEntries(Object.keys(items).map((key) => [key, {}])), "local"));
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
        tabs: {
            async query({ url: patterns }) {
                await jitter();
                return state.tabs.filter((tab) => patterns.some((pattern) => patternMatches(pattern, tab.url)));
            },
            async get(tabId) {
                await jitter();

                const tab = state.tabs.find((candidate) => candidate.id === tabId);

                if (!tab) {
                    throw new Error(`No tab ${tabId}`);
                }

                return { ...tab };
            },
            async remove(tabId) {
                state.closedTabs.push(tabId);
            },
            onCreated: { addListener: (fn) => listeners.tabCreated.push(fn) },
            onUpdated: { addListener: (fn) => listeners.tabUpdated.push(fn) },
            onRemoved: { addListener: (fn) => listeners.tabRemoved.push(fn) }
        }
    };

    return { api, listeners, state };
}

/** Starts background.js in a fresh context, as Firefox does after an unload. */
export function startBackground(api) {
    vm.runInNewContext(source("background.js"), { browser: api, console, setTimeout, clearTimeout, structuredClone, URL });
}
