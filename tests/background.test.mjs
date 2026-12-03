import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeBackgroundApi, startBackground, tick, waitFor } from "./helpers.mjs";

const TAB = { tab: { id: 7 } };

function dispatch(listeners, message, sender = TAB) {
    for (const listener of listeners.message) {
        listener(message, sender);
    }
}

test("concurrent reports from several frames are all kept", async () => {
    const { api, listeners, state } = fakeBackgroundApi();

    startBackground(api);

    dispatch(listeners, { type: "reset", host: "filmizip.com" });

    for (let i = 0; i < 5; i += 1) {
        dispatch(listeners, { type: "blocked", count: 1 });
    }

    dispatch(listeners, { type: "announce", host: "filmizip.com", top: true, frames: [{ host: "player.example", major: true }] });
    dispatch(listeners, { type: "announce", host: "player.example", top: false, frames: [{ host: "ads.example", major: false }] });
    await waitFor(() => state.session["tab:7"]?.active.length === 2 && state.session["tab:7"].blocked === 5);

    assert.deepEqual(state.session["tab:7"], {
        host: "filmizip.com",
        frames: { "player.example": true, "ads.example": false },
        active: ["filmizip.com", "player.example"],
        blocked: 5,
        log: []
    });
    assert.equal(state.badge[7], "5");
});

test("the badge count survives the event page being unloaded", async () => {
    const session = { "tab:7": { host: "filmizip.com", frames: {}, active: [], blocked: 5 } };
    const { api, listeners, state } = fakeBackgroundApi({ session });

    startBackground(api);
    dispatch(listeners, { type: "blocked", count: 1 });
    await waitFor(() => state.badge[7] !== undefined);

    assert.equal(state.badge[7], "6");
});

test("overlapping permission events never register the same script twice", async () => {
    const { api, listeners, state } = fakeBackgroundApi({
        origins: ["*://*/*", "*://filmizip.com/*", "*://player.example/*"],
        manifestMatches: ["*://filmizip.com/*"]
    });

    startBackground(api);

    for (const listener of [...listeners.installed, ...listeners.added, ...listeners.added]) {
        listener();
    }

    // Four rebuilds were queued (start-up, install, two grants); assert only
    // once all of them are done, not in the middle of one.
    await waitFor(() => state.registerCalls === 4 && state.ruleUpdates === 4);

    assert.equal(state.duplicateErrors, 0);
    assert.deepEqual(state.registered.sort(), ["dynamic-isolated", "dynamic-main"]);
    // Neither the optional wildcard nor a manifest-covered origin is registered.
    assert.deepEqual(state.matches, ["*://player.example/*"]);
});

test("blocks ad networks only for requests from Filmizip and granted players", async () => {
    const { api, state } = fakeBackgroundApi({
        origins: ["*://*/*", "*://filmizip.com/*", "*://player.example/*"],
        manifestMatches: ["*://filmizip.com/*"]
    });

    startBackground(api);
    await waitFor(() => state.rules.length === 5);

    for (const rule of state.rules) {
        assert.equal(rule.action.type, "block");
        assert.deepEqual(rule.condition.initiatorDomains.sort(), ["filmizip.com", "player.example", "vidmoly.biz"]);
        // Only the affiliate-landing rule may stop a page from opening.
        assert.equal(rule.condition.resourceTypes.includes("main_frame"), rule.id === 4 || rule.id === 5);
    }

    assert.ok(state.rules.find((rule) => rule.id === 1).condition.requestDomains.includes("popads.net"));
    assert.deepEqual(state.rules.find((rule) => rule.id === 5).condition.requestDomains, ["s.click.aliexpress.com"]);

    // The affiliate-landing rule must be a real RE2 pattern that catches the
    // casino redirect and leaves ordinary pages alone.
    const landing = new RegExp(state.rules.find((rule) => rule.id === 4).condition.regexFilter, "i");

    assert.ok(landing.test("https://casino.example/registration?token_name=x&s2s.req_id=1"));
    assert.ok(landing.test("https://bet.example/?btag=a1"));
    assert.ok(landing.test("https://www.aliexpress.com/item/1.html?aff_fcid=x&aff_trace_key=y"));
    assert.ok(!landing.test("https://filmizip.com/film/1?page=2"));
    assert.ok(!landing.test("https://x.example/?s2sXreq=1"));
});

test("network rules follow the main switch and the network module", async () => {
    const { api, listeners, state } = fakeBackgroundApi({ local: { enabled: false } });

    startBackground(api);
    await tick(200);
    assert.deepEqual(state.rules, []);

    state.local = { enabled: true, modules: { network: false } };
    listeners.storage.forEach((fn) => fn({ modules: {} }, "local"));
    await tick(200);
    assert.deepEqual(state.rules, []);

    state.local = { enabled: true };
    listeners.storage.forEach((fn) => fn({ enabled: {} }, "local"));
    await waitFor(() => state.rules.length === 5);
    assert.equal(state.rules.length, 5);
});

test("keeps a capped, newest-first log of what was blocked", async () => {
    const { api, listeners, state } = fakeBackgroundApi();

    startBackground(api);
    dispatch(listeners, { type: "reset", host: "filmizip.com" });

    for (let i = 0; i < 30; i += 1) {
        dispatch(listeners, { type: "blocked", count: 1, host: "filmizip.com", items: [{ kind: "window.open", info: `ad ${i}` }] });
    }

    await waitFor(() => state.session["tab:7"]?.blocked === 30);

    const { log, blocked } = state.session["tab:7"];

    assert.equal(blocked, 30);
    assert.equal(log.length, 25);
    assert.equal(log[0].info, "ad 29");
    assert.equal(log[0].host, "filmizip.com");
});
