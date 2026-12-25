// A PDF that STARTS the browser: a link in a mail, a file opened from the desktop.
// The first page is asked for before the extension's rules are in place, and the PDF
// opens in the native viewer; the worker loads it again when the browser says it has
// started (reopenEarlyTabs).
//   node test/coldstart.mjs [--ext=<extension dir>]
// One profile, started once to turn developer mode on, closed as a reader closes it,
// then again with each address on the command line. The one part played by the test:
// an extension given on the command line is installed anew at every start, so the
// browser sends it onInstalled and never onStartup; that event is sent from here.
// (Installed for good it would get the real one, but no way was found to do that
// unattended: Edge 159 and Chrome discard at the next start what the debugger's
// Extensions.loadUnpacked installed, and Edge did not install a packed .crx.)
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { connect } from "./lib/cdp.mjs";
import { devtoolsPort, extensionBrowserPath, extensionDir, killBrowser, profileDir } from "./lib/env.mjs";

const ext = process.argv.find((a) => a.startsWith("--ext="))?.slice(6) ?? extensionDir;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pdf = readFileSync(join(extensionDir, "vendor/pdfjs/web/compressed.tracemonkey-pldi-09.pdf"));
const seen = [];
const server = createServer((q, a) => {
  seen.push(q.url);
  const isPdf = !/favicon|\.html/.test(q.url);
  a.writeHead(200, { "content-type": isPdf ? "application/pdf" : "text/html", "content-length": isPdf ? pdf.length : 2 });
  a.end(isPdf ? pdf : "ok");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const origin = `http://127.0.0.1:${server.address().port}`;

const profile = profileDir("coldstart");
const start = async (...urls) => {
  const since = Date.now();
  const child = spawn(extensionBrowserPath(), ["--remote-debugging-port=0", "--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-sync",
    "--window-size=1200,1400", `--user-data-dir=${profile}`, `--load-extension=${ext}`, `--disable-extensions-except=${ext}`, ...urls], { stdio: "ignore" });
  const port = await devtoolsPort(profile, since);
  return { child, get: async (p) => (await fetch(`http://127.0.0.1:${port}${p}`)).json(), port };
};
const stop = async (b) => {
  const c = connect((await b.get("/json/version")).webSocketDebuggerUrl, { where: "browser", timeoutMs: 10000 });
  await c.ready; await c.send("Browser.close").catch(() => {});
  for (let i = 0; i < 60 && b.child.exitCode === null; i++) await sleep(250);
  if (b.child.exitCode === null) { killBrowser(b.child); throw new Error("the browser did not close by itself"); }
};

const EXTENSIONS = /edge/i.test(extensionBrowserPath()) ? "edge://extensions/" : "chrome://extensions/";
let bad = 0, b = null;
try {
  b = await start("about:blank");
  let rules = 0;
  for (let i = 0; i < 60; i++) {
    await sleep(500);
    const sw = (await b.get("/json/list")).find((t) => t.type === "service_worker" && t.url.includes("service-worker.mjs"));
    if (!sw) continue;
    const w = connect(sw.webSocketDebuggerUrl, { where: "worker", timeoutMs: 10000 }); await w.ready;
    rules = await w.ev("chrome.declarativeNetRequest.getDynamicRules().then((d) => chrome.declarativeNetRequest.getSessionRules().then((s) => d.length + '/' + s.length))").catch(() => "");
    w.close();
    if (rules && rules !== "0/0") break;
  }
  console.log(`first start: dynamic/session rules ${rules}`);
  // Without developer mode the browser disables an unpacked extension on the next
  // start, and the run would say nothing about the extension.
  const c = connect((await b.get("/json/version")).webSocketDebuggerUrl, { where: "browser", timeoutMs: 10000 });
  await c.ready; await c.send("Target.createTarget", { url: EXTENSIONS }); c.close();
  let page;
  for (let i = 0; i < 20 && !page; i++) { await sleep(500); page = (await b.get("/json/list")).find((t) => t.type === "page" && /:\/\/extensions/.test(t.url)); }
  const p = connect(page.webSocketDebuggerUrl, { where: "extensions page", timeoutMs: 10000 });
  await p.ready; await sleep(1500);
  await p.ev("new Promise((r) => chrome.developerPrivate.updateProfileConfiguration({ inDeveloperMode: true }, r))");
  p.close();
  await sleep(1500);
  await stop(b);
  for (const [name, url] of [["an address ending in .pdf", `${origin}/start.pdf`], ["a publisher's address", `${origin}/doi/epdf/10.1/7`], ["a PDF named only in the query", `${origin}/get?id=1&format=pdf`],
    ["a file on this computer", pathToFileURL(join(extensionDir, "vendor/pdfjs/web/compressed.tracemonkey-pldi-09.pdf")).href], ["a web page", `${origin}/about-pdf.html`], ["a PDF nothing in the address shows (a known limit)", `${origin}/paper/1`]]) {
    const wantPages = /\/paper\/|\.html/.test(url) ? 0 : 14;
    seen.length = 0;
    b = await start(url);
    let at = "", pages = 0, ran = false, early = false;
    for (let i = 0; i < (wantPages ? 60 : 16) && !pages; i++) {
      await sleep(500);
      const targets = await b.get("/json/list");
      const sw = targets.find((x) => x.url.endsWith("/background/service-worker.mjs"));
      if (sw && !ran) {
        await sleep(2000); // the page it missed has loaded
        early = (await b.get("/json/list")).some((x) => x.type === "page" && x.url === url);
        const w = connect(sw.webSocketDebuggerUrl, { where: "worker", timeoutMs: 10000 }); await w.ready;
        await w.ev("chrome.runtime.onStartup.dispatch(); 1");
        w.close();
        ran = true;
        continue;
      }
      const t = targets.find((x) => x.type === "page" && (x.url.includes("127.0.0.1") || x.url.includes("tracemonkey")));
      if (!t) continue;
      at = t.url;
      if (!at.startsWith("chrome-extension://")) continue;
      const v = connect(t.webSocketDebuggerUrl, { where: "viewer", timeoutMs: 10000 });
      try { await v.ready; pages = await v.ev("window.PDFViewerApplication?.pdfViewer?.pagesCount || 0"); } catch { /* loading */ } finally { v.close(); }
    }
    // (Where the rules are there in time nothing is missed, the last one neither.)
    const ok = (pages === wantPages && (wantPages > 0 || at === url)) || (url.includes("/paper/") && !early && pages === 14);
    if (!ok) bad++;
    if (!ran) console.log("  the extension's worker was not seen in this start");
    console.log(`${ok ? "PASS" : "FAIL"} ${name} starts the browser: ${pages} pages at ${at.replace(/^chrome-extension:\/\/[a-z]+/, "extension:").slice(0, 90)}; ${early ? "it had opened natively first" : "the rules were there in time"}; asked ${seen.length}x`);
    await stop(b);
  }
} catch (e) { bad++; console.log("FAIL", e.message); } finally {
  if (b?.child.exitCode === null) killBrowser(b.child);
  server.close(); await sleep(500);
  try { rmSync(profile, { recursive: true, force: true }); } catch { /* still held */ }
}
console.log(bad ? "COLDSTART: FAIL" : "COLDSTART: PASS");
process.exit(bad ? 1 : 0);