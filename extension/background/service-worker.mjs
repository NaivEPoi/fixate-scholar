// FixateScholar background service worker: redirects PDF navigations into the
// bundled viewer using declarativeNetRequest dynamic rules (Chrome 128+,
// responseHeaders conditions), with a webNavigation fallback for file:// and
// a context-menu fallback for anything else.

import { BUILD } from "../build.mjs";
import { clearCached } from "../viewer/references/lookup-cache.mjs";
import { isLocalFileUrl, normalizeBypassUrl, urlsMatch } from "../viewer/settings-client.mjs";

const VIEWER = chrome.runtime.getURL("vendor/pdfjs/web/viewer.html");
// What a tab passes through on its way from the viewer to a web page.
const LEAVE = chrome.runtime.getURL("viewer/leave.html");

// Rule ids. 2xx = redirects, 3xx+ = per-origin user bypass, 5xx+ = per-URL
// user bypass: DYNAMIC rules, which the browser keeps across restarts. Session
// rules are gone at each start until this worker has run, and a PDF that opens
// the browser (a link in a mail) does not wait for it.
// SESSION rules: 7xx = addresses found to be web pages, 900 and up = rules for
// a single tab's next navigation, 200000 and up = rules for a private tab,
// until it closes.
const RULE_REDIRECT_PDF = 201;
const RULE_REDIRECT_OCTET = 202;
const RULE_REDIRECT_PDF_URL = 203;
const BYPASS_ORIGIN_BASE = 300;
const BYPASS_URL_BASE = 500;
// (The two sets count separately: a dynamic 700 and a session 700 are two rules.)
const PAGE_URL_BASE = 700; // two ids an address
const PAGE_URL_MAX = 100;
// This many hand-overs of one tab within this time are a loop.
const HAND_OVER_MAX = 3;
const HAND_OVER_MS = 60000;
const TAB_RULE_BASE = 900;
// A private window runs a worker of its own (manifest: "split") over the SAME
// set of rules, so its single-tab rules count from elsewhere.
const PRIVATE = !!chrome.extension?.inIncognitoContext;
const TAB_RULE_FIRST = TAB_RULE_BASE + (PRIVATE ? 100000 : 0);
const PRIVATE_TAB_BASE = 200000;

// Priorities. A .pdf ADDRESS is only a guess, so it is the weakest; an
// address that turned out to be a web page (7xx) outranks the guess but not
// the response headers, which know. So the file behind a sign-in page still
// opens here once the reader has signed in. The user's own bypasses (20 up)
// outrank all three.
const PRIORITY_URL_GUESS = 1;
const PRIORITY_PAGE_URL = 2;
const PRIORITY_HEADERS = 3;

// registerRules() is triggered from several events (onInstalled, onStartup, the
// top-level call below, and storage changes) that can fire close together. Run
// concurrently, each invocation would snapshot getDynamicRules() before any of
// them writes, then all try to ADD the same static rule ids — the later write
// fails with "Rule with id 203 does not have a unique ID". Serialize the calls
// so each read reflects the previous write (and so a failure can't break the
// chain or surface as an unhandled rejection).
let rulesChain = Promise.resolve();
function changeRules(change) {
  const done = rulesChain.then(change);
  rulesChain = done.catch(() => {});
  return done;
}
function registerRules() {
  return changeRules(applyRules).catch((e) =>
    console.warn("FixateScholar: failed to register DNR rules", e),
  );
}

async function applyRules() {
  // Master switch. When interception is off we register NO redirect rules, so
  // every PDF navigation reaches the browser's native viewer (and any other
  // PDF-handling extension / the built-in Gemini reading tools). We still issue
  // an updateDynamicRules whose removeRuleIds clears any managed rule left over
  // from when it was on, so flipping the switch takes effect immediately.
  const { intercept = true } = await chrome.storage.sync.get("intercept");

  const redirects = !intercept ? [] : [
    // Top-level navigations to a *.pdf URL: redirect at the request stage
    // (before any response exists), so the browser never receives a PDF
    // response on the tab for a download manager (IDM, FDM, …) to grab. This
    // also avoids a race with the header-stage rule below, which fires too
    // late to keep such tools from intercepting the navigation.
    {
      id: RULE_REDIRECT_PDF_URL,
      priority: PRIORITY_URL_GUESS,
      condition: {
        resourceTypes: ["main_frame"],
        excludedRequestMethods: ["post"],
        regexFilter: "^(https?://[^?#]*\\.pdf([?#].*)?)$",
      },
      action: {
        type: "redirect",
        redirect: { regexSubstitution: `${VIEWER}?file=\\1` },
      },
    },
    // Top-level navigations that return a PDF without a .pdf extension
    // (e.g. arxiv.org/pdf/1706.03762), matched on the response Content-Type —
    // including ones served with Content-Disposition: attachment. Nothing is
    // ever saved to disk just by opening a link; the viewer's toolbar
    // download button is the explicit way to save a copy.
    {
      id: RULE_REDIRECT_PDF,
      priority: PRIORITY_HEADERS,
      condition: {
        resourceTypes: ["main_frame"],
        excludedRequestMethods: ["post"],
        responseHeaders: [
          { header: "content-type", values: ["application/pdf*"] },
        ],
        regexFilter: "^(https?://.*)$",
      },
      action: {
        type: "redirect",
        redirect: { regexSubstitution: `${VIEWER}?file=\\1` },
      },
    },
    // Generic byte streams that are clearly PDF files by name.
    {
      id: RULE_REDIRECT_OCTET,
      priority: PRIORITY_HEADERS,
      condition: {
        resourceTypes: ["main_frame"],
        excludedRequestMethods: ["post"],
        responseHeaders: [
          {
            header: "content-type",
            values: ["application/octet-stream*"],
          },
        ],
        regexFilter: "^(https?://[^?#]*\\.pdf([?#].*)?)$",
      },
      action: {
        type: "redirect",
        redirect: { regexSubstitution: `${VIEWER}?file=\\1` },
      },
    },
  ];
  const bypasses = !intercept ? [] : [
    ...(await bypassOriginRules()),
    ...(await bypassUrlRules()),
  ];
  // removeRuleIds must be a SUPERSET of the ids we add: updateDynamicRules
  // removes the listed ids before adding, so naming an id we re-add makes it a
  // safe replace that can't collide with a copy a racing registration already
  // inserted. Existing managed ids are folded in too, clearing any stale bypass
  // rule for an origin that has since been removed.
  const existing = await chrome.declarativeNetRequest.getDynamicRules();
  const wanted = [...redirects, ...bypasses];
  // This runs every time the worker wakes, and a write goes to disk.
  if (sameRules(existing, wanted)) return;
  const removeRuleIds = [...new Set([...wanted, ...existing].map((r) => r.id))];
  const register = (addRules) =>
    chrome.declarativeNetRequest.updateDynamicRules({ removeRuleIds, addRules });
  try {
    await register(wanted);
  } catch (e) {
    // An update is all or nothing: one bypass entry the browser refuses would
    // leave a new session with no interception at all.
    console.warn("FixateScholar: a bypass entry was refused; none are applied", e);
    await register(redirects);
  }
}

/** Equal whatever the order of rules or of keys: the browser returns its own. */
function sameRules(a, b) {
  const canon = (v) =>
    Array.isArray(v) ? v.map(canon)
      : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon(v[k])]))
        : v;
  const text = (rules) => JSON.stringify([...rules].sort((x, y) => x.id - y.id).map(canon));
  return text(a) === text(b);
}

async function bypassOriginRules() {
  const { bypassOrigins = [] } = await chrome.storage.sync.get("bypassOrigins");
  return bypassOrigins
    .map((origin) => {
      if (!origin || typeof origin !== "string") return null;
      const domain = origin
        .trim()
        .replace(/^https?:\/\//i, "")
        .replace(/\/.*$/, "")
        .replace(/:\d+$/, "")
        .toLowerCase();
      return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(domain)
        ? domain
        : null;
    })
    .filter(Boolean)
    .slice(0, 100)
    .map((domain, i) => ({
      id: BYPASS_ORIGIN_BASE + i,
      priority: 20,
      condition: {
        resourceTypes: ["main_frame"],
        requestDomains: [domain],
      },
      action: { type: "allow" },
    }));
}

/** Filters for one address: a rule sees it with its #fragment. */
const exactly = (url) => [`|${url}|`, `|${url}#`];

async function bypassUrlRules() {
  const { bypassUrls = [] } = await chrome.storage.sync.get("bypassUrls");
  return bypassUrls
    .map((url) => normalizeBypassUrl(url))
    // Rule patterns must be ASCII; a URL the parser accepted always is.
    .filter((url) => /^https?:[\x21-\x7e]+$/i.test(url))
    .slice(0, 100)
    // The address itself, with a #fragment and, if it has no query, with one
    // after it. Not one regexFilter: those are refused past 2 KB compiled,
    // which a long signed link reaches.
    .flatMap((cleanUrl, i) =>
      [...exactly(cleanUrl), ...(cleanUrl.includes("?") ? [] : [`|${cleanUrl}?`])].map((urlFilter, j) => ({
        id: BYPASS_URL_BASE + 3 * i + j,
        priority: 25,
        condition: { resourceTypes: ["main_frame"], urlFilter },
        action: { type: "allow" },
      })),
    );
}

export async function clearUserCache() {
  try {
    await clearCached();
  } catch {}
}

chrome.runtime.onInstalled.addListener(async (details) => {
  registerRules();
  // This also runs when the BROWSER is updated, with the item still there.
  chrome.contextMenus.removeAll(() =>
    chrome.contextMenus.create({
      id: "fx-open-link",
      title: "Open link in FixateScholar",
      contexts: ["link"],
    }),
  );
  // Clear user cache when a new version is installed/updated to prevent breaking changes across versions.
  if (!details || details.reason === "install" || details.reason === "update") {
    await clearUserCache();
  }
});
chrome.runtime.onStartup.addListener(reopenEarlyTabs);
registerRules();

// The page that starts the browser (a link in a mail, a restored tab) can be asked
// for before the browser has applied this extension's rules, and a PDF then opens in
// the native viewer. Load such a tab once more: the rules decide, as for any other
// navigation. Nothing tells a native PDF tab from a web page, so this goes by the
// address: "pdf" anywhere in its path or query (x.pdf, /doi/epdf/…, ?format=pdf).
// A web page with such an address is loaded twice, once a browser start. A tab not
// loaded yet is left, since the rules are there by the time it is.
const LOOKS_LIKE_PDF = /pdf/i;
async function reopenEarlyTabs() {
  await registerRules();
  const { intercept = true } = await chrome.storage.sync.get("intercept");
  if (!intercept) return;
  const left = (await bypassOriginRules()).map((r) => r.condition.requestDomains[0]);
  for (const tab of await chrome.tabs.query({})) {
    if (tab.discarded || tab.status === "unloaded") continue;
    // Still on its way: only pendingUrl is set, and there is no page to reload.
    const url = tab.pendingUrl || tab.url || "";
    const address = URL.parse(url);
    if (address?.protocol === "file:") await openLocalPdf(url, tab.id).catch(() => {});
    if (!/^https?:$/.test(address?.protocol ?? "") || !LOOKS_LIKE_PDF.test(address.pathname + address.search)) continue;
    if (left.some((d) => address.hostname === d || address.hostname.endsWith(`.${d}`)) || await isBypassedUrl(url, tab.id)) continue;
    const again = tab.pendingUrl ? chrome.tabs.update(tab.id, { url }) : chrome.tabs.reload(tab.id);
    again.catch(() => {}); // closed meanwhile
  }
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "sync" && (changes.bypassOrigins || changes.bypassUrls || changes.intercept))
    registerRules();
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === "fx-open-link" && info.linkUrl) {
    if (!/^https?:/i.test(info.linkUrl) && !isLocalFileUrl(info.linkUrl)) return; // a file: link with a host is a UNC path (R55)
    await removeBypassUrl(info.linkUrl);
    chrome.tabs.create({
      url: `${VIEWER}?file=${encodeURIComponent(info.linkUrl)}`,
      index: tab ? tab.index + 1 : undefined,
    });
  }
});

export { normalizeBypassUrl, urlsMatch };

export async function removeBypassUrl(url) {
  const clean = normalizeBypassUrl(url);
  if (!clean || !(/^https?:/i.test(clean) || isLocalFileUrl(clean))) return;
  const { bypassUrls = [] } = await chrome.storage.sync.get("bypassUrls");
  const next = bypassUrls.filter((u) => !urlsMatch(u, clean));
  if (next.length !== bypassUrls.length) {
    await chrome.storage.sync.set({ bypassUrls: next });
  }
}

// The one navigation a "native" click lets through: that tab, that URL.
// Nothing is saved — the next open of the same PDF comes back to FixateScholar;
// a lasting bypass is the user's own entry in Options (bypassUrls). Held in
// storage.session, not a variable: the worker can be suspended before the
// navigation commits, and a lost record left the tab's allow rule in place.
// One key per tab, so two tabs leaving at once don't overwrite each other.
const bypassOnceKey = (tabId) => `bypassOnce:${tabId}`;

async function isBypassedUrl(url, tabId) {
  const key = bypassOnceKey(tabId);
  const once = (await chrome.storage.session.get(key))[key];
  if (once && urlsMatch(once, url)) return true;
  const { bypassUrls = [] } = await chrome.storage.sync.get("bypassUrls");
  return bypassUrls.some((u) => urlsMatch(u, url));
}

async function openLocalPdf(url, tabId) {
  const target = URL.parse(url);
  if (!target || !/\.pdf$/i.test(target.pathname) || !isLocalFileUrl(url)) return;
  // "Open in native viewer" re-navigates to the same file: URL — the DNR
  // allow rule cannot suppress this listener, so it checks the bypass here.
  if (await isBypassedUrl(url, tabId)) return;
  const { intercept = true } = await chrome.storage.sync.get("intercept");
  if (!intercept) return;
  if (!(await chrome.extension.isAllowedFileSchemeAccess())) return;
  // "#page=3" is for the viewer, which reads it off its own address.
  const { hash } = target;
  target.hash = "";
  await chrome.tabs.update(tabId, {
    url: `${VIEWER}?file=${encodeURIComponent(target.href)}${hash}`,
  });
}

// file://*.pdf — DNR can't see file: responses; rewrite the navigation.
chrome.webNavigation.onBeforeNavigate.addListener(
  (details) => { if (details.frameId === 0) openLocalPdf(details.url, details.tabId).catch(() => {}); }, // the tab closed meanwhile
  // Not pathSuffix: it is case-sensitive, and scanners write "SCAN.PDF".
  { url: [{ schemes: ["file"] }] },
);

// A rule for one tab's next navigation, removed when that ends (dropTabRules).
// An id of its own per tab: two tabs leaving at once used to share one, and the
// first to commit took the other's rule with it.
async function putTabRule(tabId, rule) {
  await changeRules(async () => {
    const all = await chrome.declarativeNetRequest.getSessionRules();
    const removeRuleIds = all.filter((r) => isNextRule(r, tabId)).map((r) => r.id);
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds,
      addRules: [{ id: freeId(all, TAB_RULE_FIRST), ...rule }],
    });
  });
}
const isTabRule = (rule, tabId) => rule.id >= TAB_RULE_BASE && !!rule.condition.tabIds?.includes(tabId);
const isNextRule = (rule, tabId) => rule.id < PRIVATE_TAB_BASE && isTabRule(rule, tabId);
function freeId(rules, id) {
  const used = new Set(rules.map((r) => r.id));
  while (used.has(id)) id++;
  return id;
}
function dropTabRules(tabId, which = isNextRule) {
  return changeRules(async () => {
    const all = await chrome.declarativeNetRequest.getSessionRules();
    const removeRuleIds = all.filter((r) => which(r, tabId)).map((r) => r.id);
    if (removeRuleIds.length) await chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds });
  }).catch(() => {});
}

// This tab's next navigation reaches the browser, whatever it is. Scoped to
// the TAB, not the URL: the navigation may be redirected (http to https, a
// gateway to its CDN), and an exact-URL rule let the redirect's target bounce
// back into the viewer.
const allowOnce = (tabId) =>
  putTabRule(tabId, {
    priority: 30,
    condition: { resourceTypes: ["main_frame"], tabIds: [tabId] },
    action: { type: "allow" },
  }).catch((e) => console.warn("FixateScholar: failed to update the one-time bypass", e));

// The viewer found a web page where the address promised a PDF
// (load-recovery.mjs), and the tab is about to go there. From now on, until
// the browser closes, that address is asked for like any other, and only an
// answer that really is a PDF is redirected.
//
// Which is also what stops this from going round: when the address is already
// on the list and the viewer is failing on it again, the server gives a PDF to
// a navigation and something else to the viewer, so the browser keeps it. A
// server that makes up a new address each time is never on the list; there the
// tab's hand-overs are counted.
//
// The list is one for all windows and outlives a private one, so an address
// from a private window is never put on it. There it is the TAB that no longer
// goes by the address, until it closes.
const handOversKey = (tabId) => `handOvers:${tabId}`; // when this tab was handed over, lately
async function letPageThrough(tabId, url) {
  const filters = exactly(url);
  const known = await changeRules(async () => {
    const all = await chrome.declarativeNetRequest.getSessionRules();
    if (PRIVATE) {
      if (all.some((r) => r.id >= PRIVATE_TAB_BASE && isTabRule(r, tabId))) return true;
      // Closing a private window's last tab ends this worker before it hears
      // of it; the rule left then names a tab that is gone.
      const open = new Set((await chrome.tabs.query({})).map((t) => t.id));
      await chrome.declarativeNetRequest.updateSessionRules({
        removeRuleIds: all.filter((r) => r.id >= PRIVATE_TAB_BASE && !open.has(r.condition.tabIds?.[0])).map((r) => r.id),
        addRules: [{
          id: freeId(all, PRIVATE_TAB_BASE),
          priority: PRIORITY_PAGE_URL,
          condition: { resourceTypes: ["main_frame"], tabIds: [tabId] },
          action: { type: "allow" },
        }],
      });
      return false;
    }
    const pages = all.filter((r) => r.id >= PAGE_URL_BASE && r.id < TAB_RULE_BASE);
    if (pages.some((r) => r.condition.urlFilter === filters[0])) return true;
    const key = handOversKey(tabId), now = Date.now();
    const { pageUrlNext = 0, [key]: before = [] } = await chrome.storage.session.get(["pageUrlNext", key]);
    const recent = [...before.filter((t) => now - t < HAND_OVER_MS), now];
    const first = PAGE_URL_BASE + 2 * (pageUrlNext % PAGE_URL_MAX); // the oldest makes room
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [first, first + 1],
      addRules: filters.map((urlFilter, j) => ({
        id: first + j,
        priority: PRIORITY_PAGE_URL,
        condition: { resourceTypes: ["main_frame"], urlFilter, isUrlFilterCaseSensitive: true },
        action: { type: "allow" },
      })),
    });
    await chrome.storage.session.set({ pageUrlNext: pageUrlNext + 1, [key]: recent });
    return recent.length >= HAND_OVER_MAX;
  });
  if (known) await allowOnce(tabId);
}

// Without "Allow access to file URLs" (off by default for a store install) the
// browser lets an extension navigate to NO file: URL — tabs.update and
// tabs.create reject with "Cannot navigate to a file URL without local file
// access", and the viewer can't set location or click a link to one either —
// so the "native" button did nothing on a local PDF. History is the one way back: the popup's
// "Open in FixateScholar" turns the tab's native view of the file into the
// viewer, leaving that view as the entry directly behind it.
//
// Per tab, from the commits: { url, behind }. A file: commit records the file;
// a FRESH viewer commit for that same file marks it behind (a fresh navigation
// lands on the entry right after the one it left), and so does a reload or a
// further fresh viewer commit for it — the viewer documents then sit, all
// same-origin, between the file and the current entry, and the viewer counts
// them when it steps back (openNatively). Anything else clears the mark,
// including a back/forward commit, which can't say which side the file is on.
const FILE_BEHIND_KEY = "fileBehind"; // { [tabId]: { url, behind } }

function nextFileBehind(entry, details) {
  if (/^file:/i.test(details.url)) return isLocalFileUrl(details.url) ? { url: details.url, behind: false } : null;
  if (!entry || !details.url.startsWith(VIEWER)) return null;
  if ((details.transitionQualifiers || []).includes("forward_back")) return null;
  let file = null;
  try {
    file = new URL(details.url).searchParams.get("file");
  } catch {}
  if (!file || !urlsMatch(file, entry.url)) return null;
  if (details.transitionType === "reload") return entry.behind ? entry : null;
  return { url: entry.url, behind: true };
}

// Commits can arrive together; serialize the read-modify-write so one update
// can't overwrite another's (the same reasoning as registerRules).
let fileBehindChain = Promise.resolve();
function updateFileBehind(change) {
  fileBehindChain = fileBehindChain
    .catch(() => {})
    .then(async () => {
      const { [FILE_BEHIND_KEY]: all = {} } = await chrome.storage.session.get(FILE_BEHIND_KEY);
      if (change(all)) await chrome.storage.session.set({ [FILE_BEHIND_KEY]: all });
    })
    .catch(() => {});
  return fileBehindChain;
}

const trackFileBehind = (details) =>
  updateFileBehind((all) => {
    const next = nextFileBehind(all[details.tabId], details);
    if (!next && !all[details.tabId]) return false;
    if (next) all[details.tabId] = next;
    else delete all[details.tabId];
    return true;
  });

chrome.tabs.onRemoved.addListener((tabId) => {
  updateFileBehind((all) => tabId in all && delete all[tabId]);
  chrome.storage.session.remove([bypassOnceKey(tabId), handOversKey(tabId)]).catch(() => {});
  dropTabRules(tabId, isTabRule);
});

// The bypassed navigation (or anything else) committed in that tab: the
// bypass is spent, so a reload or a later open is intercepted again.
chrome.webNavigation.onCommitted.addListener(async (details) => {
  if (details.frameId !== 0 || details.url.startsWith(LEAVE)) return; // still on its way
  await trackFileBehind(details);
  await chrome.storage.session.remove(bypassOnceKey(details.tabId)).catch(() => {});
  dropTabRules(details.tabId);
});

// ...or ended without one: stopped by the reader, or it was a download. Left in
// place, the rule sent the next PDF opened in that tab to the native viewer.
chrome.webNavigation.onErrorOccurred.addListener((details) => {
  if (details.frameId === 0) dropTabRules(details.tabId);
});

// A local file with no file access: back to the native view behind the
// viewer if that is what is there, otherwise report why nothing can happen.
// The VIEWER steps back (history.go), not chrome.tabs.goBack: the native
// view was left without a gesture on it, so the browser's history intervention
// marks it skippable and goBack jumps straight past it to whatever came before.
// A step the page itself takes is counted exactly (openNatively).
async function leaveForLocalFile(tabId, url) {
  await fileBehindChain;
  const { [FILE_BEHIND_KEY]: all = {} } = await chrome.storage.session.get(FILE_BEHIND_KEY);
  const entry = all[tabId];
  if (!entry?.behind || !urlsMatch(entry.url, url)) return { ok: false, reason: "file-access" };
  return { ok: true, back: true };
}

// Security: a message is acted on only from this extension's own pages.
const ownPage = (sender) =>
  sender.id === chrome.runtime.id && !!sender.url && sender.url.startsWith(chrome.runtime.getURL(""));

// Which files this worker was loaded from. The browser stores the worker's
// script at install and keeps running it across restarts, while an unpacked
// extension's files move on and its pages load from them as they are now —
// one such worker, installed in July, answered the viewer's bypass request
// through October, re-intercepting every local PDF the "native" button let
// through, and no fix since reached it. A worker from before this message
// answers nothing at all (the port closes with no response), which the viewer
// reads the same way: not current (overlay.mjs, workerIsCurrent).
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "fx-worker") return false;
  if (!ownPage(sender)) return false;
  sendResponse({ build: BUILD });
  return false;
});

// "Open in native viewer": escape to the browser's native viewer, once.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "fx-bypass-once" || !msg.url) return false;
  if (!ownPage(sender)) return false;

  const cleanUrl = normalizeBypassUrl(msg.url);
  const tabId = sender.tab?.id;
  if (!cleanUrl || !/^(https?|file):/i.test(cleanUrl) || tabId === undefined) return false;

  (async () => {
    if (/^file:/i.test(cleanUrl) && !(await chrome.extension.isAllowedFileSchemeAccess())) {
      sendResponse(await leaveForLocalFile(tabId, cleanUrl));
      return;
    }
    await chrome.storage.session.set({ [bypassOnceKey(tabId)]: cleanUrl });
    if (/^https?:/i.test(cleanUrl)) await allowOnce(tabId);
    await chrome.tabs.update(tabId, { url: cleanUrl });
    sendResponse({ ok: true });
  })().catch((e) => {
    console.warn("FixateScholar: could not open the native viewer", e);
    sendResponse({ ok: false, reason: String(e?.message || e) });
  });
  return true;
});

// The viewer leaves for the document's own address (load-recovery.mjs). It
// navigates itself, through viewer/leave.html and with location.replace, so
// that Back does not land on it again; here only the way is cleared.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type !== "fx-hand-over") return false;
  if (!ownPage(sender)) return false;
  const tabId = sender.tab?.id;
  if (msg.stay && tabId !== undefined) dropTabRules(tabId); // it is not leaving after all
  const url = normalizeBypassUrl(msg.url);
  if (tabId === undefined || !/^https?:[\x21-\x7e]+$/i.test(url)) return false;

  letPageThrough(tabId, url).then(
    () => sendResponse({ ok: true }),
    (e) => {
      console.warn("FixateScholar: could not clear the way to the page", e);
      sendResponse({ ok: false });
    },
  );
  return true;
});
