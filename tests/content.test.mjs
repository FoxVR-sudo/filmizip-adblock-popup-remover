import { test } from "node:test";
import assert from "node:assert/strict";
import { loadContentScript, loadContentScriptInFrame, tick, source } from "./helpers.mjs";

test("mirrors the default switches onto <html>", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const root = win.document.documentElement;

    assert.equal(root.dataset.popupBlocker, "on");
    assert.equal(root.dataset.popupBlockerModules, "ads,open,synthetic,network,tabs,traps");
});

test("puts back flags the page rewrites", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const root = win.document.documentElement;

    root.dataset.popupBlocker = "off";
    root.dataset.popupBlockerModules = "";
    await tick(10);

    assert.equal(root.dataset.popupBlocker, "on");
    assert.equal(root.dataset.popupBlockerModules, "ads,open,synthetic,network,tabs,traps");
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

/** jsdom has no layout; give an element the size it would have on screen. */
function sized(element, width, height) {
    element.getBoundingClientRect = () => ({ x: 0, y: 0, top: 0, left: 0, right: width, bottom: height, width, height });
    return element;
}

function overlayLink(win, { href = "https://best.aliexpress.com/", style = "opacity:0", text = "" } = {}) {
    const link = sized(win.document.createElement("a"), 1000, 700);

    link.href = href;
    link.target = "_blank";
    link.setAttribute("style", style);
    link.textContent = text;
    win.document.body.append(link);
    return link;
}

function click(win, target) {
    const event = new win.MouseEvent("click", { bubbles: true, cancelable: true });

    target.dispatchEvent(event);
    return event;
}

test("stops a click on an invisible page-sized link to another site", async () => {
    const { win, sent } = loadContentScript();

    await tick(10);

    const link = overlayLink(win);
    const event = click(win, link);

    assert.equal(event.defaultPrevented, true);
    assert.equal(link.style.pointerEvents, "none");
    assert.ok(sent.some((message) => message.type === "blocked" && message.items[0].kind === "invisible link"));
});

test("catches a transparent link that only has a transparent background", async () => {
    const { win } = loadContentScript();

    await tick(10);

    // Fully opaque element, but nothing in it to see.
    const link = overlayLink(win, { style: "background: transparent" });

    assert.equal(click(win, link).defaultPrevented, true);
});

test("defuses an invisible link before it is ever clicked", async () => {
    const { win, sent } = loadContentScript();

    await tick(10);

    const link = overlayLink(win);

    await tick(300);

    assert.equal(link.style.pointerEvents, "none");
    assert.ok(sent.some((message) => message.type === "blocked"));
});

test("leaves a visible link alone, however large", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const link = overlayLink(win, { style: "", text: "Watch the trailer" });

    assert.equal(click(win, link).defaultPrevented, false);
    assert.equal(link.style.pointerEvents, "");
});

test("leaves an invisible link to Filmizip itself alone", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const link = overlayLink(win, { href: "https://filmizip.com/film/2" });

    assert.equal(click(win, link).defaultPrevented, false);
});

test("leaves a small invisible link alone", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const link = sized(overlayLink(win), 40, 40);

    assert.equal(click(win, link).defaultPrevented, false);
});

test("re-defuses an invisible link whose style the page rewrote", async () => {
    const { win } = loadContentScript();

    await tick(10);

    const link = overlayLink(win);

    await tick(300);
    assert.equal(link.style.pointerEvents, "none");

    // The ad script re-arms the trap.
    link.setAttribute("style", "opacity:0");
    await tick(300);

    assert.equal(link.style.pointerEvents, "none");
});

test("a site the user added is protected like Filmizip", async () => {
    const { win, sent } = loadContentScript({}, "https://films.example/watch/1", { userSite: true });

    await tick(10);

    assert.equal(win.document.documentElement.dataset.popupBlocker, "on");
    assert.equal(sent.find((message) => message.type === "reset")?.host, "films.example");
});

test("the copy injected everywhere does not lock out the one registered for a user's site", async () => {
    const { win, sent } = loadContentScript({}, "https://films.example/watch/1");

    // The manifest's copy ran first and left; now the registered pair runs.
    win.eval(source("site-marker.js"));
    win.eval(source("content.js"));
    await tick(10);

    assert.equal(win.document.documentElement.dataset.popupBlocker, "on");
    assert.equal(sent.filter((message) => message.type === "reset").length, 1);
});
