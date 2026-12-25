// Do redrawn words sit on the baseline the page printed them on? (R73)
//
// The page is captured with reading mode on and again with it off, at the same
// scroll position, and each processed span's painted baseline (the row where
// its ink drops away) is read from both pictures. The two must agree: the
// median of every face to one CSS pixel, which is the browser's own share: it
// paints page text on whole pixels and the canvas's glyphs where they fall, so
// a baseline near a half pixel lands on either side (zoom 1.3 of one paper: half
// its lines, laid out to 0.01 px of the stated baseline). v1.5.0 was 1.5 to 2 px
// off on `--filter=jmlr -- --page=9 --at=0.2` of the public sweep.
//
// Usage: node test/baseline.mjs [url|public paper] [--page=N] [--scales=1,1.3,1.72]
//        [--fonts=original,literata] [--dpr=2] [--at=0.1] [--max=1]
import { spawn } from "node:child_process";
import { existsSync, rmSync } from "node:fs";
import { connect } from "./lib/cdp.mjs";
import { devtoolsPort, extensionBrowserPath, extensionDir, killBrowser, profileDir } from "./lib/env.mjs";

const arg = (n, d) => process.argv.find((a) => a.startsWith(`--${n}=`))?.slice(n.length + 3) ?? d;
const url = arg("url") ?? process.argv.slice(2).find((a) => !a.startsWith("--")) ?? "https://arxiv.org/pdf/1706.03762";
const page = +arg("page", "2"), dpr = +arg("dpr", "2"), limit = +arg("max", "1"), label = arg("label", "doc");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
if (!extensionBrowserPath() || !existsSync(extensionBrowserPath())) { console.error("no browser that loads unpacked extensions"); process.exit(2); }
const profile = profileDir("baseline"), since = Date.now();
const browser = spawn(extensionBrowserPath(), ["--remote-debugging-port=0", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-sync",
  "--window-size=1500,1400", `--user-data-dir=${profile}`, `--load-extension=${extensionDir}`, `--disable-extensions-except=${extensionDir}`, "about:blank"], { stdio: "ignore" });
let bad = 0, seen = 0;
try {
  const port = await devtoolsPort(profile, since);
  const get = async (p, method = "GET") => (await fetch(`http://127.0.0.1:${port}${p}`, { method })).json();
  let sw = null;
  for (let i = 0; i < 80 && !sw; i++) { sw = (await get("/json/list")).find((t) => t.type === "service_worker" && t.url.includes("service-worker.mjs")); if (!sw) await sleep(250); }
  if (!sw) throw new Error("the extension's service worker never started");
  const t = await get(`/json/new?chrome-extension://${new URL(sw.url).hostname}/vendor/pdfjs/web/viewer.html?file=${encodeURIComponent(url)}`, "PUT");
  const v = connect(t.webSocketDebuggerUrl, { where: "viewer", timeoutMs: 60000 }); await v.ready; await v.send("Page.bringToFront");
  // Headless reports an 800x600 screen, by whose size PDF.js caps a canvas: say a real one.
  await v.send("Emulation.setDeviceMetricsOverride", { width: 1480, height: 1300, deviceScaleFactor: dpr, mobile: false, screenWidth: 1920, screenHeight: 1080 });
  let n = 0;
  for (let i = 0; i < 160 && !n; i++) { await sleep(250); n = await v.ev("window.PDFViewerApplication?.pdfViewer?.pagesCount || 0").catch(() => 0); }
  if (!n) throw new Error("the document never loaded");
  await v.ev(`(() => { const s = document.createElement("style"); s.textContent = "#sidebarContainer,#viewsManager{display:none!important}#viewerContainer{inset-inline-start:0!important}"; document.head.append(s); return 1; })()`);
  const set = (o) => v.ev(`new Promise((r) => chrome.storage.sync.set(${JSON.stringify(o)}, () => r(1)))`);
  const settle = async (on) => {
    for (let i = 0, ok = 0; i < 250; i++) {
      await sleep(150);
      const now = await v.ev(`(() => { const w = PDFViewerApplication.pdfViewer.getPageView(${page - 1}), d = w?.textLayer?.div;
        if (w?.renderingState !== 3 || !d || document.fonts.status !== "loaded") return 0;
        return ${on ? `d.dataset.fxPass === "done" && !!d.querySelector("[data-fx-done]")` : `!w.div.querySelector(".fx-mask > *,[data-fx-done]")`} ? 1 : 0; })()`).catch(() => 0);
      ok = now ? ok + 1 : 0;
      if (ok >= 5) return;
    }
    throw new Error(`page ${page} never settled with reading mode ${on ? "on" : "off"}`);
  };
  // Each span's painted baseline in one picture: the row, near where a line's
  // baseline stands in its box, below which the ink drops most.
  const read = async (shot, spans) => v.ev(`(async () => { const bin = atob("${shot}"), u = Uint8Array.from(bin, (c) => c.charCodeAt(0));
    const im = await createImageBitmap(new Blob([u], { type: "image/png" })), D = ${dpr};
    const x = new OffscreenCanvas(im.width, im.height).getContext("2d", { willReadFrequently: true }); x.drawImage(im, 0, 0);
    return ${JSON.stringify(spans)}.map((b) => { const W = Math.round(b.w * D), H = Math.round(b.h * 0.6 * D), y0 = Math.round((b.y + b.h * 0.5) * D), d = x.getImageData(Math.round(b.x * D), y0, W, H).data, row = [];
      for (let y = 0; y < H; y++) { let k = 0; for (let i = 0; i < W; i++) k += 255 - d[(y * W + i) * 4 + 1]; row.push(k); }
      let best = 0, at = 0; for (let y = 1; y < H; y++) if (row[y - 1] - row[y] > best) { best = row[y - 1] - row[y]; at = y; }
      return (y0 + at) / D; }); })()`);
  const median = (a) => [...a].sort((p, q) => p - q)[a.length >> 1];
  for (const font of arg("fonts", "original,literata").split(",")) for (const scale of arg("scales", "1,1.3,1.72").split(",").map(Number)) {
    await set({ enabled: true, fontMode: font }); await sleep(600);
    await v.ev(`(PDFViewerApplication.pdfViewer.currentScale = ${scale}, PDFViewerApplication.page = ${page}, 1)`);
    await settle(true);
    const place = `(() => { const c = document.getElementById("viewerContainer"), d = PDFViewerApplication.pdfViewer.getPageView(${page - 1}).div; c.scrollTop = d.offsetTop + Math.round(d.offsetHeight * ${arg("at", "0.1")}); return 1; })()`;
    await v.ev(place); await sleep(600); await settle(true);
    const spans = await v.ev(`[...PDFViewerApplication.pdfViewer.getPageView(${page - 1}).textLayer.div.querySelectorAll("[data-fx-done]")].map((s) => { const b = s.getBoundingClientRect(); return { x: b.left, y: b.top, w: b.width, h: b.height, f: getComputedStyle(s).fontFamily.split(",")[0], n: s.textContent.trim().length }; }).filter((b) => b.n >= 4 && b.y > 60 && b.y + b.h * 1.2 < innerHeight - 10 && b.x >= 0 && b.x + b.w < innerWidth)`);
    const on = await read((await v.send("Page.captureScreenshot", { format: "png" })).data, spans);
    await set({ enabled: false }); await sleep(600); await settle(false); await v.ev(place); await sleep(600); await settle(false);
    const off = await read((await v.send("Page.captureScreenshot", { format: "png" })).data, spans);
    const faces = new Map();
    spans.forEach((b, i) => (faces.get(b.f) ?? faces.set(b.f, []).get(b.f)).push(on[i] - off[i]));
    for (const [f, d] of faces) {
      if (d.length < 2) continue;
      const m = median(d), ok = Math.abs(m) <= limit;
      seen++; if (!ok) bad++;
      console.log(`${ok ? "PASS" : "FAIL"} ${label} p${page} ${font} ${f} zoom ${scale} dpr ${dpr}: ${d.length} spans, median ${m.toFixed(2)} px`);
    }
  }
  v.close();
  if (!seen) throw new Error("no face with three lines in view: nothing was measured");
  console.log(bad ? `BASELINE: FAIL (${bad} of ${seen})` : `BASELINE: PASS (${seen} readings)`);
  process.exitCode = bad ? 1 : 0;
} catch (e) { console.error("baseline:", e.message || e); process.exitCode = 2; } finally {
  killBrowser(browser); await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* a handle may outlive the browser */ }
}
