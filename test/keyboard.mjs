// Citation cards from the keyboard, with real key presses (CDP input, not
// synthetic events): Tab reaches a citation, Enter opens its card and moves the
// focus into it, Tab reaches the card's own controls, the pager keeps the focus
// it is pressed with, Escape closes and gives the focus back. One tab stop per
// citation, and none on the PDF's own link underneath, which would scroll away
// to the bibliography. A click must still leave Space scrolling the page.
//
// Both lookup switches are off: nothing leaves the machine.
//
// Usage: node test/keyboard.mjs [--filter=5gcverif]
import { spawn } from "node:child_process";
import { rmSync } from "node:fs";

import { connect } from "./lib/cdp.mjs";
import { ensureCached, select, serveCorpus } from "./lib/corpus.mjs";
import { devtoolsPort, extensionBrowserPath, extensionDir, killBrowser, profileDir } from "./lib/env.mjs";

const filter = process.argv.find((a) => a.startsWith("--filter="))?.slice(9) ?? "5gcverif";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const [paper] = await ensureCached(select({ filter }));
const srv = await serveCorpus();
const userDataDir = profileDir("keyboard");
const since = Date.now();
const browser = spawn(extensionBrowserPath(), [
  "--remote-debugging-port=0", "--headless=new", "--no-first-run", "--no-default-browser-check",
  "--disable-sync", "--window-size=1400,1200", `--user-data-dir=${userDataDir}`,
  `--load-extension=${extensionDir}`, `--disable-extensions-except=${extensionDir}`, "about:blank",
], { stdio: "ignore" });

let failed = 0;
const check = (name, ok, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail === "" ? "" : ` (${detail})`}`);
};

try {
  const port = await devtoolsPort(userDataDir, since);
  const get = async (p, method = "GET") => (await fetch(`http://127.0.0.1:${port}${p}`, { method })).json();
  let sw = null;
  for (let i = 0; i < 60 && !sw; i++) {
    sw = (await get("/json/list")).find((t) => t.type === "service_worker" && t.url.includes("service-worker.mjs"));
    if (!sw) await sleep(250);
  }
  const base = `chrome-extension://${new URL(sw.url).hostname}`;
  const open = async (url) => { const t = await get(`/json/new?${url}`, "PUT"); const c = connect(t.webSocketDebuggerUrl, { where: "viewer" }); await c.ready; return c; };
  const opts = await open(`${base}/options/options.html`);
  await sleep(500);
  await opts.ev("chrome.storage.sync.set({ enabled: true, scholarLookup: false, openSources: false })");
  opts.close();

  const v = await open(`${base}/vendor/pdfjs/web/viewer.html?file=${encodeURIComponent(srv.urlFor(paper))}`);
  await v.send("Page.bringToFront");
  const key = async (k, code, modifiers = 0, text) => {
    const p = { key: k, code: k === " " ? "Space" : k, windowsVirtualKeyCode: code, modifiers };
    await v.send("Input.dispatchKeyEvent", { type: text ? "keyDown" : "rawKeyDown", ...p, ...(text ? { text } : {}) });
    await v.send("Input.dispatchKeyEvent", { type: "keyUp", ...p });
    await sleep(120);
  };
  const ENTER = ["Enter", 13, 0, "\r"], TAB = ["Tab", 9], ESC = ["Escape", 27];

  // A citation of several works, on the page being read once that has finished
  // (a page further off can be unloaded again at any time).
  const FIND = `(() => {
    const view = PDFViewerApplication.pdfViewer.getPageView(PDFViewerApplication.page - 1);
    if (view?.textLayer?.div?.dataset.fxAnn !== "1") return "";
    window.__a = [...view.div.querySelectorAll(".fx-cite-hit[tabindex]")].find((a) => (a.getAttribute("aria-label") || "").includes(","));
    if (window.__a) { window.__a.scrollIntoView({ block: "center" }); return view.id + ":" + view.div.querySelectorAll(".fx-cite-hit").length; }
    if (PDFViewerApplication.page < PDFViewerApplication.pagesCount) PDFViewerApplication.page++;
    return "";
  })()`;
  let last = "", still = 0;
  for (const t0 = Date.now(); Date.now() - t0 < 60000 && still < 8; await sleep(250)) {
    const now = await v.ev(FIND).catch(() => "");
    still = now && now === last ? still + 1 : 0;
    last = now;
  }
  check("a citation of several works is on the page", still >= 8, `page ${last.split(":")[0]}`);

  const stops = await v.ev(`(() => {
    const page = window.__a.closest(".page");
    const hits = [...page.querySelectorAll(".fx-cite-hit")];
    const under = [...page.querySelectorAll(".annotationLayer a")].filter((l) => l.style.pointerEvents === "none");
    return { hits: hits.length, stops: hits.filter((h) => h.hasAttribute("tabindex")).length, named: hits.filter((h) => h.hasAttribute("tabindex")).every((h) => /^Citation \\S/.test(h.getAttribute("aria-label"))),
      links: under.length, linkStops: under.filter((l) => l.tabIndex >= 0).length };
  })()`);
  check("one named tab stop a citation, fewer than its boxes", stops.stops > 0 && stops.stops < stops.hits && stops.named, `${stops.stops} stops, ${stops.hits} boxes`);
  check("no second stop on the PDF's own link", stops.linkStops === 0, `${stops.links} links under citations`);

  // Reach it as a reader does: from the stop before it, by Tab.
  await v.ev(`(() => { const s = [...document.querySelectorAll(".fx-cite-hit[tabindex]")]; const i = s.indexOf(window.__a); (s[i - 1] ?? s[i + 1]).focus(); window.__back = i === 0; return 1; })()`);
  await key("Tab", 9, (await v.ev("window.__back")) ? 8 : 0);
  check("Tab reaches it, with a visible ring", await v.ev(`document.activeElement === window.__a && window.__a.matches(":focus-visible") && getComputedStyle(window.__a).outlineStyle === "solid"`));
  const top = await v.ev(`document.getElementById("viewerContainer").scrollTop`);
  await key(...ENTER);
  const card = `(() => { const e = document.querySelector(".fx-cite-popup"); return e && !e.hidden ? e : null; })()`;
  check("Enter opens the card and moves the focus into it", await v.ev(`!!${card} && ${card}.contains(document.activeElement) && !!${card}.querySelector(".fx-cite-close")`));
  check("it is announced as a dialog", await v.ev(`${card}?.getAttribute("role") === "dialog" && !!${card}.getAttribute("aria-label")`));
  check("the page did not move", Math.abs((await v.ev(`document.getElementById("viewerContainer").scrollTop`)) - top) < 2);
  await key(...TAB);
  check("Tab goes to the card's first control", await v.ev(`document.activeElement?.closest(".fx-cite-pager") !== null && document.activeElement.tagName === "BUTTON"`), await v.ev("document.activeElement?.getAttribute('aria-label')"));
  await key(...ENTER);
  check("the pager turns and keeps the focus", await v.ev(`/^2 \\//.test(${card}?.querySelector(".fx-cite-pager span").textContent) && !!document.activeElement?.closest(".fx-cite-pager")`));
  await key(...ESC);
  check("Escape closes it and gives the focus back", await v.ev(`!${card} && document.activeElement === window.__a`));

  // A zoom draws the page again, and its citations with it.
  const here = `(() => { const s = [...window.__a.closest(".page").querySelectorAll(".fx-cite-hit[tabindex]")]; return { page: +window.__a.closest(".page").dataset.pageNumber, index: s.indexOf(window.__a), label: window.__a.getAttribute("aria-label") }; })()`;
  const place = await v.ev(here);
  const again = `(() => { window.__b = document.querySelectorAll('.page[data-page-number="${place.page}"] .fx-cite-hit[tabindex]')[${place.index}]; return window.__b && window.__b !== window.__a && document.querySelector('.page[data-page-number="${place.page}"] .textLayer')?.dataset.fxAnn === "1"; })()`;
  const zoom = async (k, code) => {
    await v.ev("window.__a = document.querySelectorAll('.page[data-page-number=\"" + place.page + "\"] .fx-cite-hit[tabindex]')[" + place.index + "], 1");
    await key(k, code, 2);
    for (let i = 0; i < 60 && !(await v.ev(again)); i++) await sleep(150);
    await sleep(600); // a font or detail pass may build them once more
    return v.ev(again);
  };
  check("zoom: the citation is built again", await zoom("=", 187));
  check("...and still has the focus", await v.ev(`document.activeElement === window.__b && window.__b.getAttribute("aria-label") === ${JSON.stringify(place.label)}`), place.label);
  await key(...ENTER);
  check("...and opens", await v.ev(`!!${card} && ${card}.contains(document.activeElement)`));
  check("zoom with the card open", await zoom("-", 189));
  await key(...ESC);
  check("...Escape goes to the citation as it is now", await v.ev(`!${card} && document.activeElement === window.__b`));
  await key(...ENTER);
  await key("Tab", 9, 8);
  check("Shift+Tab leaves the card for its citation", await v.ev(`!${card} && document.activeElement === window.__b`));
  await key(...ENTER);
  let tabs = 0;
  for (; tabs < 20 && await v.ev(`!!${card}`); tabs++) await key(...TAB);
  check("Tab past the last control goes on from the citation", await v.ev(`(() => {
    const e = document.activeElement;
    return !${card} && e !== document.body && !!(window.__b.compareDocumentPosition(e) & 4) && e.closest(".page") === window.__b.closest(".page");
  })()`), `${tabs} tabs, now on ${await v.ev("document.activeElement.getAttribute('aria-label') || document.activeElement.tagName")}`);
  await v.ev("window.__a = window.__b, window.__a.scrollIntoView({ block: 'center' }), 1");
  await sleep(300);

  // With the mouse nothing changes: no ring, and Space still scrolls.
  const at = await v.ev(`(() => { const r = window.__a.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; })()`);
  await v.ev("document.activeElement.blur()");
  for (const type of ["mousePressed", "mouseReleased"]) await v.send("Input.dispatchMouseEvent", { type, x: at[0], y: at[1], button: "left", clickCount: 1 });
  await sleep(200);
  check("a click opens it without a focus ring", await v.ev(`!!${card} && !window.__a.matches(":focus-visible")`));
  await key(...ESC);
  const y0 = await v.ev(`document.getElementById("viewerContainer").scrollTop`);
  await key(" ", 32, 0, " ");
  await sleep(600);
  check("Space then scrolls the page", await v.ev(`!${card} && document.getElementById("viewerContainer").scrollTop > ${y0} + 100`));
  v.close();
  console.log(`\nKEYBOARD ${paper.id}: ${failed ? `${failed} FAILED` : "PASS"}`);
  process.exitCode = failed ? 1 : 0;
} catch (e) {
  console.error("keyboard error:", e.message || e);
  process.exitCode = 2;
} finally {
  killBrowser(browser);
  srv.close();
  await sleep(400);
  try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* a handle may outlive the browser */ }
}
