import { test } from "node:test";
import assert from "node:assert/strict";
import { loadPageScript } from "./helpers.mjs";

const AD = "https://ads.example/landing";

test("blocks a cross-origin window.open on the page itself", () => {
    const { win, opened } = loadPageScript();

    assert.equal(win.open(AD), null);
    assert.deepEqual(opened, []);
});

test("guards window.open inside a freshly inserted about:blank iframe", () => {
    const { win, opened } = loadPageScript();
    const frame = win.document.createElement("iframe");

    win.document.body.appendChild(frame);

    assert.equal(frame.contentWindow.open(AD), null);
    assert.deepEqual(opened, []);
});

test("guards a frame reached through window.frames, which skips contentWindow", () => {
    const { win, opened } = loadPageScript();

    win.document.body.append(win.document.createElement("iframe"));

    assert.equal(win.frames[win.frames.length - 1].open(AD), null);
    assert.deepEqual(opened, []);
});

test("guards frames nested inside a guarded frame", () => {
    const { win, opened } = loadPageScript();
    const outer = win.document.createElement("iframe");

    win.document.body.appendChild(outer);

    const inner = outer.contentDocument.createElement("iframe");

    outer.contentDocument.body.appendChild(inner);

    assert.equal(inner.contentWindow.open(AD), null);
    assert.deepEqual(opened, []);
});

test("routes three-argument document.open through the guard", () => {
    const { win, opened } = loadPageScript();

    assert.equal(win.document.open(AD, "_blank", ""), null);
    assert.deepEqual(opened, []);
});

test("blocks a scripted click on an affiliate link", () => {
    const { win, blocked } = loadPageScript();
    const link = win.document.createElement("a");

    link.href = "https://shop.example/?click_id=42";
    link.target = "_blank";
    link.click();

    assert.ok(blocked.some((detail) => detail.startsWith("synthetic anchor click|")));
});

test("lets a scripted click on an ordinary link through", () => {
    const { win, blocked } = loadPageScript();
    const link = win.document.createElement("a");

    // A hash link, because jsdom cannot perform a real navigation.
    link.href = "#episodes";
    link.click();

    assert.deepEqual(blocked, []);
});

test("stands down when the blocker is switched off", () => {
    const { win, opened } = loadPageScript();

    win.document.documentElement.dataset.popupBlocker = "off";

    assert.notEqual(win.open(AD), null);
    assert.deepEqual(opened, [AD]);
});

// Runs right after page load on purpose: performance.now() is still under a
// second there, which is exactly when a zero-initialised gesture clock let
// every open through.
test("refuses window.open without a user gesture even when same-origin", () => {
    const { win, opened, blocked } = loadPageScript();

    assert.equal(win.open("/film/2"), null);
    assert.deepEqual(opened, []);
    assert.match(blocked[0], /no user gesture/);
});

test("blocks a scripted click on a casino sign-up carrying s2s tracking", () => {
    const { win, blocked } = loadPageScript();
    const link = win.document.createElement("a");

    link.href = "https://casino.example/registration?token_name=abc&s2s.req_id=123";
    link.target = "_blank";
    link.click();

    assert.ok(blocked.some((detail) => detail.startsWith("synthetic anchor click|")));
});

test("blocks a scripted click on an AliExpress affiliate link", () => {
    const { win, blocked } = loadPageScript();
    const link = win.document.createElement("a");

    link.href = "https://www.aliexpress.com/item/1.html?aff_fcid=abc&aff_trace_key=def&aff_platform=link-c-tool";
    link.target = "_blank";
    link.click();

    assert.ok(blocked.some((detail) => detail.startsWith("synthetic anchor click|")));
});

test("leaves another website's own page completely untouched", () => {
    const { win, opened } = loadPageScript("https://news.example/article");

    assert.notEqual(win.open(AD), null);
    assert.deepEqual(opened, [AD]);
});

function scriptedLink(win, href, target = "_blank") {
    const link = win.document.createElement("a");

    link.href = href;
    link.target = target;
    return link;
}

test("blocks a click-catcher's scripted link to a plain shop page", () => {
    const { win, blocked } = loadPageScript();

    scriptedLink(win, "https://best.aliexpress.com/").click();

    assert.match(blocked[0], /^synthetic anchor click\|.*script opening another site/);
});

test("blocks the same link fired through dispatchEvent", () => {
    const { win, blocked } = loadPageScript();
    const link = scriptedLink(win, "https://best.aliexpress.com/");
    const result = link.dispatchEvent(new win.MouseEvent("click", { bubbles: true, cancelable: true }));

    assert.equal(result, false);
    assert.match(blocked[0], /^synthetic click event\|/);
});

test("lets scripts open Filmizip's own pages and navigate the frame itself", () => {
    const { win, blocked } = loadPageScript();

    scriptedLink(win, "#own-page").click();
    scriptedLink(win, "https://cdn.example/file.mp4", "_self").dispatchEvent(new win.MouseEvent("click"));

    assert.deepEqual(blocked, []);
});

test("guards a site the user added, just like Filmizip", () => {
    const { win, opened } = loadPageScript("https://films.example/watch/1", { userSite: true });

    assert.equal(win.open(AD), null);
    assert.deepEqual(opened, []);
});
