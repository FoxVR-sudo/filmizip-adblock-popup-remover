/*
 * Popup & Overlay Blocker - by FoxVR-sudo
 * https://github.com/FoxVR-sudo/filmizip-adblock-popup-remover
 */

/**
 * MAIN-world script.
 *
 * Neutralises popunders and click traps that can only be reached from the
 * page's own JS realm. The manifest loads this file with "world": "MAIN", so
 * nothing is injected at runtime and no code is fetched.
 */
(() => {
    const HOSTNAME = window.location.hostname;

    /** Must match TRUSTED_HOSTS in content.js. */
    const TRUSTED_HOSTS = ["filmizip.com", "vidmoly.biz"];
    const IS_TRUSTED = TRUSTED_HOSTS.some((base) => HOSTNAME === base || HOSTNAME.endsWith(`.${base}`));

    // The manifest injects this into every frame of every site, because the
    // players' hosts rotate. Some other website's own page is left alone
    // entirely - nothing is patched there.
    if (window.top === window && !IS_TRUSTED) {
        return;
    }

    /**
     * Where the browser exposes the frame's ancestors, the top-level site is
     * known without asking anyone, and a frame on some other website can
     * leave before doing any work. Elsewhere the background decides.
     */
    const ancestors = window.location.ancestorOrigins;
    const topOrigin = ancestors && ancestors.length > 0 ? ancestors[ancestors.length - 1] : "";
    const TOP_HOST = (() => {
        try {
            return topOrigin ? new URL(topOrigin).hostname : "";
        } catch {
            return "";
        }
    })();

    if (TOP_HOST && !TRUSTED_HOSTS.some((base) => TOP_HOST === base || TOP_HOST.endsWith(`.${base}`))) {
        return;
    }

    const INSTALL_FLAG = "__popupBlockerInstalled__";

    if (window[INSTALL_FLAG]) {
        return;
    }

    Object.defineProperty(window, INSTALL_FLAG, {
        value: true,
        configurable: true,
        enumerable: false,
        writable: false
    });

    const IS_VIDMOLY = HOSTNAME === "vidmoly.biz" || HOSTNAME.endsWith(".vidmoly.biz");

    /**
     * All three flags are mirrored onto <html> by the isolated content script.
     *
     * With no flag written yet, a Filmizip or vidmoly frame counts as on, so
     * nothing slips through while storage resolves. A frame on any other host
     * counts as off: it may be an iframe on an unrelated website, and only
     * becomes active once the content script has confirmed it sits in a
     * Filmizip tab and written "on". The guards are still installed up front,
     * so a reference to window.open grabbed early is already the guarded one.
     */
    const isDisabled = () => {
        const flag = document.documentElement?.dataset.popupBlocker;

        return flag === undefined ? !IS_TRUSTED : flag === "off";
    };
    const isDebug = () => document.documentElement?.dataset.popupBlockerDebug === "on";

    /**
     * Read lazily rather than captured once: this script runs at
     * document_start, possibly before the content script has written the
     * attribute, and the user can flip a switch while the page is open.
     */
    const MODULE_FALLBACK = "ads,open,synthetic";

    function hasModule(name) {
        const value = document.documentElement?.dataset.popupBlockerModules ?? MODULE_FALLBACK;

        return value.split(",").includes(name);
    }

    const isActive = (name) => !isDisabled() && hasModule(name);

    const BLOCK_EVENT = "popup-blocker:blocked";

    /**
     * Reports a block to the isolated content script, which owns the badge and
     * the console output. The detail is a plain string so it survives Xray
     * vision between the page realm and the extension realm.
     */
    function reportBlocked(kind, info = "") {
        try {
            document.dispatchEvent(new CustomEvent(BLOCK_EVENT, { detail: `${kind}|${info}` }));
        } catch {
            // Reporting is diagnostics only - never let it break blocking.
        }
    }

    /**
     * Logs what got through. The content script only sees blocks, so this is
     * the one place a leaking popunder becomes visible.
     */
    function reportAllowed(kind, info) {
        if (isDebug()) {
            console.warn("%c[popup-blocker]", "color:#e67e22;font-weight:bold", `ALLOWED ${kind}`, info);
        }
    }

    const TRACKER_SRC = /videocdnmetrika|f\.php\?sid=/i;

    /**
     * Known ad/popunder hosts. Kept short on purpose - a domain list is
     * whack-a-mole and a real blocklist extension does it better. The
     * structural checks below are what catch an unknown network.
     */
    const AD_URL = /doubleclick|googlesyndication|adservice|popunder|popads|propeller|onclick(ads|per)|webls\.net/i;

    /**
     * Affiliate tracking parameters. A link carrying a click id is a paid
     * redirect, whatever the host is called. "s2s.*" is server-to-server
     * postback tracking and "btag" the betting affiliates' tag - both seen on
     * casino registration pages that leaked through as popunders. "aff_*"
     * covers the AliExpress family (aff_fcid, aff_trace_key, aff_platform).
     *
     * Kept in step with TRACKING_PARAM_RE2 in background.js.
     */
    const TRACKING_PARAM = /[?&](click_?id|zone_?id|sub_?id|spot_?id|campaign_?id|aff(_?id|_[a-z_]+)|pub_?id|btag|s2s\.[a-z_]+)=/i;

    function isCrossOrigin(url) {
        try {
            return new URL(String(url), window.location.href).origin !== window.location.origin;
        } catch {
            return false;
        }
    }

    // ---------------------------------------------------------------------
    // window.open
    // ---------------------------------------------------------------------

    const GESTURE_WINDOW_MS = 1000;

    // Not 0: performance.now() counts from page load, so a zero start would
    // treat the page's first second as "within a gesture" with none made.
    let lastGesture = -Infinity;
    let opensSinceGesture = 0;

    function noteGesture(event) {
        if (!event.isTrusted) {
            return;
        }

        lastGesture = performance.now();
        opensSinceGesture = 0;
    }

    for (const type of ["pointerdown", "mousedown", "keydown"]) {
        window.addEventListener(type, noteGesture, true);
    }

    const nativeOpen = window.open;

    /**
     * Allows only a same-origin window opened by a real user gesture, one per
     * gesture. Every popunder here is cross-origin, fires without a gesture,
     * or stacks several windows onto one click, so all three are refused.
     * Plain <a target="_blank"> links do not go through window.open and keep
     * working.
     */
    function guardedOpen(url = "", target, features) {
        if (!isActive("open")) {
            return nativeOpen.call(window, url, target, features);
        }

        const withinGesture = performance.now() - lastGesture < GESTURE_WINDOW_MS;

        let target_url = null;
        try {
            target_url = new URL(String(url), window.location.href);
        } catch {
            target_url = null;
        }

        const sameOrigin = target_url?.origin === window.location.origin;

        /**
         * A tab-under opens *this* page in a new tab and then navigates the
         * original one to the ad, which turns the same-origin allowance into a
         * hole. Reopening the page you are already on is never a real feature,
         * and neither is window.open("") - both are the same trick.
         */
        const stripHash = (href) => href.split("#")[0];
        const reopensSelf =
            !target_url || stripHash(target_url.href) === stripHash(window.location.href);

        const reason =
            (AD_URL.test(String(url)) && "ad url") ||
            (reopensSelf && "tab-under (reopens this page)") ||
            (!withinGesture && "no user gesture") ||
            (!sameOrigin && "cross-origin") ||
            (opensSinceGesture > 0 && "second window for one gesture");

        if (reason) {
            reportBlocked("window.open", `${String(url).slice(0, 120)} (${reason})`);
            return null;
        }

        opensSinceGesture += 1;
        reportAllowed("window.open", String(url).slice(0, 120));
        return nativeOpen.call(window, url, target, features);
    }

    function defineOpen(win) {
        Object.defineProperty(win, "open", {
            configurable: true,
            enumerable: true,
            get() {
                return guardedOpen;
            },
            set() {
                // Swallow the assignment so ad scripts cannot restore the
                // native window.open, but stay configurable so the property
                // can still be cleaned up.
                return true;
            }
        });
    }

    try {
        defineOpen(window);
    } catch {
        window.open = guardedOpen;
    }

    // ---------------------------------------------------------------------
    // Other realms
    //
    // Guarding this window's open is not enough: every same-origin frame
    // carries a pristine one. The standard popunder fallback is
    //
    //     document.body.appendChild(iframe); iframe.contentWindow.open(ad);
    //
    // and the frame is used synchronously, long before any content script
    // could be injected into it. So each same-origin frame realm gets the
    // same guard the moment the page can first reach it: when it is
    // inserted, and whenever contentWindow / contentDocument is read.
    // ---------------------------------------------------------------------

    /**
     * Prototype objects belong to one inner window, so a frame that navigates
     * gets fresh ones and is guarded again. The WindowProxy itself cannot be
     * the key - it stays the same object across navigations.
     */
    const guardedProtos = new WeakSet();

    const FRAME_TAGS = new Set(["iframe", "frame", "object"]);

    function guardFramesIn(node) {
        if (!node || (node.nodeType !== 1 && node.nodeType !== 11)) {
            return;
        }

        if (FRAME_TAGS.has(node.localName)) {
            guardRealm(node.contentWindow);
        }

        if (node.firstElementChild) {
            for (const frame of node.querySelectorAll("iframe, frame, object")) {
                guardRealm(frame.contentWindow);
            }
        }
    }

    function wrapGetter(proto, prop, after) {
        const descriptor = Object.getOwnPropertyDescriptor(proto, prop);

        if (!descriptor?.get) {
            return;
        }

        const nativeGet = descriptor.get;

        Object.defineProperty(proto, prop, {
            ...descriptor,
            get() {
                const value = nativeGet.call(this);
                after(value);
                return value;
            }
        });
    }

    /**
     * Wraps the DOM insertion methods so a frame is guarded the instant it
     * exists, which also covers window.frames[n] - that path never reads
     * contentWindow. On vidmoly the same hook stops tracker iframes before
     * they load.
     */
    function wrapInsertion(proto, name, nodeArgs) {
        const native = proto[name];

        if (typeof native !== "function") {
            return;
        }

        proto[name] = function insertionPatched(...args) {
            const nodes = nodeArgs === "all" ? args : args.slice(0, 1);

            nodes.forEach(neutralize);

            const result = native.apply(this, args);

            nodes.forEach(guardFramesIn);
            return result;
        };
    }

    /**
     * Legacy three-argument document.open(url, name, features) runs the
     * window-open steps internally and never touches window.open.
     */
    function wrapDocumentOpen(proto) {
        const nativeDocOpen = proto.open;

        proto.open = function documentOpenPatched(...args) {
            if (args.length >= 3) {
                return guardedOpen(args[0], args[1], args[2]);
            }

            return nativeDocOpen.apply(this, args);
        };
    }

    function guardRealm(win) {
        try {
            if (!win) {
                return;
            }

            if (win.open !== guardedOpen) {
                defineOpen(win);
            }

            const docProto = win.Document.prototype;

            if (guardedProtos.has(docProto)) {
                return;
            }

            guardedProtos.add(docProto);
            wrapDocumentOpen(docProto);
            wrapSynthetic(win);

            for (const ctor of [win.HTMLIFrameElement, win.HTMLFrameElement, win.HTMLObjectElement]) {
                if (!ctor) {
                    continue;
                }

                wrapGetter(ctor.prototype, "contentWindow", guardRealm);
                wrapGetter(ctor.prototype, "contentDocument", (doc) => guardRealm(doc?.defaultView));
            }

            wrapInsertion(win.Node.prototype, "appendChild", "first");
            wrapInsertion(win.Node.prototype, "insertBefore", "first");
            wrapInsertion(win.Node.prototype, "replaceChild", "first");

            for (const name of ["append", "prepend", "before", "after", "replaceWith"]) {
                wrapInsertion(win.Element.prototype, name, "all");
            }
        } catch {
            // Cross-origin frame: its window.open is not reachable from here,
            // so it is not a way around the guard either.
        }
    }

    // ---------------------------------------------------------------------
    // Click traps
    // ---------------------------------------------------------------------

    function describeTarget(element) {
        const anchor = element.closest("a");

        if (anchor instanceof HTMLAnchorElement) {
            return (anchor.getAttribute("href") || "").slice(0, 120);
        }

        return element.tagName.toLowerCase();
    }

    /** Returns { anchor, reason, trap? } when the click should be cancelled. */
    function blockReasonFor(element) {
        if (!(element instanceof Element)) {
            return null;
        }

        if (IS_VIDMOLY) {
            const iframe = element.closest("iframe");

            if (iframe instanceof HTMLIFrameElement && TRACKER_SRC.test(iframe.getAttribute("src") || "")) {
                return { anchor: null, reason: "tracker iframe" };
            }
        }

        const anchor = element.closest("a");

        if (!(anchor instanceof HTMLAnchorElement)) {
            return null;
        }

        const href = anchor.getAttribute("href") || "";
        const inlineHandler = [
            anchor.getAttribute("onclick") || "",
            anchor.getAttribute("onmouseup") || "",
            anchor.getAttribute("onmousedown") || ""
        ].join(" ");

        // "popup" on its own is not a signal: sites name their own lightboxes
        // openPopup(), showPopup() and so on, and matching those cancels the
        // page's real buttons.
        if (/window\.open|popunder/i.test(inlineHandler)) {
            return { anchor, reason: "inline popup handler" };
        }

        const newTab = anchor.getAttribute("target") === "_blank";

        if (newTab && (AD_URL.test(href) || TRACKING_PARAM.test(href))) {
            return { anchor, reason: "ad destination" };
        }

        if (isClickTrap(anchor, href, newTab)) {
            return { anchor, reason: "click trap", trap: true };
        }

        return null;
    }

    /**
     * A click trap is an anchor stretched over the content so any click lands
     * on it. "No text" alone is not enough: icon links draw themselves with a
     * CSS background and are labelled for screen readers, so the size check is
     * what separates a trap from a legitimate button.
     */
    function isClickTrap(anchor, href, newTab) {
        if (!newTab || !isCrossOrigin(href)) {
            return false;
        }

        if (anchor.textContent.trim() || anchor.querySelector("img, svg, picture, video")) {
            return false;
        }

        if (anchor.getAttribute("aria-label") || anchor.getAttribute("title")) {
            return false;
        }

        const rect = anchor.getBoundingClientRect();

        return rect.width >= window.innerWidth * 0.5 && rect.height >= window.innerHeight * 0.3;
    }

    const SAME_FRAME_TARGETS = new Set(["", "_self"]);

    const isTrustedHost = (host) => TRUSTED_HOSTS.some((base) => host === base || host.endsWith(`.${base}`));

    /**
     * Why a navigation started by script, not by the user's own click on a
     * link, should be refused - or null to let it through.
     *
     * Ad and affiliate destinations are refused wherever they go. Beyond
     * that, a script opening *another site* in a new tab is what an invisible
     * click-catcher does: a transparent div over the player whose handler
     * builds a link and calls .click() on it, with a destination as plain as
     * https://best.aliexpress.com/. Navigating the frame itself, or opening
     * this site or Filmizip, is left alone - sites build links in script for
     * their own pages and downloads all the time.
     */
    function syntheticBlockReason(href, target) {
        const text = String(href || "");

        if (AD_URL.test(text) || TRACKING_PARAM.test(text)) {
            return "ad destination";
        }

        let url;

        try {
            url = new URL(text, window.location.href);
        } catch {
            return null;
        }

        if ((url.protocol !== "http:" && url.protocol !== "https:") || url.hostname === HOSTNAME || isTrustedHost(url.hostname)) {
            return null;
        }

        const where = String(target || "").toLowerCase();

        if (SAME_FRAME_TARGETS.has(where) || ((where === "_top" || where === "_parent") && window.top === window)) {
            return null;
        }

        return "script opening another site";
    }


    /**
     * Circuit breaker.
     *
     * Cancelling a click is invisible to the user: if the guard starts matching
     * something it should not, the page simply stops responding and there is no
     * way to tell why. A burst of blocks is never legitimate - a popunder fires
     * once or twice - so past this rate the guard stands down for the rest of
     * the page and says so.
     */
    const BLOCK_BURST_LIMIT = 8;
    const BLOCK_BURST_WINDOW_MS = 10000;

    let blockTimes = [];
    let clickGuardTripped = false;

    function withinBudget() {
        const now = performance.now();

        blockTimes = blockTimes.filter((time) => now - time < BLOCK_BURST_WINDOW_MS);
        blockTimes.push(now);

        if (blockTimes.length <= BLOCK_BURST_LIMIT) {
            return true;
        }

        clickGuardTripped = true;
        reportBlocked("click guard stood down", `over ${BLOCK_BURST_LIMIT} blocked clicks in ${BLOCK_BURST_WINDOW_MS / 1000}s`);
        return false;
    }

    /**
     * Cancelling the click leaves the trap sitting on top of the page, so every
     * following click hits it too and nothing underneath is reachable. Killing
     * its pointer events hands the page back to the user.
     */
    function defuseTrap(anchor) {
        anchor.style.setProperty("pointer-events", "none", "important");
    }

    function blockClick(event) {
        if (clickGuardTripped || !isActive("clicks") || !(event.target instanceof Element)) {
            return;
        }

        const match = blockReasonFor(event.target);

        if (!match) {
            // A new-tab anchor that survived the checks is the most likely way
            // a popunder still gets through; surface it in debug mode.
            const anchor = event.target.closest('a[target="_blank"]');

            if (anchor) {
                reportAllowed("new-tab click", anchor.getAttribute("href") || "");
            }

            return;
        }

        if (!withinBudget()) {
            return;
        }

        if (match.trap && match.anchor) {
            defuseTrap(match.anchor);
        }

        reportBlocked(match.reason, describeTarget(event.target));

        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation();
    }

    document.addEventListener("click", blockClick, true);
    document.addEventListener("auxclick", blockClick, true);

    // ---------------------------------------------------------------------
    // Synthetic navigation
    //
    // anchor.click() and form.submit() are the paths a popunder uses once
    // window.open is taken away from it. form.submit() fires no event at
    // all, and while anchor.click() does dispatch an (untrusted) click, the
    // click guard above is a heuristic module that defaults to off. These
    // patches only refuse ad and affiliate destinations, so they are safe
    // to run by default under their own "synthetic" switch.
    // ---------------------------------------------------------------------

    function wrapSynthetic(win) {
        const anchorProto = win.HTMLAnchorElement.prototype;
        const nativeAnchorClick = anchorProto.click;

        /** Reports and returns true when the anchor's navigation is refused. */
        function refuseAnchor(anchor, how) {
            if (!isActive("synthetic")) {
                return false;
            }

            const href = anchor.getAttribute("href") || "";
            const reason = syntheticBlockReason(href, anchor.getAttribute("target"));

            if (!reason) {
                return false;
            }

            reportBlocked(how, `${href.slice(0, 120)} (${reason})`);
            return true;
        }

        anchorProto.click = function anchorClickPatched(...args) {
            return refuseAnchor(this, "synthetic anchor click") ? undefined : nativeAnchorClick.apply(this, args);
        };

        /**
         * anchor.dispatchEvent(new MouseEvent("click")) follows the link just
         * like anchor.click(), including on a link that was never attached to
         * the page, where no listener could see the event.
         */
        const eventTargetProto = win.EventTarget.prototype;
        const nativeDispatch = eventTargetProto.dispatchEvent;

        eventTargetProto.dispatchEvent = function dispatchEventPatched(event, ...rest) {
            if (event?.type === "click" && this?.localName === "a" && refuseAnchor(this, "synthetic click event")) {
                return false;
            }

            return nativeDispatch.call(this, event, ...rest);
        };

        const formProto = win.HTMLFormElement.prototype;

        for (const method of ["submit", "requestSubmit"]) {
            const native = formProto[method];

            if (typeof native !== "function") {
                continue;
            }

            formProto[method] = function formSubmitPatched(...args) {
                const action = this.getAttribute("action") || "";
                const reason = isActive("synthetic") && syntheticBlockReason(action, this.getAttribute("target"));

                if (reason) {
                    reportBlocked("form popunder", `${action.slice(0, 120)} (${reason})`);
                    return undefined;
                }

                return native.apply(this, args);
            };
        }
    }

    // ---------------------------------------------------------------------
    // Injected tracker iframes (vidmoly)
    // ---------------------------------------------------------------------

    /**
     * Keeps the node in the DOM - page code often reads back what it just
     * inserted - but stops it from loading and from receiving clicks.
     *
     * Tag checks rather than instanceof: the node may come from another
     * realm, whose HTMLIFrameElement is a different constructor.
     */
    function neutralize(node) {
        if (!IS_VIDMOLY || node?.localName !== "iframe" || !isActive("ads")) {
            return;
        }

        const src = node.getAttribute("src") || "";
        const style = node.getAttribute("style") || "";
        const isTracker = TRACKER_SRC.test(src);
        const isTinyFixed =
            /position:\s*fixed/i.test(style) &&
            /width:\s*[01](px)?\b/i.test(style) &&
            /height:\s*[01](px)?\b/i.test(style);

        if (!isTracker && !isTinyFixed) {
            return;
        }

        reportBlocked("injected iframe", src.slice(0, 120) || "(tiny fixed frame)");

        node.setAttribute("src", "about:blank");
        node.setAttribute("aria-hidden", "true");
        node.style.setProperty("display", "none", "important");
        node.style.setProperty("pointer-events", "none", "important");
    }

    // Installs the frame, document.open and insertion guards on this realm;
    // child realms are guarded as the page reaches them.
    guardRealm(window);
})();
