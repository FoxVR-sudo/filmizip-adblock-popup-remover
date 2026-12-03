/*
 * Popup & Overlay Blocker - by FoxVR-sudo
 * https://github.com/FoxVR-sudo/filmizip-adblock-popup-remover
 */

/**
 * Isolated-world content script.
 *
 * Removes ad slots, click traps and full-screen ad interstitials that the page
 * injects at runtime. Everything that needs access to the page's own JS realm
 * (window.open, iframe injection) lives in page-script.js, which runs in the
 * MAIN world - no injection, no remote code.
 *
 * Where it runs: Filmizip serves its players from rotating domains, and the
 * players nest ad frames of yet other domains, so the manifest injects this
 * into every frame of every site. It does nothing unless it is inside a
 * Filmizip tab:
 *
 * - a top-level page on any other site returns at once, without touching
 *   the DOM
 * - a frame on an unknown host asks the background whether its tab is a
 *   Filmizip tab, and stays inert unless the answer is yes
 */
(() => {
    const ext = globalThis.browser ?? globalThis.chrome;

    if (window.__popupBlockerContentActive__) {
        return;
    }

    window.__popupBlockerContentActive__ = true;

    const HOSTNAME = window.location.hostname;
    const IS_TOP = window.top === window;
    const IS_VIDMOLY = HOSTNAME === "vidmoly.biz" || HOSTNAME.endsWith(".vidmoly.biz");

    /** Must match TRUSTED_HOSTS in page-script.js and STATIC_HOSTS in background.js. */
    const TRUSTED_HOSTS = ["filmizip.com", "vidmoly.biz"];
    const IS_TRUSTED = TRUSTED_HOSTS.some((base) => HOSTNAME === base || HOSTNAME.endsWith(`.${base}`));

    // Some other website's own page: nothing to do, not even an attribute.
    if (IS_TOP && !IS_TRUSTED) {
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

    /**
     * Containers that are unambiguously ad slots. Deliberately narrow:
     * substring matches such as [id*='ads'] also hit ids like "downloads".
     */
    const AD_SELECTORS = [
        ".adsbox",
        ".adsbygoogle",
        "[id^='div-gpt-ad']",
        "[class*='ad-slot']",
        "[class*='popunder']",
        "iframe[src*='doubleclick.net']",
        "iframe[src*='googlesyndication.com']",
        "iframe[src*='adservice']",
        "iframe[src*='videocdnmetrika']",
        "iframe[src*='f.php?sid=']"
    ];

    /** Ad and click-trap containers the vidmoly player wraps around the video. */
    const VIDMOLY_SELECTORS = ["#mg_vd", "#vj_vs", ".video_ad", ".adblock-overlay"];

    const REMOVE_SELECTORS = IS_VIDMOLY ? [...AD_SELECTORS, ...VIDMOLY_SELECTORS] : AD_SELECTORS;

    /** Wording used by "click here to continue" style interstitials. */
    const OVERLAY_TEXTS = [
        "close ad",
        "continue to site",
        "click allow",
        "allow notifications",
        "reklam"
    ];

    const OVERLAY_NAME = /popunder|pop-?up|interstitial|ad-?block|adsbox|ad-?overlay/i;

    /** Never remove the page shell or anything wrapping the actual player. */
    const PROTECTED_SELF = "html, head, body, main, article, video";
    const PLAYER_CONTENT = "video, #vplayer, iframe[allowfullscreen]";

    /** Full-viewport coverage thresholds for the overlay heuristic. */
    const OVERLAY_WIDTH_RATIO = 0.5;
    const OVERLAY_HEIGHT_RATIO = 0.4;

    const SCAN_THROTTLE_MS = 200;

    /** Reported by the MAIN-world script; detail is "kind|info" (Xray-safe string). */
    const BLOCK_EVENT = "popup-blocker:blocked";

    /**
     * Independently switchable subsystems.
     *
     * The two heuristic ones default to off. They judge page elements by shape
     * and naming rather than by an exact selector, which means they can and do
     * hit real page furniture; the narrow rules do not. Defaulting them off
     * keeps a first install harmless and makes each subsystem bisectable when
     * a site does break.
     */
    const MODULE_DEFAULTS = {
        ads: true,        // exact ad-container selectors
        open: true,       // window.open guard
        synthetic: true,  // anchor.click()/form.submit() to ad destinations
        network: true,    // ad network requests (enforced by the background)
        tabs: true,       // close ad tabs opened from Filmizip (enforced by the background)
        traps: true,      // invisible page-sized links to other sites
        overlays: false,  // full-screen interstitial heuristic
        clicks: false     // click traps and synthetic navigation
    };

    let modules = { ...MODULE_DEFAULTS };
    let disabled = false;
    let debugEnabled = false;

    /**
     * Elements already proven not to be overlays. getComputedStyle plus
     * getBoundingClientRect force layout, so each element is measured once and
     * only elements that are actually fixed/sticky stay eligible for re-checks.
     */
    const settled = new WeakSet();

    /**
     * Roots whose own attributes changed. An interstitial usually sits in the
     * DOM from the start and only becomes fixed when a class is added, so an
     * element that was settled earlier must be measured again - together with
     * its subtree, since a parent's class often drives the child's position.
     */
    const recheckRoots = new WeakSet();

    // -----------------------------------------------------------------------
    // Reporting
    // -----------------------------------------------------------------------

    function log(...args) {
        if (debugEnabled) {
            console.log("%c[popup-blocker]", "color:#c0392b;font-weight:bold", ...args);
        }
    }

    function send(message) {
        try {
            ext.runtime.sendMessage(message)?.catch?.(() => {});
        } catch {
            // No receiver (extension reloading) - reporting is cosmetic.
        }
    }

    /**
     * Sends what was blocked, not just how many, so the popup can list it.
     * Kinds and details are capped: the MAIN-world reports arrive through a
     * DOM event the page could also fire, and a page-made string should not
     * be able to bloat session storage.
     */
    function reportBlocked(items) {
        if (items.length === 0) {
            return;
        }

        send({
            type: "blocked",
            count: items.length,
            host: HOSTNAME,
            items: items.slice(0, 10).map(({ kind, info }) => ({
                kind: String(kind).slice(0, 40),
                info: String(info).slice(0, 160)
            }))
        });
    }

    /** Describes a node compactly enough to identify it in the console. */
    function describe(node) {
        const id = node.id ? `#${node.id}` : "";
        const cls = typeof node.className === "string" && node.className
            ? `.${node.className.trim().split(/\s+/).slice(0, 3).join(".")}`
            : "";
        const src = node.getAttribute?.("src");

        return `${node.tagName.toLowerCase()}${id}${cls}${src ? ` src=${src.slice(0, 80)}` : ""}`;
    }

    // -----------------------------------------------------------------------
    // Removal
    // -----------------------------------------------------------------------

    function isProtected(node) {
        return node.matches(PROTECTED_SELF) || node.querySelector(PLAYER_CONTENT) !== null;
    }

    function normalizeText(value) {
        return value.replace(/\s+/g, " ").trim().toLowerCase();
    }

    function eachMatch(roots, selector, callback) {
        for (const root of roots) {
            if (root instanceof Element && root.matches(selector)) {
                callback(root);
            }

            root.querySelectorAll?.(selector).forEach(callback);
        }
    }

    function removeAdContainers(roots) {
        const removed = [];

        for (const selector of REMOVE_SELECTORS) {
            eachMatch(roots, selector, (node) => {
                if (!node.isConnected || isProtected(node)) {
                    return;
                }

                log("removed ad container", describe(node), `(matched ${selector})`);
                removed.push({ kind: "ad container", info: describe(node) });
                node.remove();
            });
        }

        return removed;
    }

    /**
     * A blocking overlay is fixed or sticky, covers most of the viewport, sits
     * on a high stacking layer, and names or describes itself as an ad.
     *
     * The z-index signal is mandatory rather than one of three: an interstitial
     * has to outrank the page to block it, while a site's own large fixed
     * element that merely happens to be called something like "popup-menu" does
     * not. Treating those as interchangeable removed real page furniture.
     */
    function isBlockingOverlay(node) {
        const style = window.getComputedStyle(node);

        if (style.position !== "fixed" && style.position !== "sticky") {
            settled.add(node);
            return false;
        }

        if (style.display === "none" || style.visibility === "hidden") {
            return false;
        }

        const rect = node.getBoundingClientRect();
        const coversViewport =
            rect.width >= window.innerWidth * OVERLAY_WIDTH_RATIO &&
            rect.height >= window.innerHeight * OVERLAY_HEIGHT_RATIO;

        if (!coversViewport) {
            return false;
        }

        const zIndex = Number.parseInt(style.zIndex, 10);

        if (!Number.isFinite(zIndex) || zIndex < 1000) {
            return false;
        }

        const name = `${node.id} ${node.className}`;
        const text = normalizeText(node.textContent || "");

        return OVERLAY_NAME.test(name) || OVERLAY_TEXTS.some((pattern) => text.includes(pattern));
    }

    function removeOverlays(roots) {
        const removed = [];

        for (const root of roots) {
            const candidates = [];
            const recheck = recheckRoots.has(root);

            recheckRoots.delete(root);

            if (root instanceof HTMLElement) {
                candidates.push(root);
            }

            if (root instanceof Element || root === document) {
                candidates.push(...root.querySelectorAll("*"));
            }

            for (const node of candidates) {
                if (!(node instanceof HTMLElement) || !node.isConnected || (!recheck && settled.has(node))) {
                    continue;
                }

                if (isProtected(node)) {
                    settled.add(node);
                    continue;
                }

                if (isBlockingOverlay(node)) {
                    log("removed overlay", describe(node));
                    removed.push({ kind: "overlay", info: describe(node) });
                    node.remove();
                }
            }
        }

        return removed;
    }

    /** Interstitials lock the page by pinning overflow on html/body. */
    function unlockScroll() {
        document.documentElement.style.removeProperty("overflow");
        document.body?.style.removeProperty("overflow");
    }

    // -----------------------------------------------------------------------
    // Scheduling
    // -----------------------------------------------------------------------

    let pendingRoots = [];
    let pendingFullScan = false;
    let scanTimer = 0;
    let lastScan = 0;

    function runScan() {
        scanTimer = 0;
        lastScan = performance.now();

        const roots = pendingFullScan ? [document] : pendingRoots;
        pendingRoots = [];
        pendingFullScan = false;

        if (disabled || roots.length === 0) {
            return;
        }

        const removed = [
            ...(modules.ads ? removeAdContainers(roots) : []),
            ...(modules.overlays ? removeOverlays(roots) : []),
            ...(modules.traps ? defuseTrapsIn(roots) : [])
        ];

        if (removed.length > 0) {
            unlockScroll();
            reportBlocked(removed);
        }
    }

    function requestScan({ full = false, root = null, recheck = false } = {}) {
        if (disabled) {
            return;
        }

        if (full) {
            pendingFullScan = true;
        } else if (root) {
            if (recheck) {
                recheckRoots.add(root);
            }

            if (!pendingRoots.includes(root)) {
                pendingRoots.push(root);
            }
        }

        if (scanTimer) {
            return;
        }

        const wait = Math.max(0, SCAN_THROTTLE_MS - (performance.now() - lastScan));
        scanTimer = window.setTimeout(runScan, wait);
    }

    // -----------------------------------------------------------------------
    // State
    // -----------------------------------------------------------------------

    /**
     * The MAIN-world script and style.css both read this attribute, so the
     * toggle reaches CSS, DOM cleanup and the window.open guard through one
     * flag.
     */
    /**
     * The values this script last wrote. The flags live in DOM attributes the
     * page can also write, and a single
     * `document.documentElement.dataset.popupBlocker = "off"` from an ad
     * script would otherwise switch off the MAIN-world guard and style.css.
     */
    const flags = {
        "data-popup-blocker": "on",
        "data-popup-blocker-debug": "off",
        "data-popup-blocker-modules": ""
    };

    function writeFlag(name, value) {
        flags[name] = value;
        document.documentElement.setAttribute(name, value);
    }

    /** Puts back any flag the page changed; our own writes already match. */
    function reassertFlag(name) {
        const root = document.documentElement;

        if (name in flags && root.getAttribute(name) !== flags[name]) {
            log(`page changed ${name}, restoring`);
            root.setAttribute(name, flags[name]);
        }
    }

    function applyState(isDisabled) {
        disabled = isDisabled;
        writeFlag("data-popup-blocker", isDisabled ? "off" : "on");

        if (!isDisabled) {
            requestScan({ full: true });
        }
    }

    function applyDebug(isDebug) {
        debugEnabled = isDebug;
        writeFlag("data-popup-blocker-debug", isDebug ? "on" : "off");
    }

    /** Mirrored onto <html> so the MAIN-world script reads the same switches. */
    function applyModules(next) {
        modules = { ...MODULE_DEFAULTS, ...(next || {}) };
        writeFlag(
            "data-popup-blocker-modules",
            Object.entries(modules)
                .filter(([, on]) => on)
                .map(([name]) => name)
                .join(",")
        );
    }

    async function readSettings() {
        try {
            return await ext.storage.local.get(["enabled", "debug", "modules"]);
        } catch {
            // Treat an unreadable preference as the default: blocking on, quiet.
            return {};
        }
    }

    /**
     * Whether a clicked link is one the user can actually see and meant to
     * follow. A click trap is the opposite: an invisible or page-sized anchor
     * with nothing in it, laid over the content so any click lands on it.
     */
    // -----------------------------------------------------------------------
    // Invisible links
    //
    // Once window.open is taken away, popunder scripts lay a transparent link
    // over the player: every click "on the video" is a click on the ad. The
    // signature is narrow - page-sized, invisible, pointing at another site -
    // and a real link never has all three, so this runs by default.
    // -----------------------------------------------------------------------

    function opacityOf(element) {
        let opacity = 1;

        for (let node = element; node instanceof Element; node = node.parentElement) {
            const style = window.getComputedStyle(node);

            if (style.visibility === "hidden" || style.display === "none") {
                return 0;
            }

            opacity *= Number.parseFloat(style.opacity || "1");

            if (opacity < 0.1) {
                return opacity;
            }
        }

        return opacity;
    }

    function alphaOf(color) {
        if (color === "transparent") {
            return 0;
        }

        const match = /rgba?\(([^)]+)\)/.exec(color);
        const parts = match ? match[1].split(/[\s,/]+/).filter(Boolean) : [];

        return parts.length >= 4 ? Number.parseFloat(parts[3]) : 1;
    }

    /** Nothing in it a person could see: no legible text, no visible media. */
    function looksEmpty(anchor) {
        if (opacityOf(anchor) < 0.1) {
            return true;
        }

        const style = window.getComputedStyle(anchor);
        const legibleText =
            anchor.textContent.trim() !== "" &&
            alphaOf(style.color) >= 0.1 &&
            Number.parseFloat(style.fontSize || "16") > 2;

        if (legibleText) {
            return false;
        }

        for (const media of anchor.querySelectorAll("img, svg, picture, video, canvas")) {
            const rect = media.getBoundingClientRect();

            if (rect.width > 2 && rect.height > 2 && opacityOf(media) >= 0.1) {
                return false;
            }
        }

        return true;
    }

    /**
     * The link may be a zero-size inline box with a stretched child doing the
     * covering, so the largest of the two counts.
     */
    function coversPage(anchor, hit = null) {
        const rects = [anchor.getBoundingClientRect()];

        if (hit && hit !== anchor) {
            rects.push(hit.getBoundingClientRect());
        }

        if (anchor.firstElementChild) {
            rects.push(anchor.firstElementChild.getBoundingClientRect());
        }

        return rects.some(
            (rect) => rect.width >= window.innerWidth * 0.5 && rect.height >= window.innerHeight * 0.3
        );
    }

    function leadsElsewhere(anchor) {
        try {
            const url = new URL(anchor.href, window.location.href);

            if (url.protocol !== "http:" && url.protocol !== "https:") {
                return false;
            }

            return url.hostname !== HOSTNAME && !TRUSTED_HOSTS.some((base) => url.hostname === base || url.hostname.endsWith(`.${base}`));
        } catch {
            return false;
        }
    }

    function isInvisibleTrap(anchor, hit = null) {
        return leadsElsewhere(anchor) && coversPage(anchor, hit) && looksEmpty(anchor);
    }

    /** Lets clicks fall through to whatever the link was laid over. */
    function defuse(anchor) {
        anchor.style.setProperty("pointer-events", "none", "important");
        anchor.dataset.popupBlockerDefused = "";
    }

    /**
     * Ad scripts re-arm their traps: they rewrite the link's style, which
     * wipes our pointer-events, or swap in a fresh link a moment after the
     * first click. So a link already defused is checked again whenever its
     * pointer-events are no longer ours, and reported only the first time.
     */
    function defuseTrapsIn(roots) {
        const found = [];

        eachMatch(roots, "a[href]", (anchor) => {
            if (!anchor.isConnected) {
                return;
            }

            const seen = "popupBlockerDefused" in anchor.dataset;

            if (seen && anchor.style.getPropertyValue("pointer-events") === "none") {
                return;
            }

            if (!isInvisibleTrap(anchor)) {
                return;
            }

            defuse(anchor);

            if (!seen) {
                log("defused invisible link", anchor.href);
                found.push({ kind: "invisible link", info: anchor.href });
            } else {
                log("re-defused invisible link", anchor.href);
            }
        });

        return found;
    }

    /**
     * The click itself, for a trap laid down between two scans. Registered on
     * window in the capture phase at document_start, so it runs before any
     * handler the page adds.
     */
    function stopTrapClick(event) {
        if (disabled || !modules.traps || !(event.target instanceof Element)) {
            return;
        }

        const anchor = event.target.closest("a[href]");

        if (!anchor || !isInvisibleTrap(anchor, event.target)) {
            return;
        }

        event.preventDefault();
        event.stopImmediatePropagation();
        defuse(anchor);
        log("blocked click on invisible link", anchor.href);
        reportBlocked([{ kind: "invisible link", info: anchor.href }]);
    }

    function looksIntentional(anchor) {
        const style = window.getComputedStyle(anchor);

        if (Number(style.opacity) < 0.1 || style.visibility === "hidden") {
            return false;
        }

        const rect = anchor.getBoundingClientRect();
        const coversPage = rect.width >= window.innerWidth * 0.5 && rect.height >= window.innerHeight * 0.3;
        const hasContent =
            anchor.textContent.trim() !== "" ||
            anchor.querySelector("img, svg, picture, video") !== null ||
            anchor.hasAttribute("aria-label") ||
            anchor.hasAttribute("title");

        return hasContent && !coversPage;
    }

    /**
     * Tells the background that the user deliberately opened a link in a new
     * tab, so that tab is not taken for a popunder and closed. Only real
     * clicks count, and only on links that look like links.
     */
    function noteUserOpen(event) {
        if (!event.isTrusted || !(event.target instanceof Element)) {
            return;
        }

        const anchor = event.target.closest("a[href]");

        if (!anchor) {
            return;
        }

        const newTab =
            anchor.target === "_blank" || event.button === 1 || event.ctrlKey || event.metaKey || event.shiftKey;

        if (newTab && looksIntentional(anchor)) {
            send({ type: "userOpen" });
        }
    }

    function start() {
        window.addEventListener("click", stopTrapClick, true);
        window.addEventListener("auxclick", stopTrapClick, true);
        document.addEventListener("click", noteUserOpen, true);
        document.addEventListener("auxclick", noteUserOpen, true);

        // Blocking starts on, so there is no unblocked window while storage resolves.
        applyState(false);
        applyDebug(false);
        applyModules(null);

        if (IS_TOP) {
            send({ type: "reset", host: HOSTNAME });
        }

        readSettings().then(({ enabled, debug, modules: stored }) => {
            applyDebug(debug === true);
            applyModules(stored);
            applyState(enabled === false);
            log(`ready on ${HOSTNAME}${IS_TOP ? "" : " (subframe)"}`);
        });

        ext?.storage?.onChanged?.addListener((changes, area) => {
            if (area !== "local") {
                return;
            }

            if ("debug" in changes) {
                applyDebug(changes.debug.newValue === true);
            }

            if ("modules" in changes) {
                applyModules(changes.modules.newValue);
            }

            if ("enabled" in changes) {
                applyState(changes.enabled.newValue === false);
            }
        });

        // The MAIN-world script cannot reach runtime.sendMessage, so it reports
        // each block through a DOM event that this script forwards to the badge.
        document.addEventListener(BLOCK_EVENT, (event) => {
            const detail = String(event.detail || "");
            const split = detail.indexOf("|");
            const kind = split < 0 ? detail : detail.slice(0, split);
            const info = split < 0 ? "" : detail.slice(split + 1);

            log(`blocked ${kind}`, info);
            reportBlocked([{ kind, info }]);
        });

        const observer = new MutationObserver((mutations) => {
            for (const mutation of mutations) {
                if (mutation.type === "childList") {
                    for (const node of mutation.addedNodes) {
                        if (node instanceof Element) {
                            requestScan({ root: node });
                        }
                    }
                } else if (mutation.target === document.documentElement && mutation.attributeName in flags) {
                    reassertFlag(mutation.attributeName);
                } else if (mutation.attributeName === "style" && mutation.target.localName === "a" && modules.traps) {
                // A trap re-armed by rewriting its style.
                requestScan({ root: mutation.target });
            } else if (mutation.attributeName === "style" && !modules.overlays) {
                    // Players rewrite inline styles many times a second; only the
                    // overlay heuristic cares about them.
                    continue;
                } else if (mutation.target instanceof Element) {
                    requestScan({ root: mutation.target, recheck: true });
                }
            }
        });

        observer.observe(document.documentElement, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["class", "id", "src", "href", "style", ...Object.keys(flags)]
        });

        // Popunder overlays sometimes appear on the first click without a DOM
        // change the observer would catch; the throttle keeps this cheap.
        document.addEventListener("click", () => requestScan({ full: true }), true);
        window.addEventListener("load", () => requestScan({ full: true }), { once: true });
    }

    // -----------------------------------------------------------------------
    // Start-up
    // -----------------------------------------------------------------------

    if (IS_TRUSTED) {
        start();
        return;
    }

    /**
     * A frame on a host we cannot name in advance - a rotating player, or an
     * ad frame inside one. The MAIN-world guard here treats a missing
     * data-popup-blocker as "off", so nothing is blocked until the background
     * confirms that this frame sits in a Filmizip tab; it then also injects
     * style.css into this frame. A player's popunder needs a click, which
     * comes long after this round trip.
     */
    (async () => {
        try {
            const verdict = await ext.runtime.sendMessage({ type: "frameVerdict" });

            if (verdict?.active) {
                start();
            }
        } catch {
            // No background (extension reloading) - stay inert.
        }
    })();
})();
