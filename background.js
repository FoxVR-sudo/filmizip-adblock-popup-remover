/**
 * Owns three things the content scripts cannot do themselves:
 *
 * - the per-tab badge count, so it is visible whether anything was blocked
 * - the list of third-party player frames seen on each tab, which is what the
 *   popup offers the user to enable
 * - registering content scripts on hosts the user has granted at runtime
 *
 * Filmizip embeds its players from short-lived, rotating domains, so a static
 * match list in the manifest goes stale within weeks. Instead the manifest
 * ships with no broad host access at all and the user grants a player host
 * from the popup when they meet it.
 *
 * Per-tab state lives in storage.session, not in memory. This is an event
 * page: Firefox unloads it when idle, and an in-memory map would lose the
 * frame list and restart the badge count from zero. Keeping the state outside
 * the page is also what lets the content scripts report only on change
 * instead of re-announcing on a timer, which kept the page awake for good.
 */

const ext = globalThis.browser ?? globalThis.chrome;

/** Hosts already covered by the static content_scripts in the manifest. */
const STATIC_HOSTS = ["filmizip.com", "vidmoly.biz"];

/**
 * Firefox reports the manifest's content_script matches from
 * permissions.getAll() alongside real grants. Registering dynamic scripts on
 * them would inject everything into filmizip.com a second time.
 */
const MANIFEST_ORIGINS = new Set(
    (ext.runtime.getManifest().content_scripts || []).flatMap((script) => script.matches || [])
);

const ISOLATED_ID = "dynamic-isolated";
const MAIN_ID = "dynamic-main";

function isCovered(host) {
    return STATIC_HOSTS.some((base) => host === base || host.endsWith(`.${base}`));
}

function originFor(host) {
    return `*://${host}/*`;
}

// ---------------------------------------------------------------------------
// Tab state
// ---------------------------------------------------------------------------

/** Stored shape: { host, frames: { [host]: major }, active: string[], blocked } */
function emptyState() {
    return { host: "", frames: {}, active: [], blocked: 0 };
}

function keyFor(tabId) {
    return `tab:${tabId}`;
}

async function readTab(tabId) {
    const key = keyFor(tabId);
    const { [key]: stored } = await ext.storage.session.get(key);

    return { ...emptyState(), ...stored };
}

/**
 * Every frame of a tab reports independently, so two messages can arrive
 * together. Read-modify-write without a queue would let one overwrite the
 * other; per-tab chaining keeps them in arrival order.
 */
const queues = new Map();

function updateTab(tabId, change) {
    const previous = queues.get(tabId) || Promise.resolve();

    const next = previous.then(async () => {
        const state = await readTab(tabId);

        change(state);
        await ext.storage.session.set({ [keyFor(tabId)]: state });
        return state;
    });

    // A failed write must not wedge every later update for this tab.
    const settled = next.catch(() => null);

    queues.set(tabId, settled);
    settled.then(() => {
        if (queues.get(tabId) === settled) {
            queues.delete(tabId);
        }
    });

    return settled;
}

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

function renderBadge(tabId, { blocked }) {
    ext.action.setBadgeText({ tabId, text: blocked > 0 ? String(blocked) : "" });
    ext.action.setBadgeBackgroundColor({ tabId, color: "#c0392b" });
}

// ---------------------------------------------------------------------------
// Dynamic content scripts
// ---------------------------------------------------------------------------

async function grantedOrigins() {
    const { origins = [] } = await ext.permissions.getAll();

    // "*://*/*" is only ever the optional declaration, never something we ask
    // for as a whole; registering it would defeat the point of this design.
    return origins.filter(
        (origin) => origin !== "*://*/*" && origin !== "<all_urls>" && !MANIFEST_ORIGINS.has(origin)
    );
}

/**
 * Rebuilds the dynamic registrations from scratch. Re-registering an existing
 * id throws, and registrations persist across restarts, so the previous set is
 * always removed first.
 */
async function rebuildDynamicScripts() {
    try {
        const existing = await ext.scripting.getRegisteredContentScripts({ ids: [ISOLATED_ID, MAIN_ID] });

        if (existing.length > 0) {
            await ext.scripting.unregisterContentScripts({ ids: existing.map((script) => script.id) });
        }
    } catch {
        // Nothing registered yet.
    }

    const matches = await grantedOrigins();

    if (matches.length === 0) {
        return;
    }

    await ext.scripting.registerContentScripts([
        {
            id: ISOLATED_ID,
            matches,
            js: ["content.js"],
            css: ["style.css"],
            runAt: "document_start",
            allFrames: true,
            persistAcrossSessions: true
        },
        {
            id: MAIN_ID,
            matches,
            js: ["page-script.js"],
            world: "MAIN",
            runAt: "document_start",
            allFrames: true,
            persistAcrossSessions: true
        }
    ]);
}

/**
 * On install the top-level call and onInstalled both fire, and "enable all"
 * grants several hosts in a row. Run concurrently, two rebuilds both
 * unregister and then both register the same ids, and the second one throws.
 * Chaining them makes each rebuild see the previous one's result.
 */
let syncChain = Promise.resolve();

function syncDynamicScripts() {
    syncChain = syncChain
        .then(rebuildDynamicScripts)
        .catch((error) => console.error("[popup-blocker] content script registration failed", error));

    return syncChain;
}

ext.permissions.onAdded.addListener(syncDynamicScripts);
ext.permissions.onRemoved.addListener(syncDynamicScripts);
ext.runtime.onInstalled.addListener(syncDynamicScripts);
ext.runtime.onStartup?.addListener(syncDynamicScripts);

syncDynamicScripts();

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

async function describeTab(tabId) {
    const state = await readTab(tabId);
    const entries = new Map(Object.entries(state.frames));
    const active = new Set(state.active);

    if (state.host) {
        entries.set(state.host, true);
    }

    const frames = [];

    for (const [host, major] of entries) {
        frames.push({
            host,
            major,
            covered: isCovered(host),
            granted: await ext.permissions.contains({ origins: [originFor(host)] }),
            active: active.has(host),
            page: host === state.host
        });
    }

    // The page itself first, then players, then widgets alphabetically.
    frames.sort(
        (a, b) =>
            Number(b.page) - Number(a.page) ||
            Number(b.major) - Number(a.major) ||
            a.host.localeCompare(b.host)
    );

    return { host: state.host, blocked: state.blocked, frames };
}

ext.runtime.onMessage.addListener((message, sender) => {
    if (!message) {
        return undefined;
    }

    // Only the popup asks for state, and it has no sender.tab.
    if (message.type === "getState") {
        return describeTab(message.tabId);
    }

    const tabId = sender.tab?.id;

    if (tabId === undefined) {
        return undefined;
    }

    if (message.type === "reset") {
        updateTab(tabId, (state) => {
            Object.assign(state, emptyState(), { host: message.host || "" });
        }).then((state) => state && renderBadge(tabId, state));
    } else if (message.type === "blocked") {
        updateTab(tabId, (state) => {
            state.blocked += Number(message.count) || 1;
        }).then((state) => state && renderBadge(tabId, state));
    } else if (message.type === "announce") {
        updateTab(tabId, (state) => {
            if (!state.active.includes(message.host)) {
                state.active.push(message.host);
            }

            if (message.top) {
                state.host = message.host;
            }

            for (const { host, major } of message.frames || []) {
                state.frames[host] = state.frames[host] || major;
            }
        });
    }

    return undefined;
});

ext.tabs.onRemoved.addListener((tabId) => {
    ext.storage.session.remove(keyFor(tabId)).catch(() => {});
});
