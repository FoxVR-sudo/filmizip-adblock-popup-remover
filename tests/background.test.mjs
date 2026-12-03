import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeBackgroundApi, startBackground, tick, waitFor } from "./helpers.mjs";

const FILMIZIP_TAB = { id: 7, url: "https://filmizip.com/film/1" };
const OTHER_TAB = { id: 9, url: "https://news.example/article" };

function dispatch(listeners, message, sender = { tab: FILMIZIP_TAB }) {
    let reply;

    for (const listener of listeners.message) {
        reply = listener(message, sender) ?? reply;
    }

    return reply;
}

test("concurrent reports from several frames are all kept", async () => {
    const { api, listeners, state } = fakeBackgroundApi();

    startBackground(api);

    dispatch(listeners, { type: "reset", host: "filmizip.com" });

    for (let i = 0; i < 5; i += 1) {
        dispatch(listeners, { type: "blocked", count: 1, host: "player.example", items: [{ kind: "window.open", info: `ad ${i}` }] });
    }

    await waitFor(() => state.session["tab:7"]?.blocked === 5);

    assert.equal(state.session["tab:7"].host, "filmizip.com");
    assert.equal(state.session["tab:7"].log.length, 5);
    assert.equal(state.badge[7], "5");
});

test("the badge count survives the event page being unloaded", async () => {
    const session = { "tab:7": { host: "filmizip.com", blocked: 5, log: [] } };
    const { api, listeners, state } = fakeBackgroundApi({ session });

    startBackground(api);
    dispatch(listeners, { type: "blocked", count: 1 });
    await waitFor(() => state.badge[7] !== undefined);

    assert.equal(state.badge[7], "6");
});

test("keeps a capped, newest-first log of what was blocked", async () => {
    const { api, listeners, state } = fakeBackgroundApi();

    startBackground(api);
    dispatch(listeners, { type: "reset", host: "filmizip.com" });

    for (let i = 0; i < 30; i += 1) {
        dispatch(listeners, { type: "blocked", count: 1, host: "filmizip.com", items: [{ kind: "window.open", info: `ad ${i}` }] });
    }

    await waitFor(() => state.session["tab:7"]?.blocked === 30);

    const { log } = state.session["tab:7"];

    assert.equal(log.length, 25);
    assert.equal(log[0].info, "ad 29");
    assert.equal(log[0].host, "filmizip.com");
});

test("a frame inside a Filmizip tab is told to activate and gets the stylesheet", async () => {
    const { api, listeners, state } = fakeBackgroundApi();

    startBackground(api);

    const verdict = await dispatch(listeners, { type: "frameVerdict" }, { tab: FILMIZIP_TAB, frameId: 3 });

    assert.equal(verdict.active, true);
    assert.deepEqual(JSON.parse(JSON.stringify(state.insertedCss)), [{ tabId: 7, frameIds: [3], files: ["style.css"] }]);
});

test("a frame on any other website stays inert", async () => {
    const { api, listeners, state } = fakeBackgroundApi();

    startBackground(api);

    const verdict = await dispatch(listeners, { type: "frameVerdict" }, { tab: OTHER_TAB, frameId: 3 });

    assert.equal(verdict.active, false);
    assert.deepEqual(state.insertedCss, []);
});

test("network rules cover Filmizip by initiator and its open tabs by id", async () => {
    const { api, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB, OTHER_TAB] });

    startBackground(api);
    await waitFor(() => state.rules.length === 7 && state.sessionRules.length === 5);

    for (const rule of state.rules) {
        assert.equal(rule.action.type, "block");
        assert.deepEqual(rule.condition.initiatorDomains, ["filmizip.com", "vidmoly.biz"]);
        assert.equal(rule.condition.tabIds, undefined);
    }

    for (const rule of state.sessionRules) {
        assert.ok(rule.id > 100);
        assert.deepEqual(rule.condition.tabIds, [7]);
        assert.equal(rule.condition.initiatorDomains, undefined);
    }

    // Only the affiliate rules may stop a page from opening.
    for (const rule of state.rules) {
        assert.equal(rule.condition.resourceTypes.includes("main_frame"), rule.id === 4 || rule.id === 5 || rule.id === 6);
    }

    assert.ok(state.rules.find((rule) => rule.id === 1).condition.requestDomains.includes("popads.net"));
    assert.deepEqual(state.rules.find((rule) => rule.id === 5).condition.requestDomains, ["s.click.aliexpress.com"]);

    // The affiliate-landing rule must be a real RE2 pattern that catches the
    // redirects and leaves ordinary pages alone.
    const landing = new RegExp(state.rules.find((rule) => rule.id === 4).condition.regexFilter, "i");

    assert.ok(landing.test("https://casino.example/registration?token_name=x&s2s.req_id=1"));
    assert.ok(landing.test("https://bet.example/?btag=a1"));
    assert.ok(landing.test("https://www.aliexpress.com/item/1.html?aff_fcid=x&aff_trace_key=y"));
    assert.ok(!landing.test("https://filmizip.com/film/1?page=2"));
    assert.ok(!landing.test("https://x.example/?s2sXreq=1"));

    const monetag = new RegExp(state.rules.find((rule) => rule.id === 6).condition.regexFilter, "i");

    assert.ok(monetag.test("https://interlinecustomroofingllc.com/4/db08bdb3d7878e112d123a5aa6bfbc25?refer=https%3A%2F%2Ffilmizip.com%2F"));
    assert.ok(!monetag.test("https://filmizip.com/4/serial"));

    const library = state.rules.find((rule) => rule.id === 7);
    const libraryRe = new RegExp(library.condition.regexFilter, "i");

    assert.ok(libraryRe.test("https://llvpn.com/tag.min.js"));
    assert.ok(libraryRe.test("https://some-rotating.example/aclib.js?v=3"));
    assert.ok(!libraryRe.test("https://cdn.example/catalog.min.js"));
    // The dots are literal: a look-alike name does not match.
    assert.ok(!libraryRe.test("https://cdn.example/tagxmin.js"));
    assert.ok(!libraryRe.test("https://cdn.example/aclibxjs"));
    assert.deepEqual(library.condition.resourceTypes, ["script"]);
    assert.deepEqual(library.condition.excludedRequestDomains, ["filmizip.com", "vidmoly.biz"]);
});

test("tab rules follow Filmizip tabs as they open and close", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [OTHER_TAB] });

    startBackground(api);
    await waitFor(() => state.sessionUpdates >= 1);
    assert.deepEqual(state.sessionRules, []);

    state.tabs = [OTHER_TAB, FILMIZIP_TAB];
    listeners.tabUpdated.forEach((fn) => fn(7, { url: FILMIZIP_TAB.url }));
    await waitFor(() => state.sessionRules.length === 5);
    assert.deepEqual(state.sessionRules[0].condition.tabIds, [7]);

    state.tabs = [OTHER_TAB];
    listeners.tabRemoved.forEach((fn) => fn(7));
    await waitFor(() => state.sessionRules.length === 0);
    assert.deepEqual(state.sessionRules, []);
});

test("network rules follow the main switch and the network module", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ local: { enabled: false }, tabs: [FILMIZIP_TAB] });

    startBackground(api);
    await waitFor(() => state.ruleUpdates >= 1 && state.sessionUpdates >= 1);
    assert.deepEqual(state.rules, []);
    assert.deepEqual(state.sessionRules, []);

    state.local = { enabled: true, modules: { network: false } };
    listeners.storage.forEach((fn) => fn({ modules: {} }, "local"));
    await waitFor(() => state.ruleUpdates >= 2);
    assert.deepEqual(state.rules, []);

    state.local = { enabled: true };
    listeners.storage.forEach((fn) => fn({ enabled: {} }, "local"));
    await waitFor(() => state.rules.length === 7 && state.sessionRules.length === 5);
    assert.equal(state.rules.length, 7);
});

test("repeated start-up events never collide on rule ids, and old per-host scripts are removed", async () => {
    const { api, listeners, state } = fakeBackgroundApi({
        tabs: [FILMIZIP_TAB],
        legacyScripts: ["dynamic-isolated", "dynamic-main"]
    });

    startBackground(api);
    listeners.installed.forEach((fn) => fn());
    listeners.installed.forEach((fn) => fn());

    // Three rebuilds were queued; a duplicate id would reject one of them
    // and leave the rule set empty or short.
    await waitFor(() => state.ruleUpdates === 3 && state.sessionUpdates === 3);
    await tick(50);

    assert.equal(state.rules.length, 7);
    assert.equal(state.sessionRules.length, 7);
    assert.deepEqual(state.registered, []);
});

/** A new tab opened from `opener`, whose address arrives a moment later. */
async function openTab(listeners, opener, url, id = 20) {
    listeners.tabCreated.forEach((fn) => fn({ id, openerTabId: opener, url: "about:blank" }));
    // The address often lands before the opener check has finished.
    listeners.tabUpdated.forEach((fn) => fn(id, { url }));
}

test("closes a tab Filmizip opens onto another site and lists it", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB] });

    startBackground(api);
    await openTab(listeners, 7, "https://best.aliexpress.com/");
    await waitFor(() => state.session["tab:7"]?.blocked === 1);

    assert.deepEqual(state.closedTabs, [20]);
    assert.equal(state.session["tab:7"].log[0].kind, "ad tab closed");
    assert.equal(state.session["tab:7"].log[0].host, "best.aliexpress.com");
});

test("keeps a tab the user opened by clicking a visible link", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB] });

    startBackground(api);
    dispatch(listeners, { type: "userOpen" });
    await openTab(listeners, 7, "https://www.imdb.com/title/tt0111161/");
    await tick(100);

    assert.deepEqual(state.closedTabs, []);
});

test("keeps Filmizip's own pages opened in a new tab", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB] });

    startBackground(api);
    await openTab(listeners, 7, "https://filmizip.com/film/2");
    await tick(100);

    assert.deepEqual(state.closedTabs, []);
});

test("never touches tabs opened from other websites", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB, OTHER_TAB] });

    startBackground(api);
    await openTab(listeners, 9, "https://best.aliexpress.com/");
    await tick(100);

    assert.deepEqual(state.closedTabs, []);
});

test("leaves new tabs alone when the switch is off", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB], local: { modules: { tabs: false } } });

    startBackground(api);
    await openTab(listeners, 7, "https://best.aliexpress.com/");
    await tick(100);

    assert.deepEqual(state.closedTabs, []);
});

test("closes an ad tab even when Firefox does not name its opener (noopener links)", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB] });

    startBackground(api);

    // tabs.onCreated without openerTabId, as Firefox reports a noopener tab;
    // webNavigation names the source.
    listeners.tabCreated.forEach((fn) => fn({ id: 21, url: "about:blank" }));
    listeners.navigationTarget.forEach((fn) => fn({ tabId: 21, sourceTabId: 7, sourceFrameId: 4, url: "https://best.aliexpress.com/" }));

    await waitFor(() => state.closedTabs.length === 1);
    assert.deepEqual(state.closedTabs, [21]);
});

const USER_TAB = { id: 11, url: "https://www.films.example/watch/1" };

test("adding a site from the popup protects it like Filmizip", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [FILMIZIP_TAB, USER_TAB, OTHER_TAB] });

    startBackground(api);

    const result = await dispatch(listeners, { type: "setSite", host: "www.films.example", on: true }, {});

    assert.equal(result.ok, true);
    assert.deepEqual(state.local.sites, ["films.example"]);

    // Scripts registered for that site only, each behind the marker.
    const [isolated, main] = state.registeredScripts;

    assert.deepEqual(isolated.matches, ["*://films.example/*", "*://*.films.example/*"]);
    assert.deepEqual(isolated.js, ["site-marker.js", "content.js"]);
    assert.deepEqual(main.js, ["site-marker.js", "page-script.js"]);
    assert.equal(main.world, "MAIN");

    // Network rules and tab rules reach it.
    await waitFor(() => state.rules.length === 7 && state.sessionRules[0]?.condition.tabIds.length === 2);
    assert.deepEqual(state.rules[0].condition.initiatorDomains, ["filmizip.com", "vidmoly.biz", "films.example"]);
    assert.deepEqual([...state.sessionRules[0].condition.tabIds].sort((a, b) => a - b), [7, 11]);

    // Its player frames activate.
    const verdict = await dispatch(listeners, { type: "frameVerdict" }, { tab: USER_TAB, frameId: 2 });

    assert.equal(verdict.active, true);

    // Its ad tabs are closed.
    await openTab(listeners, 11, "https://best.aliexpress.com/", 30);
    await waitFor(() => state.closedTabs.length === 1);
    assert.deepEqual(state.closedTabs, [30]);
});

test("removing a site takes all of that back", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ tabs: [USER_TAB], local: { sites: ["films.example"] } });

    startBackground(api);
    await waitFor(() => state.registeredScripts.length === 2);

    await dispatch(listeners, { type: "setSite", host: "films.example", on: false }, {});

    assert.deepEqual(state.local.sites, []);
    assert.deepEqual(state.registeredScripts, []);

    const verdict = await dispatch(listeners, { type: "frameVerdict" }, { tab: USER_TAB, frameId: 2 });

    assert.equal(verdict.active, false);
});

test("a page can never add a site, and junk is refused", async () => {
    const { api, listeners, state } = fakeBackgroundApi();

    startBackground(api);

    // Sent from a content script: there is a sender.tab.
    assert.equal(dispatch(listeners, { type: "setSite", host: "evil.example", on: true }), undefined);

    for (const host of ["", "localhost", "a b.example", "filmizip.com", "x.filmizip.com", "*.example"]) {
        const result = await dispatch(listeners, { type: "setSite", host, on: true }, {});

        assert.equal(result.ok, false, host);
    }

    await tick(20);
    assert.equal(state.local.sites, undefined);
});
