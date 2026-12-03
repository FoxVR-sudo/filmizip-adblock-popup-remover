const ext = globalThis.browser ?? globalThis.chrome;

/** Must match MODULE_DEFAULTS in content.js. */
const MODULE_DEFAULTS = { ads: true, open: true, synthetic: true, network: true, tabs: true, traps: true, overlays: false, clicks: false };

/** Must match STATIC_HOSTS in background.js. */
const STATIC_HOSTS = ["filmizip.com", "vidmoly.biz"];

/** The host access the manifest asks for; without it only filmizip.com itself is covered. */
const ALL_SITES = { origins: ["*://*/*"] };

const enabledBox = document.getElementById("enabled");
const debugBox = document.getElementById("debug");
const statusLine = document.getElementById("status");
const permissionBox = document.getElementById("permission");
const grantButton = document.getElementById("grant");
const logHeading = document.getElementById("log-heading");
const logList = document.getElementById("log");
const logHint = document.getElementById("log-hint");
const copyLogButton = document.getElementById("copy-log");
const siteButton = document.getElementById("site-toggle");
const sitesList = document.getElementById("sites");

document.getElementById("version").textContent = ext.runtime.getManifest().version;

function isCovered(host, hosts) {
    return hosts.some((base) => host === base || host.endsWith(`.${base}`));
}

/**
 * The active tab. Its url is readable because the extension holds host
 * access; without that it is withheld and only the id comes back.
 */
async function activeTab() {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });

    return tab;
}

function webHostOf(url) {
    try {
        const parsed = new URL(url || "");

        return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.hostname : "";
    } catch {
        return "";
    }
}

async function storedSites() {
    const { sites } = await ext.storage.local.get(["sites"]);

    return Array.isArray(sites) ? sites : [];
}

function renderStatus(enabled, host, hasAccess, sites) {
    statusLine.className = "status";

    if (!enabled) {
        statusLine.textContent = "Off. Reload open tabs to see them unfiltered.";
        return;
    }

    if (!isCovered(host, [...STATIC_HOSTS, ...sites])) {
        statusLine.textContent = host
            ? "Not protected here. Watching films on this site? Press the button below."
            : "Open a film on filmizip.com - protection starts by itself.";
        return;
    }

    statusLine.textContent = hasAccess
        ? "Protecting this tab, including its video players."
        : "Protecting this site, but not its video players.";
    statusLine.classList.add(hasAccess ? "ok" : "warn");
}

/** The user's site that covers `host`, if any. */
function userSiteFor(host, sites) {
    return sites.find((base) => host === base || host.endsWith(`.${base}`));
}

/**
 * "Protect this site" on any ordinary web page, "Stop protecting" on one the
 * user added. Either way the tab is reloaded, because the scripts only take
 * effect on a fresh page load.
 */
function renderSiteButton(enabled, tab, host, sites) {
    const own = userSiteFor(host, sites);

    siteButton.hidden = !enabled || !host || isCovered(host, STATIC_HOSTS);
    siteButton.textContent = own ? `Stop protecting ${own}` : "Protect this site";
    siteButton.classList.toggle("primary", !own);

    siteButton.onclick = async () => {
        siteButton.disabled = true;

        const result = await ext.runtime.sendMessage({ type: "setSite", host: own || host, on: !own }).catch(() => null);

        if (result?.ok) {
            await ext.tabs.reload(tab.id).catch(() => {});
            window.close();
            return;
        }

        siteButton.disabled = false;
        siteButton.textContent = "Could not change this site";
    };
}

function renderSites(sites) {
    sitesList.replaceChildren();

    for (const site of sites) {
        const item = document.createElement("li");
        const name = document.createElement("span");
        const remove = document.createElement("button");

        name.textContent = site;
        remove.type = "button";
        remove.textContent = "Remove";
        remove.addEventListener("click", async () => {
            remove.disabled = true;
            await ext.runtime.sendMessage({ type: "setSite", host: site, on: false }).catch(() => null);
            refresh();
        });

        item.append(name, remove);
        sitesList.append(item);
    }
}

const timeFormat = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

function logLine({ time, host, kind, info }) {
    return `${timeFormat.format(time)}  ${host}  ${kind}${info ? `  ${info}` : ""}`;
}

/**
 * What was blocked on this tab, newest first. Every string here originates in
 * the page, so it is only ever written with textContent.
 */
function renderLog(blocked, log) {
    logList.replaceChildren();
    logHeading.textContent = `Blocked on this page (${blocked})`;
    copyLogButton.hidden = log.length === 0;

    if (log.length === 0) {
        logHint.textContent = "Nothing yet. Ad networks stopped before loading are not listed here.";
        return;
    }

    logHint.textContent =
        blocked > log.length
            ? `Showing the latest ${log.length}. Ad networks stopped before loading are not listed.`
            : "Ad networks stopped before loading are not listed.";

    for (const entry of log) {
        const item = document.createElement("li");
        const kind = document.createElement("span");
        const meta = document.createElement("span");
        const info = document.createElement("span");

        kind.className = "kind";
        kind.textContent = entry.kind;
        meta.className = "meta";
        meta.textContent = `${entry.host} · ${timeFormat.format(entry.time)}`;
        info.className = "info";
        info.textContent = entry.info;

        item.append(meta, kind, info);
        logList.append(item);
    }

    copyLogButton.onclick = async () => {
        try {
            await navigator.clipboard.writeText(log.map(logLine).join("\n"));
            copyLogButton.textContent = "Copied";
        } catch {
            copyLogButton.textContent = "Copy failed";
        }

        window.setTimeout(() => {
            copyLogButton.textContent = "Copy list";
        }, 1500);
    };
}

async function refresh() {
    const hasAccess = await ext.permissions.contains(ALL_SITES);
    const tab = await activeTab();
    const state = tab?.id === undefined ? null : await ext.runtime.sendMessage({ type: "getState", tabId: tab.id });
    const sites = await storedSites();
    const host = webHostOf(tab?.url) || state?.host || "";

    permissionBox.hidden = hasAccess;
    renderStatus(enabledBox.checked, host, hasAccess, sites);
    renderSiteButton(enabledBox.checked && tab?.id !== undefined, tab, host, sites);
    renderSites(sites);
    renderLog(state?.blocked || 0, state?.log || []);
}

/**
 * Normally granted at install. Firefox lets the user withdraw it from
 * about:addons, and then the players are unprotected, so the popup offers it
 * back in one click. Firefox closes the popup while it asks.
 */
grantButton.addEventListener("click", async () => {
    try {
        await ext.permissions.request(ALL_SITES);
    } catch {
        // Dismissed.
    }

    refresh();
});

const moduleBoxes = Object.fromEntries(
    Object.keys(MODULE_DEFAULTS).map((name) => [name, document.getElementById(`mod-${name}`)])
);

function renderModules(stored) {
    const modules = { ...MODULE_DEFAULTS, ...(stored || {}) };

    for (const [name, box] of Object.entries(moduleBoxes)) {
        box.checked = modules[name];
    }

    return modules;
}

let modules = renderModules(null);

for (const [name, box] of Object.entries(moduleBoxes)) {
    box.addEventListener("change", () => {
        modules = { ...modules, [name]: box.checked };
        ext.storage.local.set({ modules });
    });
}

enabledBox.addEventListener("change", () => {
    ext.storage.local.set({ enabled: enabledBox.checked });
    refresh();
});

debugBox.addEventListener("change", () => {
    ext.storage.local.set({ debug: debugBox.checked });
});

/** The block list updates live while the popup is open. */
async function watchTab() {
    const tabId = (await activeTab())?.id;

    if (tabId === undefined) {
        return;
    }

    let timer = 0;

    ext.storage.onChanged.addListener((changes, area) => {
        if ((area === "session" && `tab:${tabId}` in changes) || (area === "local" && "sites" in changes)) {
            window.clearTimeout(timer);
            timer = window.setTimeout(refresh, 100);
        }
    });
}

ext.storage.local
    .get(["enabled", "debug", "modules"])
    .then(({ enabled, debug, modules: stored }) => {
        enabledBox.checked = enabled !== false;
        debugBox.checked = debug === true;
        modules = renderModules(stored);
    })
    .catch(() => {})
    .finally(() => {
        refresh();
        watchTab();
    });
