// Does the printed page show through a COVER? In reading mode a line is redrawn
// over white covers. Where two pieces of a cover met on a fraction of a pixel,
// neither covered that row whole, and the feet of the printed letters came
// through as a faint dashed line one pixel high (R73). It shows at some zooms
// only, and four readers of the captures saw it before anyone believed it.
//
// The redrawn text is hidden and the page photographed: inside a processed
// line's letters nothing may be left but what the covers were cut around. A
// seam is a row of ink with paper right above and below it, in short dashes
// along the line; a rule is one unbroken stroke, a kept sign is taller.
//
// BARE letters are the other fault: a cover that begins past the line's own first
// word, so the print stands under the redrawn letters and they look doubled. In the
// band where small letters are, a processed line may show ink only where a kept
// sign's box is; a stretch wider than a stem anywhere else is reported (R73).
//
// TAKEN ink is the reverse: a cover over part of a kept sign, which exists on the
// page only. The page is photographed without the covers too, and what a kept
// sign's box loses under them, outside the redrawn lines' boxes, is reported.
//
// Usage: node test/seams.mjs --url=<pdf> [--label=name] [--pages=3,5 | --all] [--verbose]
import { spawn } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "./lib/cdp.mjs";
import { devtoolsPort, extensionBrowserPath, extensionDir, killBrowser, profileDir } from "./lib/env.mjs";

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const flag = (n) => process.argv.includes(`--${n}`);
const label = arg("label", "doc"), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const profile = profileDir("seams"), since = Date.now();
const browser = spawn(extensionBrowserPath(), [
  "--remote-debugging-port=0", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-sync",
  "--window-size=1500,2150", `--user-data-dir=${profile}`, `--load-extension=${extensionDir}`,
  `--disable-extensions-except=${extensionDir}`, "about:blank",
], { stdio: "ignore" });

// In the page: the picture's pixels against the processed spans' own boxes.
const JUDGE = async (strips, bareStrips, pageIndex, dpr) => {
  const read = async (list) => {
  const maps = [];
  for (const b64 of list) maps.push(await createImageBitmap(new Blob([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], { type: "image/png" })));
  const cv = new OffscreenCanvas(maps[0].width, maps.reduce((h, m) => h + m.height, 0)), g = cv.getContext("2d", { willReadFrequently: true });
  let at = 0;
  for (const m of maps) { g.drawImage(m, 0, at); at += m.height; }
  return g.getImageData(0, 0, cv.width, cv.height);
  };
  const { data, width: W, height: H } = await read(strips), { data: all } = await read(bareStrips);
  const lumOf = (d) => (x, y) => { const i = (y * W + x) * 4; return (d[i] + d[i + 1] + d[i + 2]) / 3; };
  const lum = lumOf(data), printed = lumOf(all);
  const page = PDFViewerApplication.pdfViewer.getPageView(pageIndex).div, o = page.getBoundingClientRect();
  const out = [];
  let spans = 0;
  const kept = [...page.querySelectorAll(".textLayer span:not([data-fx-done])")]
    // (Not text on the slant: the box of a watermark behind the lines holds half the
    // page, and its strokes under a redrawn line are covered with it, R13.)
    .filter((e) => !e.closest("[data-fx-done]") && !e.children.length && e.textContent.trim() && !/rotate/.test(e.style.transform) && !e.dataset.mainRotation && !(parseFloat(getComputedStyle(e).getPropertyValue("--rotate")) % 180)).map((e) => { const q = e.getBoundingClientRect(); return { left: q.left, right: q.right, top: q.top, bottom: q.bottom, height: q.height, t: e.textContent.trim() }; });
  // (To its last letter: the space a line ends on can lie under a kept sign, and a
  // cover that ran along it took the sign's left edge unseen, R73.)
  const done = [...page.querySelectorAll(".textLayer span[data-fx-done]")].map((e) => {
    const all = e.getBoundingClientRect(), walk = document.createTreeWalker(e, NodeFilter.SHOW_TEXT), range = document.createRange();
    let last = null;
    for (let n = walk.nextNode(); n; n = walk.nextNode()) if (n.data.trim()) last = n;
    if (!last || all.height > all.width * 3) return all;
    range.setStart(e, 0); range.setEnd(last, last.data.trimEnd().length);
    const q = range.getBoundingClientRect();
    return q.width > 0 ? { left: all.left, right: Math.min(all.right, q.right), top: all.top, bottom: all.bottom, height: all.height } : all;
  });
  for (const k of kept) {
    if (k.right - k.left > k.height * 8) continue; // a kept line: its neighbours are lines
    const by = done.filter((q) => q.left < k.right + 2 && q.right > k.left - 2 && q.top < k.bottom + 2 && q.bottom > k.top - 2);
    let lost = 0;
    for (let y = Math.max(0, Math.round((k.top - o.top) * dpr)); y < Math.min(H, (k.bottom - o.top) * dpr); y++) {
      for (let x = Math.max(0, Math.round((k.left - o.left) * dpr)); x < Math.min(W, (k.right - o.left) * dpr); x++) {
        if (printed(x, y) >= 150 || lum(x, y) < 220) continue;
        const px = x / dpr + o.left, py = y / dpr + o.top;
        if (!by.some((q) => px >= q.left - 1 && px <= q.right + 1 && py >= q.top - q.height * 0.1 && py <= q.bottom + q.height * 0.15)) lost++;
      }
    }
    if (lost >= 5 * dpr) out.push({ y: Math.round(k.top - o.top + k.height / 2), px: lost, dashes: 0, taken: `${Math.round(k.left - o.left)}-${Math.round(k.right - o.left)}`, t: k.t.slice(0, 40) });
  }
  for (const s of page.querySelectorAll(".textLayer span[data-fx-done]")) {
    const q = s.getBoundingClientRect();
    if (q.height > q.width * 3 || q.width < 20) continue; // on its side, or a mark
    spans++;
    {
      const X = (n) => Math.round((n - o.left) * dpr), Y = (n) => Math.round((n - o.top) * dpr);
      const a = Math.max(0, X(q.left)), b = Math.min(W, X(q.right)), t = Math.max(0, Y(q.top + q.height * 0.42)), u = Math.min(H, Y(q.top + q.height * 0.72));
      const near = kept.filter((k) => k.right > q.left - q.height && k.left < q.right + q.height && k.bottom > q.top && k.top < q.bottom);
      const cols = [];
      for (let x = a; x < b; x++) {
        const px = x / dpr + o.left;
        if (near.some((k) => px > k.left - k.height * 0.15 && px < k.right + k.height * 0.15)) continue;
        let ink = 0;
        for (let y = t; y < u; y++) if (lum(x, y) < 170) ink++;
        if (ink >= 2) cols.push(x);
      }
      if (cols.length >= q.height * dpr * 0.12) out.push({ y: Math.round(q.top - o.top + q.height * 0.6), px: cols.length, dashes: 0, bare: `${Math.round(cols[0] / dpr)}-${Math.round(cols.at(-1) / dpr)}`, t: s.textContent.slice(0, 40) });
    }
    const x0 = Math.max(0, Math.ceil((q.left - o.left) * dpr)), x1 = Math.min(W, Math.floor((q.right - o.left) * dpr));
    const em = q.height * dpr;
    const y0 = Math.max(3, Math.floor((q.top - o.top) * dpr + em * 0.15)), y1 = Math.min(H - 3, Math.ceil((q.top - o.top) * dpr + em * 0.95));
    for (let y = y0; y < y1; y++) {
      let px = 0, dashes = 0, run = 0, longest = 0;
      for (let x = x0; x < x1; x++) {
        // Paper two pixels above and below: the row is at most three high.
        const ink = lum(x, y) < 246 && lum(x, y - 2) > 250 && lum(x, y + 2) > 250 &&
          !kept.some((k) => { const px = x / dpr + o.left, py = y / dpr + o.top; return px > k.left - 2 && px < k.right + 2 && py > k.top && py < k.bottom + k.height * 0.3; }); // a kept sign's own foot
        if (ink) { px++; if (!run++) dashes++; longest = Math.max(longest, run); } else run = 0;
      }
      if (px >= 8 && dashes >= 4 && longest < em) { out.push({ y: Math.round(y / dpr), px, dashes, t: s.textContent.slice(0, 40) }); break; }
    }
  }
  return { spans, out };
};

try {
  const port = await devtoolsPort(profile, since);
  const get = async (p, method = "GET") => (await fetch(`http://127.0.0.1:${port}${p}`, { method })).json();
  let sw = null;
  for (let i = 0; i < 80 && !sw; i++) { sw = (await get("/json/list")).find((t) => t.type === "service_worker" && t.url.includes("service-worker.mjs")); if (!sw) await sleep(250); }
  if (!sw) throw new Error("extension did not load");
  // One density, set before the document loads: changed on an open page it
  // reaches the page only with the photograph, which then shows the page being
  // redrawn, bare of covers. The widths below move the rows on the pixels.
  const dpr = 2;
  const open = async () => {
    const t = await get("/json/new?about:blank", "PUT");
    const v = connect(t.webSocketDebuggerUrl, { where: "viewer", timeoutMs: 60000 });
    await v.ready; await v.send("Page.bringToFront");
    await v.send("Emulation.setDeviceMetricsOverride", { width: 1480, height: 2060, deviceScaleFactor: dpr, mobile: false, screenWidth: 1920, screenHeight: 1080 });
    await v.send("Page.navigate", { url: `chrome-extension://${new URL(sw.url).hostname}/vendor/pdfjs/web/viewer.html?file=${encodeURIComponent(arg("url"))}` });
    let n = 0;
    for (let i = 0; i < 160 && !n; i++) { await sleep(250); n = await v.ev("window.PDFViewerApplication?.pdfViewer?.pagesCount || 0").catch(() => 0); }
    if (!n) throw new Error("document never loaded");
    if (await v.ev("devicePixelRatio") !== dpr) throw new Error(`the page does not have density ${dpr}`);
    await v.ev(`(() => { const s = document.createElement("style"); s.textContent = "#sidebarContainer,#viewsManager{display:none!important}#viewerContainer{inset-inline-start:0!important}.fx-bare .fx-mask{visibility:hidden!important}.fx-seams :is(.textLayer,.annotationLayer,.annotationEditorLayer){visibility:hidden!important}"; document.head.append(s); return 1; })()`);
    return { v, n, close: async () => { v.close(); await fetch(`http://127.0.0.1:${port}/json/close/${t.id}`).catch(() => {}); } };
  };
  let pick = [];
  let seams = 0, spans = 0;
  const missed = [];
  const { v, n, close } = await open();
  for (const wide of arg("widths", "1400,1217,1063").split(",").map(Number)) {
    pick = arg("pages") ? arg("pages").split(",").map(Number)
      : flag("all") || n <= 8 ? Array.from({ length: n }, (_, i) => i + 1)
        : [...new Set([1, 2, 0.22, 0.35, 0.45, 0.6, 0.7, 0.82].map((q) => (q < 1 ? Math.round(n * q) : q)))];
    for (const p of pick) {
      await v.ev(`(async () => { const a = PDFViewerApplication, pv = await a.pdfDocument.getPage(${p}); const w = pv.getViewport({ scale: 96 / 72 });
        a.pdfViewer.currentScale = Math.min(${wide} / w.width, ${wide * 1.4} / w.height); a.page = ${p}; return 1; })()`);
      // In view first, then settled: a page kept from before the density changed
      // still says "done", and loses its covers for the redraw once it is seen.
      await v.ev(`(() => { PDFViewerApplication.pdfViewer.getPageView(${p - 1}).div.scrollIntoView({ block: "start" }); return 1; })()`); await sleep(400);
      const state = () => v.ev(`(() => { const w = PDFViewerApplication.pdfViewer.getPageView(${p - 1}), d = w?.textLayer?.div; return w?.renderingState === 3 && d?.dataset.fxPass === "done" && document.fonts.status === "loaded" ? [w.canvas?.width > w.div.clientWidth * 1.9 ? w.div.clientWidth : "soft", w.div.querySelectorAll(".fx-mask > div").length, d.querySelectorAll("[data-fx-done]").length].join() : ""; })()`).catch(() => "");
      const settle = async () => {
        let last = "", still = 0;
        for (let i = 0; i < 400 && still < 8; i++) { await sleep(150); const now = await state(); still = now && now === last ? still + 1 : 0; last = now; }
        return still < 8 ? "" : last;
      };
      const before = await settle();
      if (!before) { missed.push(`p${p}@${wide}`); continue; }
      await v.ev(`(() => { document.body.classList.add("fx-seams"); return 1; })()`); await sleep(200);
      const r = await v.ev(`(() => { const r = PDFViewerApplication.pdfViewer.getPageView(${p - 1}).div.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; })()`);
      // In strips: Node closes the socket on a message over 4 MB, and a page of
      // photographs is more than that in one picture.
      const photograph = async () => {
        const list = [];
        for (let y = 0; y < r.h; y += 400) list.push((await v.send("Page.captureScreenshot", { format: "png", clip: { x: r.x, y: r.y + y, width: r.w, height: Math.min(400, r.h - y), scale: 1 } })).data);
        return list;
      };
      let strips = await photograph();
      await v.ev(`(() => { document.body.classList.add("fx-bare"); return 1; })()`); await sleep(150);
      const bareStrips = await photograph();
      await v.ev(`(() => { document.body.classList.remove("fx-bare"); return 1; })()`);
      const judge = () => v.ev(`(${JUDGE})(${JSON.stringify(strips)}, ${JSON.stringify(bareStrips)}, ${p - 1}, ${dpr})`);
      let j = await judge();
      if (j.out.length) {
        // Look twice. The classes above hide and show whole layers, and now and then
        // the browser photographs such a page before the covers are drawn again: one
        // page in a thousand came out bare, the next picture of it whole. A page that
        // is only scrolled never did (216 pictures).
        await sleep(1200);
        const first = j.out.length;
        strips = await photograph(); j = await judge();
        if (first > j.out.length) console.log(`  p${p} @${wide}: ${first} rows at first sight, ${j.out.length} at the second`);
      }
      if (arg("shots")) {
        mkdirSync(arg("shots"), { recursive: true });
        strips.forEach((b64, i) => writeFileSync(`${arg("shots")}/${label}-p${p}-${wide}-${i + 1}.png`, Buffer.from(b64, "base64")));
        bareStrips.forEach((b64, i) => writeFileSync(`${arg("shots")}/${label}-p${p}-${wide}-${i + 1}-print.png`, Buffer.from(b64, "base64")));
      }
      await v.ev(`(() => { document.body.classList.remove("fx-seams"); return 1; })()`);
      if (await state() !== before) { missed.push(`p${p}@${wide}-moved`); continue; }
      spans += j.spans; seams += j.out.length;
      if (flag("verbose")) console.log(`  p${p} @${wide}: ${j.spans} lines, ${j.out.length} seams`);
      if (flag("boxes") && j.out.length) console.log(await v.ev(`(() => { const o = PDFViewerApplication.pdfViewer.getPageView(${p - 1}).div.getBoundingClientRect(); return [...document.querySelectorAll('.page[data-page-number="${p}"] .fx-mask > div')].map((d) => { const q = d.getBoundingClientRect(); return [q.left - o.left, q.top - o.top, q.right - o.left, q.bottom - o.top].map((n) => n.toFixed(2)); }).filter((q) => q[1] <= ${j.out[0].y + 3} && q[3] >= ${j.out[0].y - 12}).map((q) => "    box " + q.join(" ")).join("\\n"); })()`));
      if (flag("verbose")) for (const x of j.out) console.log(`  p${p} @${wide} y=${x.y} ${x.bare ? `BARE ${x.px}px at x ${x.bare}` : x.taken ? `TAKEN ${x.px}px at x ${x.taken}` : `${x.px}px in ${x.dashes} dashes`}  ${JSON.stringify(x.t)}`);
    }
  }
  await close();
  // A run that looked at no line proves nothing.
  const ok = !seams && !missed.length && spans > 0;
  console.log(`${ok ? "PASS" : "FAIL"} seams ${label}: ${seams} in ${spans} lines, pages ${pick.join(",")}${missed.length ? `, NOT SETTLED ${missed.join(",")}` : ""}`);
  process.exitCode = ok ? 0 : 1;
} catch (e) { console.error(`seams ${label} error:`, e.message || e); process.exitCode = 2; } finally {
  killBrowser(browser); await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* a handle may outlive the browser */ }
}