/*
 * Popup & Overlay Blocker - by FoxVR-sudo
 * https://github.com/FoxVR-sudo/filmizip-adblock-popup-remover
 */

/**
 * Runs just before content.js and page-script.js on a site the user added
 * from the popup. The background registers these scripts only for those
 * sites, so the flag tells the scripts that follow that this page's own top
 * frame is to be protected. The same scripts, injected everywhere by the
 * manifest, leave every other website's page alone.
 */
window.__popupBlockerUserSite__ = true;
