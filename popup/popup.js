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

document.getElementById("version").textContent = ext.runtime.getManifest().version;

function isCovered(host) {
    return STATIC_HOSTS.some((base) => host === base || host.endsWith(`.${base}`));
}

/**
 * tabs.query returns the tab id without the "tabs" permission; only url,
 * title and favIconUrl are withheld, and none of those are needed here.
 */
async function activeTabId() {
    const [tab] = await ext.tabs.query({ active: true, currentWindow: true });

    return tab?.id;
}

function renderStatus(enabled, host, hasAccess) {
    statusLine.className = "status";

    if (!enabled) {
        statusLine.textContent = "Off. Reload open Filmizip tabs to see them unfiltered.";
        return;
    }

    if (!isCovered(host)) {
        statusLine.textContent = "Open a film on filmizip.com - protection starts by itself.";
        return;
    }

    statusLine.textContent = hasAccess
        ? "Protecting this tab, including its video players."
        : "Protecting filmizip.com, but not its video players.";
    statusLine.classList.add(hasAccess ? "ok" : "warn");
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
    const tabId = await activeTabId();
    const state = tabId === undefined ? null : await ext.runtime.sendMessage({ type: "getState", tabId });

    permissionBox.hidden = hasAccess;
    renderStatus(enabledBox.checked, state?.host || "", hasAccess);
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
    const tabId = await activeTabId();

    if (tabId === undefined) {
        return;
    }

    let timer = 0;

    ext.storage.onChanged.addListener((changes, area) => {
        if (area === "session" && `tab:${tabId}` in changes) {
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
