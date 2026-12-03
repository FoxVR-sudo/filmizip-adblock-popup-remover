import { test } from "node:test";
import assert from "node:assert/strict";
import { fakeBackgroundApi, startBackground, tick } from "./helpers.mjs";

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
    await tick(300);

    assert.deepEqual(state.session["tab:7"], {
        host: "filmizip.com",
        frames: { "player.example": true, "ads.example": false },
        active: ["filmizip.com", "player.example"],
        blocked: 5
    });
    assert.equal(state.badge[7], "5");
});

test("the badge count survives the event page being unloaded", async () => {
    const session = { "tab:7": { host: "filmizip.com", frames: {}, active: [], blocked: 5 } };
    const { api, listeners, state } = fakeBackgroundApi({ session });

    startBackground(api);
    dispatch(listeners, { type: "blocked", count: 1 });
    await tick(100);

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

    await tick(300);

    assert.equal(state.duplicateErrors, 0);
    assert.deepEqual(state.registered.sort(), ["dynamic-isolated", "dynamic-main"]);
    // Neither the optional wildcard nor a manifest-covered origin is registered.
    assert.deepEqual(state.matches, ["*://player.example/*"]);
});
