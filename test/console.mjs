// Release-gate step 5: the console must be SILENT — zero errors AND zero
// warnings — on every swept document, for the viewer page AND the extension
// service worker.
//
// Why this exists: diag-chrome / diag-dnr / diag-intercept / diag-csp each
// capture console output but filter to errors, so warnings were captured
// nowhere, and neither corpus sweep checked the console at all. This harness
// captures everything the gate asks for:
//   Runtime.exceptionThrown   uncaught errors / rejections
//   Runtime.consoleAPICalled  every console.* type, not just error
//   Log.entryAdded            browser-level entries (network, CSP, deprecations)
//   securitypolicyviolation   CSP violations, via a page listener
// on BOTH targets: the viewer tab and the extension's service worker (a separate
// CDP target, so it needs its own socket).
//
// Usage: node test/console.mjs <paper|--url=...> [--pages=N] [--all]
//   --pages=N  visit the first N pages (default 6; --all visits every page)
//   --label=X  name for the report line (use an rvNN alias for private docs)
//   --line     the line classifier option on; the report says whether its model loaded
//   --ext=DIR  another build of the extension, e.g. one without the model file,
//              which is what is published (with --line: nothing to load, and silent)
// Exit 1 if anything not on the UPSTREAM allowlist below is reported.

import { spawn } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { browserPath, extensionDir, killBrowser, devtoolsPort } from "./lib/env.mjs";
import { connect } from "./lib/cdp.mjs";

// Upstream-warning allowlist — two entries, each earned by a failing sweep.
//
// The vendored PDF.js can warn on real-world files for reasons that are not our
// bug (malformed embedded fonts, rebuilt xref, unsupported features), so the gate
// allows for such a list. It started with ten plausible patterns and every one of
// them excused NOTHING: measured across the whole public corpus, `loud` (the
// error/warning/exception count) is 0 on every document — and it still is, on
// all 14. The two entries below were each earned the hard way: a private paper
// failed the gate, and the message was then attributed to the vendored worker
// with --fxoff before anything was allowed. Speculative entries are pre-emptive
// permission to be noisy, which is precisely what an open "ignore warnings"
// rule would be — so there are none.
//
// To add one: run the sweep, let it FAIL, then add the narrowest pattern that
// matches the actual text, with a comment saying which document class it came
// from and why it is upstream rather than ours. Re-review the list every release;
// an entry that stops matching should be deleted, not kept "just in case".
//
// NOTE ON ANCHORING: Log.entryAdded messages arrive prefixed with their source
// ("worker: Warning: ..."), so a pattern anchored at ^Warning never matches. The
// first draft of this list was anchored that way and silently covered nothing
// while looking like coverage.
const UPSTREAM_ALLOW = [
  // PDF.js's font parser interpreting a broken TrueType hinting program in the
  // DOCUMENT's embedded font, reported from the worker thread — which our code
  // never touches. Verified upstream by --fxoff: byte-identical with reading
  // mode never enabled. Seen on private-corpus PDFs exported from a word
  // processor rather than built by LaTeX (no public corpus paper triggers it).
  /Warning: TT: (undefined function|invalid function id)/,
  // PDF.js declining to decode a stream the DOCUMENT declares as zero-length:
  // `makeFilter` in the worker warns `Empty "<filter>" stream.` when
  // `maybeLength === 0` (vendored pdf.worker.mjs, the `warn()` at the top of
  // that function). Nothing in this extension reads or rewrites streams.
  // Verified upstream by --fxoff on the private document that raised it: the
  // same message, from the same worker, with reading mode NEVER enabled. The
  // count is higher with reading mode on (24 vs 14) because a processed page is
  // rendered more than once — the same upstream warning repeated, not a new one.
  // Seen on a single private paper; no public corpus paper triggers it.
  // Narrowed to FlateDecode deliberately: another filter name showing up should
  // fail the gate and be looked at, not be pre-excused.
  /Warning: Empty "FlateDecode" stream\./,
];

const ARGV = process.argv.slice(2);
// --selftest: inject a warning and an error into BOTH targets and assert they
// were captured. A capture harness that captures nothing is indistinguishable
// from a silent console, so every real run should be preceded by one of these
// (and a low `captured` count on a document is a reason to re-check, not to
// celebrate).
const SELFTEST = ARGV.includes("--selftest");
// --fxoff: never enable reading mode. The control for "is this warning ours?" —
// anything that still appears is the stock PDF.js viewer talking about the
// document, not a consequence of our overlay.
const FXOFF = ARGV.includes("--fxoff");
const SELF = "fx-console-selftest";
const URL_ARG = ARGV.find((a) => a.startsWith("--url="))?.slice(6);
const PAGES = parseInt(ARGV.find((a) => a.startsWith("--pages="))?.slice(8) ?? "6", 10);
const ALL = ARGV.includes("--all");
const PAPERS = {
  "USENIX (baseline)": "https://yilud.me/usenixsecurity25-dong-yilu.pdf",
  "USENIX (code + algorithms)": "https://yilud.me/usenixsecurity24-tu.pdf",
  "USENIX (no cover page)": "https://yilud.me/AFC_Attacks_NSDI.pdf",
  "ACM acmart (full)": "https://yilud.me/Proteus-ccs24.pdf",
  "ACM acmart (short)": "https://yilud.me/SIB-Auth.pdf",
  "IEEE conference (stamped)": "https://yilud.me/a33-dong%20stamped.pdf",
  "IEEE journal": "https://arxiv.org/pdf/2502.04915",
  "NeurIPS": "https://arxiv.org/pdf/1706.03762",
  "LaTeX article (CM)": "https://arxiv.org/pdf/quant-ph/9508027",
  "5GCVerif": "https://yilud.me/5GCVerif-ccs23.pdf",
  "5GShield": "https://yilud.me/5GShield.pdf",
  "AFC-Diss": "https://yilud.me/afc_testing_DISS.pdf",
  "ACL": "https://yilud.me/2026.acl-long.2136.pdf",
  "UC-Scheme": "https://yilud.me/UC_Scheme.pdf",
  "Regression 2510.27394": "https://arxiv.org/pdf/2510.27394",
  "Regression 2603.06158": "https://arxiv.org/pdf/2603.06158",
  "Regression 2511.09227": "https://arxiv.org/pdf/2511.09227",
  "Regression 2511.00919": "https://arxiv.org/pdf/2511.00919",
};
const FILTER = URL_ARG
  ? (ARGV.find((a) => a.startsWith("--label="))?.slice(8) ?? "url")
  : (ARGV.find((a) => !a.startsWith("--") && !a.toLowerCase().endsWith(".exe")) ?? "USENIX (code + algorithms)");
const TARGET = URL_ARG ?? PAPERS[FILTER];
if (!TARGET) {
  console.error(`console: unknown template ${JSON.stringify(FILTER)}`);
  console.error(`  templates: ${Object.keys(PAPERS).join(", ")}`);
  console.error(`  or: --url=<pdf url> [--label=name]`);
  process.exit(2);
}

const EXT = ARGV.find((a) => a.startsWith("--ext="))?.slice(6) ?? extensionDir;
const LINE = ARGV.includes("--line");
let PORT = 0; // the free port the browser chose (lib/env.mjs devtoolsPort)
const userDataDir = join(tmpdir(), `fx-con-${process.pid}`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const http = async (p, m = "GET") => {
  PORT ||= await devtoolsPort(userDataDir, launched);
  return (await fetch(`http://127.0.0.1:${PORT}${p}`, { method: m })).json();
};

const launched = Date.now();
const browser = spawn(browserPath("edge"), [
  `--remote-debugging-port=0`, "--headless=new", "--no-first-run",
  "--no-default-browser-check", "--disable-sync", "--window-size=1400,1800",
  `--user-data-dir=${userDataDir}`, `--load-extension=${EXT}`,
  `--disable-extensions-except=${EXT}`, "about:blank",
], { stdio: "ignore" });

const msgs = [];
const sink = (m) => { if (m.text && m.text.trim()) msgs.push(m); };
/** The console-capture events of one target, as `{ where, level, text }`. */
const capture = (where) => (m) => {
  const p = m.params;
  if (m.method === "Runtime.consoleAPICalled") {
    const text = (p.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(" ");
    sink({ where, level: p.type, text });
  } else if (m.method === "Runtime.exceptionThrown") {
    const d = p.exceptionDetails ?? {};
    sink({ where, level: "exception", text: d.exception?.description ?? d.text ?? "exception" });
  } else if (m.method === "Log.entryAdded") {
    sink({ where, level: p.entry.level, text: `${p.entry.source}: ${p.entry.text}` });
  }
};

try {
  let version = null;
  for (let i = 0; i < 50 && !version; i++) { try { version = await http("/json/version"); } catch { await sleep(300); } }
  if (!version) throw new Error("debugger endpoint never came up");

  // The service worker target must be attached BEFORE the document loads, or its
  // startup messages are missed.
  let sw = null;
  for (let i = 0; i < 60 && !sw; i++) {
    const t = await http("/json/list");
    sw = t.find((x) => x.type === "service_worker" && x.url.includes("service-worker.mjs"));
    if (!sw) await sleep(300);
  }
  if (!sw) throw new Error("extension service worker never appeared");
  const extId = new URL(sw.url).hostname;
  const swConn = connect(sw.webSocketDebuggerUrl, { where: "service-worker", onEvent: capture("service-worker") });
  await swConn.ready;
  await swConn.send("Runtime.enable");
  await swConn.send("Log.enable");

  const tab = await http(`/json/new?chrome-extension://${extId}/vendor/pdfjs/web/viewer.html?file=${encodeURIComponent(TARGET)}`, "PUT");
  let modelLoaded = false;
  const onViewer = capture("viewer");
  const page = connect(tab.webSocketDebuggerUrl, { where: "viewer", onEvent: (m) => {
    if (m.method === "Network.responseReceived" && m.params.response.url.endsWith("/line-model.json")) modelLoaded = m.params.response.status === 200;
    onViewer(m);
  } });
  await page.ready;
  if (LINE) await page.send("Network.enable");
  await page.send("Runtime.enable");
  await page.send("Log.enable");
  await page.send("Page.enable");
  // CSP violations are a DOM event, not a CDP domain: report them via console.
  await page.send("Page.addScriptToEvaluateOnNewDocument", {
    source: `addEventListener("securitypolicyviolation", (e) => console.error("securitypolicyviolation: " + e.violatedDirective + " " + e.blockedURI));`,
  });
  await page.send("Page.reload");
  await sleep(3000);
  const extraAtStart = (await http("/json/list")).filter((t) => t.type === "page" && t.id !== tab.id && t.url.startsWith("chrome-extension://"));
  if (extraAtStart.length) console.log(`  EXTRA viewer at start: ${extraAtStart.length}, same URL as ours: ${extraAtStart.map((t) => t.url === tab.url).join(",")}`);

  const ev = async (expr) => {
    const r = await page.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    return r.result?.value;
  };
  if (!FXOFF) await ev(`new Promise((r) => chrome.storage.sync.set({ enabled: true, lineModel: ${LINE} }, r))`);
  await sleep(1500);

  let total = 0;
  for (let i = 0; i < 300; i++) {
    total = (await ev(`window.PDFViewerApplication?.pagesCount ?? 0`)) || 0;
    if (total > 0) break;
    await sleep(500);
  }
  if (total === 0) throw new Error("document failed to load (pagesCount remained 0)");

  const last = ALL ? total : Math.min(PAGES, total);
  // What the walk saw on the way: the viewer keeps only the last few pages'
  // text layers, so a document ending in more pages of bibliography than that
  // has no processed span left in the DOM when the walk stops — and was
  // scored "processed nothing" although every body page had been.
  let walkDone = 0, walkBest = 0, walkBestN = 0;
  for (let p = 1; p <= last; p++) {
    await ev(`window.PDFViewerApplication.page = ${p}`);
    await sleep(1200);
    if (FXOFF) continue;
    const w = await ev(`(() => { let best = 0, n = 0;
      const v = window.PDFViewerApplication.pdfViewer;
      for (let i = 0; i < v.pagesCount; i++) {
        const k = v.getPageView(i)?.textLayer?.div?.querySelectorAll(".fx-b").length ?? 0;
        if (k > n) { n = k; best = i + 1; }
      }
      return { done: document.querySelectorAll(".textLayer span[data-fx-done]").length, best, n }; })()`).catch(() => null);
    if (!w) continue;
    walkDone = Math.max(walkDone, w.done);
    if (w.n > walkBestN) { walkBestN = w.n; walkBest = w.best; }
  }

  // The page in view, once the engine has HANDLED it: every prose span
  // processed or carrying the reason it was left (same test as tables.mjs).
  // Read before that — the walk gives each page 1.2 s — and a document the
  // engine had not processed at all was reported "silent": its console was
  // never exercised by the thing this check exists to watch.
  let view = last; // the page the toggle check watches (moved below)
  const viewBolded = () => ev(`(() => { const d = window.PDFViewerApplication.pdfViewer.getPageView(${view - 1})?.textLayer?.div;
    return d ? d.querySelectorAll(".fx-b").length : -1; })()`);
  const handled = () => ev(`(() => {
    const d = window.PDFViewerApplication.pdfViewer.getPageView(${view - 1})?.textLayer?.div;
    if (!d) return null;
    let prose = 0, handled = 0;
    for (const s of d.querySelectorAll("span")) {
      if (s.matches(".fx-cite-c, .fx-ref-c, .fx-sp") || s.querySelector("span:not(.fx-cite-c):not(.fx-ref-c):not(.fx-sp)")) continue;
      if (((s.textContent || "").match(/[a-z]{2,}/g) || []).length < 2) continue;
      prose++;
      if (s.closest("[data-fx-done], [data-fx-keep], [data-fx-table]")) handled++;
    }
    return { prose, handled };
  })()`);
  if (!FXOFF) {
    for (let i = 0; i < 60; i++) {
      const st = await handled();
      if (st && (st.prose < 3 || st.handled === st.prose)) break;
      await sleep(500);
    }
  }

  // DOM assertion state after walking all visited pages
  let domState = null;
  if (!FXOFF) {
    domState = await ev(`(() => ({
      bolded: document.querySelectorAll('.textLayer .fx-b').length,
      processedSpans: document.querySelectorAll('.textLayer span[data-fx-done]').length,
      totalSpans: document.querySelectorAll('.textLayer span').length,
      refsCount: globalThis.__fxRefCount ?? 0,
      refPages: (globalThis.__fxRefPages ?? []).length,
      citesCount: document.querySelectorAll('.fx-cite-hit').length,
      fxOn: !!document.querySelector('#viewerContainer.fx-on'),
    }))()`);
  }

  // Toggle off and on: restore + re-process is where late errors surface —
  // and the page in view must get its emphasis BACK. Waited for (bounded) and
  // timed, not read once after a fixed sleep: read at 2.5 s it showed 0 runs
  // on 11 of 49 documents, which said nothing about whether they returned.
  let reprocessState = null;
  let reprocessMs = null;
  // Watched on the rendered page with the MOST emphasis, not whichever page
  // the walk ended on: that is usually the bibliography, which has none to
  // lose, and there the check was blind — with re-processing disabled
  // outright it still passed 7 of 14 documents.
  if (!FXOFF) {
    const live = await ev(`(() => { let best = 0, n = -1;
      const v = window.PDFViewerApplication.pdfViewer;
      for (let i = 0; i < v.pagesCount; i++) {
        const d = v.getPageView(i)?.textLayer?.div;
        const k = d ? d.querySelectorAll(".fx-b").length : -1;
        if (k > n) { n = k; best = i + 1; }
      }
      return { best, n }; })()`);
    // No emphasis on any page still rendered: go back to the best one the
    // walk passed.
    const best = live.n > 0 || !walkBest ? live.best : walkBest;
    if (best && best !== view) {
      view = best;
      await ev(`window.PDFViewerApplication.page = ${view}`);
      for (let i = 0; i < 60; i++) {
        const st = await handled();
        if (st && (st.prose < 3 || st.handled === st.prose)) break;
        await sleep(500);
      }
    }
  }
  const before = FXOFF ? -1 : await viewBolded();
  if (!FXOFF) {
    await ev(`new Promise((r) => chrome.storage.sync.set({ enabled: false }, r))`);
    await sleep(1500);
    const t0 = Date.now();
    await ev(`new Promise((r) => chrome.storage.sync.set({ enabled: true, lineModel: ${LINE} }, r))`);
    for (let i = 0; i < 120 && reprocessMs === null; i++) {
      await sleep(250);
      if ((await viewBolded()) >= before) reprocessMs = Date.now() - t0;
    }
    reprocessState = await ev(`(() => ({
      bolded: document.querySelectorAll('.textLayer .fx-b').length,
      processedSpans: document.querySelectorAll('.textLayer span[data-fx-done]').length,
      fxOn: !!document.querySelector('#viewerContainer.fx-on'),
    }))()`);
  }

  if (SELFTEST) {
    await ev(`console.warn("${SELF} page warning"); console.error("${SELF} page error"); 1`);
    await swConn.send("Runtime.evaluate", {
      expression: `console.warn("${SELF} sw warning"); console.error("${SELF} sw error"); 1`,
    });
    await sleep(1200);
    const got = (where, level) => msgs.some((m) => m.text.includes(SELF) && m.where === where && new RegExp(level, "i").test(m.level));
    const results = {
      "viewer/warning": got("viewer", "warning"),
      "viewer/error": got("viewer", "error"),
      "service-worker/warning": got("service-worker", "warning"),
      "service-worker/error": got("service-worker", "error"),
    };
    const missing = Object.entries(results).filter(([, ok]) => !ok).map(([k]) => k);
    console.log(`SELFTEST ${missing.length ? "FAIL — not captured: " + missing.join(", ") : "ok — all four channels capture"}`);
    if (missing.length) process.exitCode = 1;
  }

  const bad = msgs.filter((m) => {
    if (m.text.includes(SELF)) return false; // self-test noise, asserted above
    if (!/error|warning|exception|severe/i.test(m.level)) return false;
    return !UPSTREAM_ALLOW.some((re) => re.test(m.text));
  });
  // Count precisely: "allowed" means an error/warning-level message that an
  // UPSTREAM_ALLOW pattern excused — not info-level chatter and not the
  // self-test's own injections, both of which would inflate it into a
  // reassuring-looking number that means nothing.
  const real = msgs.filter((m) => !m.text.includes(SELF));
  const loud = real.filter((m) => /error|warning|exception|severe/i.test(m.level));
  const allowed = loud.length - bad.length;
  console.log(
    `${FILTER}: pages=${last}/${total} captured=${real.length} loud=${loud.length} allowed-upstream=${allowed} PROBLEMS=${bad.length}` +
    (domState ? ` [DOM: bolded=${domState.bolded} processedSpans=${domState.processedSpans} walk=${walkDone} refs=${domState.refsCount} cites=${domState.citesCount} fxOn=${domState.fxOn}${LINE ? ` line-model=${modelLoaded ? "loaded" : "not there"}` : ""}]` : "") +
    (reprocessState ? ` [Reprocess: bolded=${reprocessState.bolded} fxOn=${reprocessState.fxOn} in-view=${reprocessMs === null ? "not back after 30 s" : `${(reprocessMs / 1000).toFixed(1)} s`}]` : ""),
  );
  if (ARGV.includes("--json")) {
    console.log(`JSON_RESULT: ${JSON.stringify({
      label: FILTER,
      pages: total,
      visited: last,
      captured: real.length,
      loud: loud.length,
      allowed,
      problems: bad.length,
      badMessages: bad,
      domState,
      reprocessState,
    })}`);
  }
  // A very low capture count on a long document is either a genuinely silent
  // console or a half-wired harness, and the two look identical in a summary
  // line — so show what little WAS captured, at any level, rather than leaving
  // "captured=1" to be taken on trust. (--selftest proves the channels work.)
  if (real.length <= 2) {
    for (const m of real) console.log(`  (all captured) [${m.where}/${m.level}] ${m.text.slice(0, 180).replace(/\s+/g, " ")}`);
  }
  // What the allowlist excused, by entry: the list is reviewed every release, and
  // a bare count does not say which entry is still earning its place.
  for (const re of UPSTREAM_ALLOW) {
    const hits = loud.filter((m) => re.test(m.text));
    if (hits.length) console.log(`  (excused ${hits.length}x) ${re} e.g. [${hits[0].where}/${hits[0].level}] ${hits[0].text.slice(0, 120).replace(/\s+/g, " ")}`);
  }
  const seen = new Set();
  for (const m of bad) {
    const k = `${m.where}|${m.level}|${m.text.slice(0, 120)}`;
    if (seen.has(k)) continue;
    seen.add(k);
    console.log(`  [${m.where}/${m.level}] ${m.text.slice(0, 220).replace(/\s+/g, " ")}`);
  }
  if (bad.length) process.exitCode = 1;
  // Product outcomes of the toggle, and a run that exercised nothing.
  if (!FXOFF && before > 0 && reprocessMs === null) {
    const after = await viewBolded();
    // The failure has to explain itself: what the viewer and the engine were
    // doing when the emphasis did not come back.
    const why = await ev(`(() => {
      const v = window.PDFViewerApplication.pdfViewer, pv = v.getPageView(${view - 1});
      const layers = [];
      for (let i = 0; i < v.pagesCount; i++) { const d = v.getPageView(i)?.textLayer?.div; if (d?.childElementCount) layers.push(i + 1); }
      return { fxOn: !!document.querySelector("#viewerContainer.fx-on"), hidden: document.hidden,
        page: v.currentPageNumber, renderingState: pv?.renderingState, detail: pv?.detailView?.renderingState ?? null,
        layer: !!pv?.textLayer?.div?.childElementCount, done: document.querySelectorAll("span[data-fx-done]").length,
        masks: document.querySelectorAll(".fx-mask").length, renderedLayers: layers };
    })()`).catch((e) => ({ error: String(e).slice(0, 120) }));
    const what = `page ${view} had ${before} emphasis runs before reading mode was switched off and on, and ${after} 30 s after`;
    if (why?.hidden) {
      // Why hidden? Which targets the browser has open (another tab in front
      // would hide this one), and whether bringing the tab to the front makes
      // it visible again. Other tabs' URLs are reduced to scheme + host.
      try {
        const targets = (await http("/json/list")).filter((t) => t.type === "page")
          .map((t) => (t.id === tab.id ? "viewer(this)" : (() => { try { const u = new URL(t.url); return u.protocol === "chrome-extension:" ? "ext:" + u.pathname + u.search.replace(/file=[^&]*/, "file=…") + " opener=" + (t.openerId ? (t.openerId === tab.id ? "viewer" : "other") : "none") : u.protocol + "//" + u.host; } catch { return "?"; } })()));
        await page.send("Page.bringToFront");
        await sleep(1500);
        const after = await ev(`({ hidden: document.hidden, bolded: document.querySelectorAll(".textLayer .fx-b").length })`);
        console.log(`  HIDDEN diag: targets=${JSON.stringify(targets)} after bringToFront ${JSON.stringify(after)}`);
      } catch (e) { console.log(`  HIDDEN diag failed: ${String(e).slice(0, 100)}`); }
      // The harness's environment, not the product: the engine pauses in a
      // hidden tab by design until it is visible again (lib/env.mjs devtoolsPort).
      console.log(`  NO VERDICT — the viewer tab reported hidden, where the engine pauses by design (${what})`);
      process.exitCode = 75;
    } else {
      console.log(`  REPROCESS FAIL: ${what}`);
      process.exitCode = 1;
    }
    console.log(`  REPROCESS state: ${JSON.stringify(why)}`);
  }
  if (!FXOFF && (!domState || Math.max(domState.processedSpans, walkDone) === 0) && !process.exitCode) {
    // No verdict (75): the sweep retries it rather than scoring silence.
    console.log("  NO VERDICT — the engine processed no span of this document, so its console was not exercised");
    process.exitCode = 75;
  }
  try { swConn.ws.close(); page.ws.close(); } catch {}
} catch (e) {
  console.error("console harness error:", e.message || e);
  process.exitCode = 1;
} finally {
  killBrowser(browser);
  await sleep(500);
  try { rmSync(userDataDir, { recursive: true, force: true }); } catch {}
}
