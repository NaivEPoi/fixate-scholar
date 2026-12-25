// Font-mode × bold-weight matrix check. For each (fontMode, boldWeight)
// combination: apply the settings live (storage change → engine restore +
// re-process), then measure page-wide health — width residual vs the PDF's
// own item widths, collapsed word-spacing, same-line span overlaps — and
// capture a region screenshot per combo.
//
// PASS = no combo shows a word JAM (inter-word gap < 0.12em), a NARROW gap
// (< 0.20em) or a same-line span OVERLAP, and every combo actually measured
// spans. EXIT 1 otherwise — until R41 this printed its table and exited 0
// whatever was in it, so "jams = 0, narrow = 0 across all 18 combinations"
// (R39) was a number somebody had to read rather than a check that could fail.
// Usage: node test/matrix-fonts.mjs [paper] [page] [--browser=chrome|edge] [--zoom=N] [--find="text"]
//        node test/matrix-fonts.mjs --url=<pdf> [--page=N] [--label=name]   # any document, headless Edge
// With --url the run is headless (no window) on a port and profile of its own,
// so test/sweep.mjs can drive it over the public corpus; screenshots are named
// by --label. Without it, the original two-paper run in a visible window.
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { browserPath, profileDir, devtoolsPort, killBrowser } from "./lib/env.mjs";

const POS = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const opt = (n) => process.argv.slice(2).find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3);
const URLV = opt("url") ?? null;
const LABEL = (opt("label") ?? "doc").replace(/[^A-Za-z0-9._-]/g, "_");
const FILTER = POS[0] ?? "USENIX (code + algorithms)";
// Any document has prose on page 2; page 14 is the two papers' own.
const PAGE = parseInt(opt("page") ?? POS[1] ?? (URLV ? "2" : "14"), 10);
const ZOOMV = parseFloat(process.argv.slice(2).find((a) => a.startsWith("--zoom="))?.slice(7) ?? "1.25");
const BROWSER = process.argv.slice(2).find((a) => a.startsWith("--browser="))?.slice(10) ?? (URLV ? "edge" : "chrome");
const NEEDLE = JSON.stringify(process.argv.slice(2).find((a) => a.startsWith("--find="))?.slice(7) ?? "We address");
const PAPERS = {
  "USENIX (baseline)": "https://yilud.me/usenixsecurity25-dong-yilu.pdf",
  "USENIX (code + algorithms)": "https://yilud.me/usenixsecurity24-tu.pdf",
};
const MATRIX = [];
for (const fontMode of ["original", "atkinson", "inter", "literata", "lexend", "source-serif-4"])
  for (const boldWeight of [500, 700, 900]) MATRIX.push({ fontMode, boldWeight });

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
mkdirSync(join(root, "test", "out", "matrix"), { recursive: true });
const EXT = join(root, "extension");
let PORT = 9226;
const UDD = URLV ? profileDir(`matrix-${LABEL}-${process.pid}`) : profileDir(`matrix-${BROWSER}`, { persistent: true });
const SINCE = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const http = async (p, m = "GET") => (await fetch(`http://127.0.0.1:${PORT}${p}`, { method: m })).json();

const EXE = browserPath(BROWSER === "edge" ? "edge" : "chrome");
const browser = spawn(EXE, [
  `--remote-debugging-port=${URLV ? 0 : PORT}`, ...(URLV ? ["--headless=new"] : []),
  ...(BROWSER === "edge" ? [`--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`] : ["--enable-unsafe-extension-debugging"]),
  `--user-data-dir=${UDD}`,
  "--no-first-run", "--no-default-browser-check", "--disable-sync",
  "--window-size=1500,1100", "--window-position=40,40", "about:blank",
], { stdio: "ignore" });

const wsReq = (ws, pending) => (method, params = {}) => new Promise((resolve, reject) => {
  const id = ++pending.n;
  pending.map.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const connect = (url) => new Promise((resolve, reject) => {
  const ws = new WebSocket(url);
  const pending = { n: 0, map: new Map() };
  ws.onopen = () => resolve({ ws, send: wsReq(ws, pending) });
  ws.onerror = () => reject(new Error("ws error"));
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && pending.map.has(m.id)) {
      const { resolve, reject } = pending.map.get(m.id);
      pending.map.delete(m.id);
      m.error ? reject(new Error(m.error.message)) : resolve(m.result);
    }
  };
});

try {
  if (URLV) PORT = await devtoolsPort(UDD, SINCE);
  let version = null;
  for (let i = 0; i < 60 && !version; i++) { try { version = await http("/json/version"); } catch { await sleep(400); } }
  console.log("Browser:", version.Browser);
  let extId = null;
  if (BROWSER !== "edge") {
    const b = await connect(version.webSocketDebuggerUrl);
    extId = (await b.send("Extensions.loadUnpacked", { path: EXT })).id;
  }
  let swTarget = null;
  for (let i = 0; i < 50 && !swTarget; i++) {
    const t = await http("/json/list");
    swTarget = t.find((x) => x.type === "service_worker" && x.url.includes("service-worker.mjs") && (!extId || x.url.includes(extId)));
    if (!swTarget) await sleep(300);
  }
  let presetOk = false;
  try {
    const sw = await connect(swTarget.webSocketDebuggerUrl);
    await Promise.race([
      sw.send("Runtime.evaluate", { expression: `new Promise((r) => chrome.storage.sync.set({ enabled: true, fontMode: "original", boldWeight: 600 }, r))`, awaitPromise: true }),
      sleep(5000).then(() => { throw new Error("sw eval timeout"); }),
    ]);
    presetOk = true;
  } catch (e) { console.log("sw preset failed (" + e.message + ") — will enable from the page"); }

  const tab = await http(`/json/new?about:blank`, "PUT");
  const p = await connect(tab.webSocketDebuggerUrl);
  await p.send("Page.enable");
  const TARGET = URLV ?? PAPERS[FILTER];
  await p.send("Page.navigate", { url: URLV ? `chrome-extension://${extId ?? new URL(swTarget.url).hostname}/vendor/pdfjs/web/viewer.html?file=${encodeURIComponent(URLV)}` : TARGET });
  await sleep(5000);
  const ev = async (expr) => {
    const r = await p.send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error((r.exceptionDetails.exception?.description || "").slice(0, 300));
    return r.result.value;
  };
  for (let i = 0; i < 4; i++) {
    const where = await ev("location.href.slice(0, 60)").catch(() => "?");
    if (where.startsWith("chrome-extension://")) break;
    console.log("not on viewer yet (", where, ") — renavigating");
    if (i >= 1) {
      // The DNR redirect needs a live service worker; when it is wedged
      // (flaky Edge SW startup), go to the viewer directly — Edge permits
      // top-level navigation to the web-accessible viewer.html.
      const id = extId ?? new URL(swTarget.url).hostname;
      await p.send("Page.navigate", { url: `chrome-extension://${id}/vendor/pdfjs/web/viewer.html?file=${encodeURIComponent(TARGET)}` });
    } else {
      await p.send("Page.navigate", { url: TARGET });
    }
    await sleep(4000);
    if (i === 3) throw new Error("viewer never loaded");
  }
  if (!presetOk) {
    for (let i = 0; i < 25; i++) { const ok = await ev(`!!(typeof chrome!=='undefined' && chrome.storage && chrome.storage.sync)`).catch(() => false); if (ok) break; await sleep(400); }
    await ev(`new Promise((r) => chrome.storage.sync.set({ enabled: true, fontMode: "original", boldWeight: 600 }, r))`).catch(() => {});
  }
  for (let i = 0; i < 40; i++) { await sleep(600); const n = await ev(`document.querySelectorAll('.textLayer .fx-b').length`).catch(() => 0); if (n > 80) break; }
  if (ZOOMV) await ev(`window.PDFViewerApplication.pdfViewer.currentScale = ${ZOOMV}`).catch(() => {});
  await sleep(1500);
  await ev(`window.PDFViewerApplication.page = ${PAGE}`).catch(() => {});
  await sleep(3000);

  const waitProcessed = async () => {
    let last = -1;
    for (let i = 0; i < 40; i++) {
      const n = await ev(`(() => { const v = window.PDFViewerApplication.pdfViewer; const pv = v.getPageView(${PAGE - 1}); return pv && pv.textLayer ? pv.textLayer.div.querySelectorAll('span[data-fx-done]').length : 0; })()`).catch(() => 0);
      if (n > 50 && n === last) return n;
      last = n;
      await sleep(600);
    }
    return last;
  };
  await waitProcessed();

  const measureExpr = `(async () => {
    const v = window.PDFViewerApplication.pdfViewer;
    const pv = v.getPageView(${PAGE - 1});
    const div = pv.textLayer.div;
    const page = await window.PDFViewerApplication.pdfDocument.getPage(${PAGE});
    const tc = await page.getTextContent({ includeMarkedContent: true, disableNormalization: true });
    const scale = pv.viewport.scale;
    const widthOf = new Map();
    for (const it of tc.items) {
      if (!it.str || it.str.trim().length < 16) continue;
      if (widthOf.has(it.str)) widthOf.set(it.str, null); // ambiguous
      else widthOf.set(it.str, it.width * scale);
    }
    const res = [];
    // A JAM is a RENDERED word gap too narrow to read as a word break. The old
    // test for it (word-spacing more negative than -0.11em) could not fire: the
    // engine clamps word-spacing at its own cap, so the metric only ever saw
    // the cap, never the gap the cap produced -- and it reported 0 on pages
    // whose words were visibly running together in a bundled reading face.
    // Measure the space itself, after word-spacing AND --scale-x.
    let jams = 0;
    let narrow = 0;
    let narrowest = null;
    const rows = new Map();
    for (const s of div.querySelectorAll('span[data-fx-done]')) {
      const r = s.getBoundingClientRect();
      const fpx = parseFloat(getComputedStyle(s).fontSize) || 0;
      const walk = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
      for (let n = walk.nextNode(); n && fpx > 0; n = walk.nextNode()) {
        for (let i = n.data.indexOf(' '); i >= 0; i = n.data.indexOf(' ', i + 1)) {
          const range = document.createRange();
          range.setStart(n, i);
          range.setEnd(n, i + 1);
          const gap = range.getBoundingClientRect().width / fpx;
          if (!(gap > 0)) continue;
          if (narrowest === null || gap < narrowest) narrowest = gap;
          if (gap < 0.12) jams++;
          if (gap < 0.20) narrow++;
        }
      }
      const w = widthOf.get(s.textContent);
      if (w) res.push(Math.abs(r.width - w));
      const key = Math.round(r.top / 4);
      if (!rows.has(key)) rows.set(key, []);
      rows.get(key).push(Object.assign(r, { t: s.textContent.slice(0, 28), full: s.textContent }));
    }
    let overlaps = 0; const pairs = [];
    for (const list of rows.values()) {
      list.sort((a, b) => a.left - b.left);
      for (let k = 1; k < list.length; k++) if (list[k - 1].right > list[k].left + 2 && !/[¨´ˆ˜¯˘˙˚¸ˇ˝̀-ͯ]\s*$/.test(list[k - 1].full)) { overlaps++; if (pairs.length < 4) pairs.push([list[k - 1].t, list[k].t, Math.round(list[k - 1].right - list[k].left), Math.round(list[k - 1].top - list[k].top)]); }
    }
    res.sort((a, b) => a - b);
    const q = (f) => res.length ? Math.round(res[Math.min(res.length - 1, Math.floor(res.length * f))] * 100) / 100 : null;
    return { n: res.length, med: q(0.5), p90: q(0.9), max: q(1), jams, narrow,
             gapMin: narrowest === null ? null : Math.round(narrowest * 10000) / 10000, overlaps, pairs };
  })()`;

  console.log("mode            weight  n   med    p90    max   jams narrow gapMin overlaps done");
  const setCombo = async (combo) => {
    const expr = `new Promise((r) => chrome.storage.sync.set({ enabled: true, fontMode: ${JSON.stringify(combo.fontMode)}, boldWeight: ${combo.boldWeight} }, () => r("ok")))`;
    for (let i = 0; i < 20; i++) {
      const ok = await ev(`!!(typeof chrome!=='undefined' && chrome.storage && chrome.storage.sync)`).catch(() => false);
      if (ok) return ev(expr);
      await sleep(500);
    }
    // page storage unavailable — poke the (possibly suspended) service worker
    const t = (await http("/json/list")).find((x) => x.type === "service_worker" && x.url.includes("service-worker.mjs"));
    if (!t) throw new Error("no storage access anywhere");
    const sw2 = await connect(t.webSocketDebuggerUrl);
    return Promise.race([
      sw2.send("Runtime.evaluate", { expression: expr, awaitPromise: true }),
      sleep(6000).then(() => { throw new Error("sw eval timeout"); }),
    ]);
  };
  const rows = [];
  for (const combo of MATRIX) {
    await setCombo(combo);
    await sleep(2500);
    const done = await waitProcessed();
    const m = await ev(measureExpr);
    m.fxb = await ev(`(() => { const b = document.querySelector('#viewerContainer.fx-on .textLayer span[data-fx-done] .fx-b'); if (!b) return null; const cs = getComputedStyle(b); return cs.fontWeight + "/" + cs.webkitTextStrokeWidth + "/" + cs.fontFamily.split(",")[0]; })()`).catch(() => "err");
    console.log(
      combo.fontMode.padEnd(15),
      String(combo.boldWeight).padEnd(7),
      String(m.n).padEnd(3),
      String(m.med).padEnd(6),
      String(m.p90).padEnd(6),
      String(m.max).padEnd(5),
      String(m.jams).padEnd(4),
      String(m.narrow).padEnd(6),
      String(m.gapMin).padEnd(6),
      String(m.overlaps).padEnd(8),
      String(done).padEnd(5),
      m.fxb,
    );
    if (m.pairs?.length) console.log('   overlapping:', JSON.stringify(m.pairs));
    rows.push({ mode: combo.fontMode, weight: combo.boldWeight, n: m.n,
                jams: m.jams, narrow: m.narrow, overlaps: m.overlaps, gapMin: m.gapMin });
    const clip = await ev(`(async () => {
      const v = window.PDFViewerApplication.pdfViewer;
      const div = v.getPageView(${PAGE - 1}).textLayer.div;
      // (the needle, or — on a paper that has no such words — the widest processed span: the layer's corner is often a figure)
      const t = [...div.querySelectorAll('span')].find(s => s.textContent.includes(${NEEDLE})) ??
        [...div.querySelectorAll('span[data-fx-done]')].reduce((a, s) => (!a || s.getBoundingClientRect().width > a.getBoundingClientRect().width ? s : a), null);
      if (t) { t.scrollIntoView({ block: 'center' }); await new Promise((r) => setTimeout(r, 1200)); }
      const r = t ? t.getBoundingClientRect() : div.getBoundingClientRect();
      return { x: Math.max(0, r.left - 12), y: Math.max(0, r.top - 12), width: 560, height: 300 };
    })()`);
    const shot = await p.send("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 2 } });
    writeFileSync(join(root, "test", "out", "matrix", `${URLV ? `${LABEL}-p${PAGE}` : BROWSER}-${combo.fontMode}-${combo.boldWeight}.png`), Buffer.from(shot.data, "base64"));
  }
  // Two things that are not the engine's doing:
  // - a span ending on a spacing ACCENT ("L" + its double acute, the PDF's own
  //   composition of an accented letter) is as wide as the accent's advance and
  //   reaches over the letter it is set on, in the next span; the page renders
  //   the name correctly (four public papers, every font, v1.4.8 alike);
  // - in the ORIGINAL face the word gaps are the paper's own: a tightly set
  //   journal column has gaps under 0.20 em on the canvas too. A jam (under
  //   0.12 em) still fails there.
  const bad = rows.filter((r) => r.jams || (r.narrow && r.mode !== "original") || r.overlaps || !r.n);
  for (const r of bad) {
    console.error(
      `  FAIL ${r.mode} ${r.weight}: jams=${r.jams} narrow=${r.narrow} ` +
        `overlaps=${r.overlaps} gapMin=${r.gapMin} n=${r.n}`,
    );
  }
  // Blind-pass guard: no combo measured means the table above is empty and a
  // clean read of it would be meaningless.
  if (!rows.length) {
    console.error("  FAIL no combination was measured");
    process.exitCode = 1;
  }
  if (bad.length) process.exitCode = 1;
  console.log(`TOTALS: ${JSON.stringify({ combos: rows.length, failing: bad.length })}`);
  console.log("DONE");
} catch (e) { console.error("matrix error:", e.message || e); process.exitCode = 1; }
finally { try { URLV ? killBrowser(browser) : browser.kill(); } catch {} await sleep(300); if (URLV) { try { (await import("node:fs")).rmSync(UDD, { recursive: true, force: true }); } catch { /* still held */ } } process.exit(process.exitCode ?? 0); }
