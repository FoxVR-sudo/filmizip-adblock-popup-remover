/*
 * Popup & Overlay Blocker - by FoxVR-sudo
 * https://github.com/FoxVR-sudo/filmizip-adblock-popup-remover
 */

/**
 * Owns what the content scripts cannot do themselves:
 *
 * - deciding whether a frame on an unknown host sits in a Filmizip tab, so
 *   the scripts injected everywhere only ever act inside Filmizip
 * - the per-tab badge count and the list of recent blocks
 * - the network rules that stop known ad networks from loading
 *
 * Filmizip embeds its players from short-lived, rotating domains, and the
 * players nest ad frames of yet other domains. Asking the user to grant each
 * one did not work in practice - nobody finds the right host to enable - so
 * the extension holds host access once and scopes itself to Filmizip tabs.
 *
 * The user can add further sites from the popup ("Protect this site"). They
 * are then treated exactly like Filmizip; "Filmizip" in the comments below
 * stands for all of them.
 *
 * Per-tab state lives in storage.session, not in memory. This is an event
 * page: Firefox unloads it when idle, and an in-memory map would lose the
 * badge count and the block list.
 */

const ext = globalThis.browser ?? globalThis.chrome;

/** Must match TRUSTED_HOSTS in content.js and page-script.js. */
const STATIC_HOSTS = ["filmizip.com", "vidmoly.biz"];

/** Ids of the per-host content scripts registered by versions before 2.2.0. */
const LEGACY_SCRIPT_IDS = ["dynamic-isolated", "dynamic-main"];

/** Ids of the scripts registered for the sites the user added. */
const USER_SCRIPT_IDS = ["user-sites-isolated", "user-sites-main"];

/** A bare host name such as "films.example" - nothing else is ever stored. */
const SITE_RE = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/;

/**
 * The sites the user added from the popup, kept in storage.local as bare
 * host names. Read on every use: this is an event page and loses memory.
 */
async function userSites() {
    const { sites } = await ext.storage.local.get(["sites"]);

    return Array.isArray(sites) ? sites.filter((site) => typeof site === "string" && SITE_RE.test(site)) : [];
}

/** Filmizip, vidmoly and the user's sites. */
async function protectedHosts() {
    return [...STATIC_HOSTS, ...(await userSites())];
}

function isCovered(host, hosts = STATIC_HOSTS) {
    return hosts.some((base) => host === base || host.endsWith(`.${base}`));
}

function patternsFor(hosts) {
    return hosts.flatMap((host) => [`*://${host}/*`, `*://*.${host}/*`]);
}

/** "www.films.example" is stored as "films.example", which covers both. */
function siteFor(host) {
    return String(host || "").toLowerCase().replace(/^www\./, "");
}

function hostOf(url) {
    try {
        return new URL(url).hostname;
    } catch {
        return "";
    }
}

// ---------------------------------------------------------------------------
// Tab state
// ---------------------------------------------------------------------------

/** How many recent blocks the popup lists per tab. */
const LOG_LIMIT = 25;

/** Stored shape: { host, blocked, log: [{ time, host, kind, info }] } - log newest first. */
function emptyState() {
    return { host: "", blocked: 0, log: [] };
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
// Network blocking
//
// The MAIN-world guard can only disarm an ad script after it has been fetched
// and has started running. These rules stop the known networks from loading
// at all, and the guard stays as the second line for everything not listed.
//
// Two copies of the same rules, so they never reach beyond Filmizip:
//
// - dynamic rules scoped by initiatorDomains to Filmizip and vidmoly. They
//   are in place before any tab exists, so a page's very first requests are
//   covered.
// - session rules scoped by tabIds to the open Filmizip tabs. Those cover the
//   rotating player hosts and the ad frames nested inside them, whose
//   domains cannot be known in advance.
// ---------------------------------------------------------------------------

/** Kept in step with AD_URL in page-script.js. */
const AD_NETWORK_DOMAINS = [
    "doubleclick.net",
    "googlesyndication.com",
    "googleadservices.com",
    "adservice.google.com",
    "popads.net",
    "popcash.net",
    "propellerads.com",
    "propellerclick.com",
    "onclickads.net",
    "onclickperformance.com",
    "webls.net"
];

/** Click redirectors of affiliate programmes - see the "redirector" rule. */
const AFFILIATE_REDIRECTORS = ["s.click.aliexpress.com"];

/**
 * Everything except main_frame for the network list: opening a page is
 * otherwise the user's own decision. The affiliate rules are the exception.
 */
const BLOCKED_TYPES = ["script", "sub_frame", "xmlhttprequest", "image", "media", "ping", "websocket", "other"];

/**
 * TRACKING_PARAM from page-script.js in RE2 syntax, which is what
 * declarativeNetRequest regexFilter accepts. Matching is case-insensitive by
 * default.
 */
const TRACKING_PARAM_RE2 = "[?&](click_?id|zone_?id|sub_?id|spot_?id|campaign_?id|aff(_?id|_[a-z_]+)|pub_?id|btag|s2s\\.[a-z_]+)=";

/** Monetag click-layer URLs, as seen on Filmizip in 2026. */
const MONETAG_CLICK_RE2 = "^https?://[^/]+/4/[0-9a-f]{32}([?#]|$)";

/** Script file names of the ad libraries Filmizip loads. */
const AD_LIBRARY_RE2 = "/(aclib|tag\\.min)\\.js([?#]|$)";

/** Session rule ids are the dynamic ids plus this offset. */
const SESSION_ID_OFFSET = 100;

async function networkBlockingOn() {
    const { enabled, modules } = await ext.storage.local.get(["enabled", "modules"]);

    return enabled !== false && modules?.network !== false;
}

/**
 * The rule set, limited by `scope` (initiatorDomains or tabIds). `hosts` are
 * the protected sites, whose own scripts are never taken for ad libraries.
 */
function networkRules(scope, hosts, idOffset = 0) {
    const block = { type: "block" };
    const rule = (id, condition) => ({ id: id + idOffset, priority: 1, action: block, condition: { ...condition, ...scope } });

    return [
        rule(1, { requestDomains: AD_NETWORK_DOMAINS, resourceTypes: BLOCKED_TYPES }),
        // The vidmoly player's tracker frames, matched as in TRACKER_SRC.
        rule(2, { urlFilter: "videocdnmetrika", resourceTypes: BLOCKED_TYPES }),
        rule(3, { urlFilter: "f.php?sid=", resourceTypes: ["sub_frame"] }),
        // A popunder that gets a page open anyway usually lands on an
        // affiliate URL (casino sign-ups carrying s2s.req_id, btag, ...),
        // often after a redirect chain - and every hop of the chain is
        // checked. A page opened from Filmizip with a click id in it is a
        // paid redirect, never something the user asked for.
        rule(4, { regexFilter: TRACKING_PARAM_RE2, resourceTypes: ["main_frame", "sub_frame"] }),
        // Affiliate click redirectors are only ever an ad, so they are also
        // refused as a page of their own.
        rule(5, { requestDomains: AFFILIATE_REDIRECTORS, resourceTypes: ["main_frame", ...BLOCKED_TYPES] }),
        // Monetag's click layer: https://<rotating domain>/4/<32 hex>?refer=...
        // The domains are throwaway, the path shape is not. It is both the
        // invisible link's target and the first hop of the tab it opens.
        rule(6, { regexFilter: MONETAG_CLICK_RE2, resourceTypes: ["main_frame", ...BLOCKED_TYPES] }),
        // The ad libraries that lay the click layers down: Adcash's aclib.js
        // and Monetag's tag.min.js, both served from rotating domains. Stopping
        // them means no invisible link is ever placed.
        rule(7, { regexFilter: AD_LIBRARY_RE2, resourceTypes: ["script"], excludedRequestDomains: hosts })
    ];
}

/** Dynamic rules persist across restarts, so the old set is always replaced. */
async function rebuildDynamicRules() {
    const hosts = await protectedHosts();
    const wanted = (await networkBlockingOn()) ? networkRules({ initiatorDomains: hosts }, hosts) : [];
    const existing = await ext.declarativeNetRequest.getDynamicRules();

    await ext.declarativeNetRequest.updateDynamicRules({
        removeRuleIds: existing.map((rule) => rule.id),
        addRules: wanted
    });
}

async function protectedTabIds(hosts) {
    const found = await ext.tabs.query({ url: patternsFor(hosts) });

    return found.map((tab) => tab.id).filter((id) => id !== undefined && id >= 0);
}

async function rebuildSessionRules() {
    const hosts = await protectedHosts();
    const tabIds = (await networkBlockingOn()) ? await protectedTabIds(hosts) : [];
    const wanted = tabIds.length > 0 ? networkRules({ tabIds }, hosts, SESSION_ID_OFFSET) : [];
    const existing = await ext.declarativeNetRequest.getSessionRules();

    await ext.declarativeNetRequest.updateSessionRules({
        removeRuleIds: existing.map((rule) => rule.id),
        addRules: wanted
    });
}

/** Versions before 2.2.0 registered content scripts per granted host. */
async function removeLegacyScripts() {
    try {
        const existing = await ext.scripting.getRegisteredContentScripts({ ids: LEGACY_SCRIPT_IDS });

        if (existing.length > 0) {
            await ext.scripting.unregisterContentScripts({ ids: existing.map((script) => script.id) });
        }
    } catch {
        // Nothing registered.
    }
}

/**
 * The manifest injects the scripts into every site, but on a site's own top
 * frame they only act on Filmizip. For the user's sites the same scripts are
 * registered once more, behind site-marker.js, which tells them to act. No
 * other website gets anything new.
 */
async function syncUserSiteScripts() {
    const sites = await userSites();
    const existing = await ext.scripting.getRegisteredContentScripts({ ids: USER_SCRIPT_IDS });

    if (existing.length > 0) {
        await ext.scripting.unregisterContentScripts({ ids: existing.map((script) => script.id) });
    }

    if (sites.length === 0) {
        return;
    }

    const common = { matches: patternsFor(sites), runAt: "document_start", allFrames: false };

    await ext.scripting.registerContentScripts([
        { ...common, id: USER_SCRIPT_IDS[0], js: ["site-marker.js", "content.js"], css: ["style.css"] },
        { ...common, id: USER_SCRIPT_IDS[1], js: ["site-marker.js", "page-script.js"], world: "MAIN" }
    ]);
}

/**
 * Rule updates run one at a time. Two concurrent rebuilds would both read
 * the same old rules, both remove them and both add the new set, and the
 * second add fails on duplicate ids.
 */
let syncChain = Promise.resolve();

function queueRebuild(step, label) {
    syncChain = syncChain
        .then(step)
        .catch((error) => console.error(`[popup-blocker] ${label} failed`, error));

    return syncChain;
}

function syncAll() {
    queueRebuild(removeLegacyScripts, "legacy script cleanup");
    queueRebuild(syncUserSiteScripts, "user site scripts");
    queueRebuild(rebuildDynamicRules, "network rule update");
    return queueRebuild(rebuildSessionRules, "tab rule update");
}

/** Tab events come in bursts (a page load fires several); coalesce them. */
let tabRulesTimer = 0;

function scheduleTabRules() {
    clearTimeout(tabRulesTimer);
    tabRulesTimer = setTimeout(() => queueRebuild(rebuildSessionRules, "tab rule update"), 50);
}

ext.runtime.onInstalled.addListener(syncAll);
ext.runtime.onStartup?.addListener(syncAll);

ext.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && "sites" in changes) {
        queueRebuild(syncUserSiteScripts, "user site scripts");
    }

    if (area === "local" && ("enabled" in changes || "modules" in changes || "sites" in changes)) {
        queueRebuild(rebuildDynamicRules, "network rule update");
        queueRebuild(rebuildSessionRules, "tab rule update");
    }
});

function onTabUpdated(tabId, changeInfo) {
    if (changeInfo.url !== undefined) {
        judgeNewTab(tabId, changeInfo.url);
        scheduleTabRules();
    }
}

// Firefox can filter to URL changes, which keeps the event page from waking
// for every title and favicon update in every tab. Chrome rejects the filter.
try {
    ext.tabs.onUpdated.addListener(onTabUpdated, { properties: ["url"] });
} catch {
    ext.tabs.onUpdated.addListener(onTabUpdated);
}

ext.tabs.onRemoved.addListener((tabId) => {
    ext.storage.session.remove(keyFor(tabId)).catch(() => {});
    scheduleTabRules();
});

syncAll();

// ---------------------------------------------------------------------------
// Ad tabs
//
// The guard in the page has to recognise each way of opening a tab -
// window.open, an invisible link laid over the player, a form, the next trick.
// This catches all of them at once, after the fact: a tab that a Filmizip tab
// opens onto another site, without the user having clicked a visible link,
// is a popunder, and it is closed as soon as its address is known.
// ---------------------------------------------------------------------------

/** How long a new tab is watched for its first real address. */
const NEW_TAB_WATCH_MS = 10000;

/** How long a deliberate click on a visible link vouches for a new tab. */
const USER_OPEN_MS = 3000;

/** newTabId -> { opener, created } */
const watchedTabs = new Map();

/** openerTabId -> time of the user's last deliberate new-tab click */
const userOpens = new Map();

async function closeAdTabsOn() {
    const { enabled, modules } = await ext.storage.local.get(["enabled", "modules"]);

    return enabled !== false && modules?.tabs !== false;
}

async function isProtectedTab(tabId, hosts) {
    try {
        const tab = await ext.tabs.get(tabId);

        return isCovered(hostOf(tab.url || ""), hosts);
    } catch {
        return false;
    }
}

/**
 * The tab is watched from the moment it exists. Whether its opener is a
 * Filmizip tab takes a couple of async calls, and the new tab's address can
 * arrive before they finish; an address that comes in meanwhile is held and
 * judged once the check is done.
 */
async function watchNewTab(tabId, opener, url) {
    if (opener === undefined || opener < 0) {
        return;
    }

    // Both tabs.onCreated and webNavigation can report the same tab; the
    // second report only contributes its address.
    if (watchedTabs.has(tabId)) {
        judgeNewTab(tabId, url);
        return;
    }

    const entry = { opener, created: Date.now(), checked: false, heldUrl: "", hosts: STATIC_HOSTS };

    watchedTabs.set(tabId, entry);

    const hosts = await protectedHosts();

    if (!(await isProtectedTab(opener, hosts)) || !(await closeAdTabsOn())) {
        watchedTabs.delete(tabId);
        return;
    }

    entry.hosts = hosts;
    entry.checked = true;
    judgeNewTab(tabId, entry.heldUrl || url);
}

/**
 * Decides on the first http(s) address a watched tab gets. Only the first:
 * once the user is reading the new tab, where they go next is their business.
 */
function judgeNewTab(tabId, url) {
    const entry = watchedTabs.get(tabId);

    if (!entry) {
        return;
    }

    if (!entry.checked) {
        if (!/^https?:/i.test(entry.heldUrl)) {
            entry.heldUrl = url || entry.heldUrl;
        }
        return;
    }

    if (Date.now() - entry.created > NEW_TAB_WATCH_MS) {
        watchedTabs.delete(tabId);
        return;
    }

    // about:blank first, real address later - keep waiting.
    if (!/^https?:/i.test(url)) {
        return;
    }

    watchedTabs.delete(tabId);

    const host = hostOf(url);

    // A protected site opening its own pages, or Filmizip's.
    if (isCovered(host, entry.hosts)) {
        return;
    }

    const vouched = Date.now() - (userOpens.get(entry.opener) || 0) < USER_OPEN_MS;

    if (vouched) {
        userOpens.delete(entry.opener);
        return;
    }

    ext.tabs.remove(tabId).catch(() => {});

    updateTab(entry.opener, (state) => {
        state.blocked += 1;
        state.log = [{ time: Date.now(), host, kind: "ad tab closed", info: url.slice(0, 160) }, ...state.log].slice(0, LOG_LIMIT);
    }).then((state) => state && renderBadge(entry.opener, state));
}

ext.tabs.onCreated.addListener((tab) => {
    watchNewTab(tab.id, tab.openerTabId, tab.pendingUrl || tab.url || "").catch(() => {});
});

/**
 * The reliable source. Firefox leaves tabs.onCreated's openerTabId empty for
 * a tab opened by a rel="noopener" link - which every target="_blank" link is
 * by default now - so the tab an invisible link opens would go unwatched.
 * webNavigation always names the tab and frame the navigation came from.
 */
ext.webNavigation?.onCreatedNavigationTarget.addListener((details) => {
    watchNewTab(details.tabId, details.sourceTabId, details.url || "").catch(() => {});
});

ext.tabs.onRemoved.addListener((tabId) => {
    watchedTabs.delete(tabId);
    userOpens.delete(tabId);
});

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/**
 * Whether a frame on an unknown host belongs to a Filmizip tab. sender.tab.url
 * is the top-level address - readable because the extension holds host
 * access - and the stored host is the fallback.
 */
async function frameVerdict(sender) {
    const tabId = sender.tab?.id;

    if (tabId === undefined) {
        return { active: false };
    }

    const host = hostOf(sender.tab.url || "") || (await readTab(tabId)).host;

    if (!isCovered(host, await protectedHosts())) {
        return { active: false };
    }

    try {
        await ext.scripting.insertCSS({ target: { tabId, frameIds: [sender.frameId ?? 0] }, files: ["style.css"] });
    } catch {
        // The frame navigated away meanwhile; the scripts still run.
    }

    return { active: true };
}

/**
 * Adds or removes a site and answers once its scripts and rules are in
 * place, so the popup can reload the tab straight away.
 */
async function setSite(host, on) {
    const site = siteFor(host);

    if (!SITE_RE.test(site) || isCovered(site)) {
        return { ok: false };
    }

    const sites = (await userSites()).filter((existing) => existing !== site);

    await ext.storage.local.set({ sites: on ? [...sites, site].sort() : sites });
    // The storage listener queues the same work; waiting on the chain covers it.
    await syncAll();

    return { ok: true, site };
}

ext.runtime.onMessage.addListener((message, sender) => {
    if (!message) {
        return undefined;
    }

    // Only the popup asks for state, and it has no sender.tab.
    if (message.type === "getState") {
        return readTab(message.tabId);
    }

    if (message.type === "frameVerdict") {
        return frameVerdict(sender);
    }

    // Only the popup adds or removes sites; a page can never ask for it.
    if (message.type === "setSite" && sender.tab === undefined) {
        return setSite(message.host, message.on === true);
    }

    const tabId = sender.tab?.id;

    if (tabId === undefined) {
        return undefined;
    }

    if (message.type === "userOpen") {
        userOpens.set(tabId, Date.now());
    } else if (message.type === "reset") {
        updateTab(tabId, (state) => {
            Object.assign(state, emptyState(), { host: message.host || "" });
        }).then((state) => state && renderBadge(tabId, state));

        // A Filmizip page just started loading in this tab.
        scheduleTabRules();
    } else if (message.type === "blocked") {
        updateTab(tabId, (state) => {
            state.blocked += Number(message.count) || 1;

            const time = Date.now();
            const entries = (Array.isArray(message.items) ? message.items : []).map(({ kind, info }) => ({
                time,
                host: String(message.host || ""),
                kind: String(kind || ""),
                info: String(info || "")
            }));

            state.log = [...entries.reverse(), ...state.log].slice(0, LOG_LIMIT);
        }).then((state) => state && renderBadge(tabId, state));
    }

    return undefined;
});
