import { test } from "node:test";
import assert from "node:assert/strict";
import { loadContentScript, loadContentScriptInFrame, tick } from "./helpers.mjs";

test("mirrors the default switches onto <html>", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const root = win.document.documentElement;

    assert.equal(root.dataset.popupBlocker, "on");
    assert.equal(root.dataset.popupBlockerModules, "ads,open,synthetic,network,tabs");
});

test("puts back flags the page rewrites", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const root = win.document.documentElement;

    root.dataset.popupBlocker = "off";
    root.dataset.popupBlockerModules = "";
    await tick(10);

    assert.equal(root.dataset.popupBlocker, "on");
    assert.equal(root.dataset.popupBlockerModules, "ads,open,synthetic,network,tabs");
});

test("keeps the user's own choice to switch blocking off", async () => {
    const { win } = loadContentScript({ enabled: false });

    await tick(10);

    assert.equal(win.document.documentElement.dataset.popupBlocker, "off");
});

test("removes a known ad container", async () => {
    const { win, sent } = loadContentScript();

    await tick(10);

    const slot = win.document.createElement("ins");

    slot.className = "adsbygoogle";
    win.document.body.append(slot);
    await tick(300);

    assert.equal(slot.isConnected, false);
    const report = sent.find((message) => message.type === "blocked");

    assert.equal(report.host, "filmizip.com");
    // Round-tripped because the objects come from the jsdom realm.
    assert.deepEqual(JSON.parse(JSON.stringify(report.items)), [{ kind: "ad container", info: "ins.adsbygoogle" }]);
});

test("does nothing at all on another website's own page", async () => {
    const { win, sent } = loadContentScript({}, "https://news.example/article");

    await tick(10);

    assert.equal(win.document.documentElement.getAttribute("data-popup-blocker"), null);
    assert.deepEqual(sent, []);
});

test("a frame on an unknown host activates once its tab is confirmed as Filmizip", async () => {
    const { win, sent } = loadContentScriptInFrame({ active: true });

    await tick(20);

    assert.equal(sent[0].type, "frameVerdict");
    assert.equal(win.document.documentElement.dataset.popupBlocker, "on");
});

test("a frame on an unknown host outside Filmizip stays inert", async () => {
    const { win } = loadContentScriptInFrame({ active: false });

    await tick(20);

    assert.equal(win.document.documentElement.getAttribute("data-popup-blocker"), null);
});
