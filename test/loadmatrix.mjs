// Does a PDF link OPEN? One row per way a server can hand a document over,
// each a real top-level navigation through the interception, against a local
// server that misbehaves the way real ones do (cookie walls, hotlink guards,
// HTML pages whose address ends in .pdf, links that work once, broken Range).
//
// A row passes when the tab ends where a reader needs it:
//   viewer  the document is open in FixateScholar
//   page    the tab shows the original address (an HTML page, or the browser's
//           own viewer) — never a dead viewer over something that was no PDF
//   banner  the viewer says it could not load it, and offers the way out
//   leave   the page in between, which says so when the browser got a download
//
// Usage: node test/loadmatrix.mjs [--only=text] [--verbose] [--incognito] [--part=1/2]
//   --part=1/2   every second row, for two runs side by side (about 45 s each)
//   --incognito  the same rows in a private window (extension allowed there)

import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

import { connect } from "./lib/cdp.mjs";
import { devtoolsPort, extensionBrowserPath, extensionDir, killBrowser, profileDir } from "./lib/env.mjs";

const flag = (name) => process.argv.includes(`--${name}`);
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7);
const verbose = flag("verbose");
const [part, parts] = (process.argv.find((a) => a.startsWith("--part="))?.slice(7) || "1/1").split("/").map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A valid PDF of `pages` pages, padded past the size where PDF.js turns to
 *  Range requests (two 64 KB chunks) when `pad` asks for it. */
function makePdf(pages = 3, pad = 0, firstPage = "4 0 R") {
  const objs = [];
  objs.push("<< /Type /Catalog /Pages 2 0 R >>");
  objs.push(`<< /Type /Pages /Count ${pages} /Kids [${Array.from({ length: pages }, (_, i) => (i ? `${4 + i * 2} 0 R` : firstPage)).join(" ")}] >>`);
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  for (let i = 0; i < pages; i++) {
    const filler = pad ? `\n%${"x".repeat(Math.floor(pad / pages))}` : "";
    const s = `BT /F1 12 Tf 72 700 Td (Page ${i + 1} of a document made for the load matrix.) Tj ET${filler}`;
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${5 + i * 2} 0 R /Resources << /Font << /F1 3 0 R >> >> >>`);
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  }
  let out = "%PDF-1.4\n";
  const at = [];
  objs.forEach((o, i) => { at.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
const SMALL = makePdf();
const BIG = makePdf(8, 1_200_000);
const NO_PAGE = makePdf(1, 0, "99 0 R"); // opens, and its page does not exist

const HOST = "papers.fxtest.example"; // not loopback: no localhost exemptions
const seen = new Map(); // path -> requests so far
const log = [];
const pdf = (res, body = SMALL, headers = {}, status = 200) => {
  res.writeHead(status, { "content-type": "application/pdf", "content-length": body.length, ...headers });
  res.end(body);
};
const html = (res, body = "<!doctype html><title>a page</title><h1 id=landed>A web page</h1>", status = 200, headers = {}) => {
  res.writeHead(status, { "content-type": "text/html; charset=utf-8", ...headers });
  res.end(body);
};
/** A correct Range server, with a hook to misbehave on the partial answers. */
const ranged = (req, res, body, onRange) => {
  const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || "");
  if (!m) return pdf(res, body, { "accept-ranges": "bytes" });
  if (onRange) return onRange(res, body, m);
  const from = +m[1], to = m[2] ? Math.min(+m[2], body.length - 1) : body.length - 1;
  return pdf(res, body.subarray(from, to + 1), { "content-range": `bytes ${from}-${to}/${body.length}`, "accept-ranges": "bytes" }, 206);
};
const cookieWall = (req, res, name) => (new RegExp(`(^|; )${req.socket.encrypted ? "s" : ""}${name}=1`).test(req.headers.cookie || "") ? pdf(res) : html(res, "<h1 id=landed>Please sign in</h1>", 403));

// name, path, what it must end as, and how the server answers.
const CASES = [
  ["plain .pdf", "/plain.pdf", "viewer", (q, r) => pdf(r)],
  ["upper-case .PDF", "/PLAIN.PDF", "viewer", (q, r) => pdf(r)],
  ["no extension, content-type only", "/pdf/1706", "viewer", (q, r) => pdf(r)],
  ["content-type with parameters, upper case", "/ct/1", "viewer", (q, r) => pdf(r, SMALL, { "content-type": "Application/PDF;charset=UTF-8" })],
  ["octet-stream .pdf", "/octet.pdf", "viewer", (q, r) => pdf(r, SMALL, { "content-type": "application/octet-stream" })],
  ["attachment", "/get/attachment", "viewer", (q, r) => pdf(r, SMALL, { "content-disposition": 'attachment; filename="a paper.pdf"' })],
  ["query with &", "/q.pdf?a=1&b=2", "viewer", (q, r) => (q.url === "/q.pdf?a=1&b=2" ? pdf(r) : html(r, "bad", 400))],
  ["no extension, query with &", "/dl?id=1&type=printable", "viewer", (q, r) => (q.url === "/dl?id=1&type=printable" ? pdf(r) : html(r, "bad", 400))],
  ["non-ASCII name", "/caf%C3%A9%20%E8%AE%BA%E6%96%87.pdf", "viewer", (q, r) => pdf(r)],
  ["redirect to the file", "/go.pdf", "viewer", (q, r) => { r.writeHead(302, { location: "/plain.pdf" }); r.end(); }],
  ["cross-site redirect", "/cdn/start.pdf", "viewer", (q, r) => { r.writeHead(302, { location: `http://cdn.other.example:${port}/plain.pdf` }); r.end(); }],
  ["bytes before the header", "/junk.pdf", "viewer", (q, r) => pdf(r, Buffer.concat([Buffer.from("\r\n\r\n"), SMALL]))],
  ["gzip content-encoding", "/gz.pdf", "viewer", (q, r) => pdf(r, gzipSync(SMALL), { "content-encoding": "gzip" })],
  // --- who is asking
  ["cookie SameSite=Lax (http)", "/wall/lax.pdf", "viewer", (q, r) => cookieWall(q, r, "lax")],
  ["cookie SameSite=Strict (http)", "/wall/strict.pdf", "viewer", (q, r) => cookieWall(q, r, "strict")],
  ["cookie SameSite=Lax (https)", "https:/wall/lax.pdf", "viewer", (q, r) => cookieWall(q, r, "lax")],
  ["cookie SameSite=Strict (https)", "https:/wall/strict.pdf", "viewer", (q, r) => cookieWall(q, r, "strict")],
  ["cookie wall, no extension", "/wall/view?id=lax", "viewer", (q, r) => cookieWall(q, r, "lax")],
  ["cookie set on the redirect", "/wall/hop.pdf", "viewer", (q, r) => {
    if (/hop=1/.test(q.headers.cookie || "")) return pdf(r);
    r.writeHead(302, { "set-cookie": "hop=1; Path=/; SameSite=Lax", location: (seen.get("/wall/hop.pdf") || 0) > 4 ? "/dead-loop" : "/wall/hop.pdf" }); r.end();
  }],
  ["refuses a foreign Origin", "/origin.pdf", "viewer", (q, r) => (q.headers.origin?.startsWith("chrome-extension:") ? html(r, "no", 403) : pdf(r))],
  ["hotlink guard: typed address", "/referer.pdf", "page", (q, r) => (q.headers.referer?.includes(HOST) ? pdf(r) : html(r, "<h1 id=landed>hotlink</h1>", 403))],
  ["hotlink guard: from the site's own page", "https:/referer/own.pdf", "page", (q, r) => (q.headers.referer?.includes(HOST) ? pdf(r) : html(r, "<h1 id=landed>hotlink</h1>", 403)), { from: true }],
  ["only a document request (native viewer)", "https:/secfetch.pdf", "page", (q, r) => (q.headers["sec-fetch-dest"] === "document" ? pdf(r) : html(r, "no", 403))],
  // --- not a PDF at all
  ["HTML page at a .pdf address", "/repo/blob/main/paper.pdf", "page", (q, r) => html(r)],
  ["HTML page, with a query", "/wiki/File:Paper.pdf?x=1&y=2", "page", (q, r) => html(r)],
  ["HTML page, with a #fragment", "/repo/frag.pdf#sec", "page", (q, r) => html(r), { asked: 2 }],
  ["login page behind a .pdf redirect", "/private.pdf", "page", (q, r) => { r.writeHead(302, { location: "/login" }); r.end(); }],
  ["HTML page that reloads itself", "/reload.pdf", "page", (q, r, n) => html(r, `<h1 id=landed>A web page</h1>${n < 6 ? "<script>setTimeout(() => location.reload(), 200)</script>" : ""}`)],
  ["404 with an HTML page", "/gone.pdf", "page", (q, r) => html(r, "<h1 id=landed>Not found</h1>", 404)],
  ["bot check, then the file", "/challenge.pdf", "page|viewer", (q, r) => html(r, "<h1 id=landed>Checking your browser</h1>", 403)],
  // --- links that change under the viewer
  ["works once (content-type only)", "/once/abc", "page", (q, r, n) => (n === 1 ? pdf(r) : html(r, "expired", 410))],
  ["503 first, then the file", "/flaky.pdf", "viewer", (q, r, n) => (n === 1 ? html(r, "busy", 503) : pdf(r))],
  ["connection dropped first", "/drop.pdf", "viewer", (q, r, n) => (n === 1 ? q.socket.destroy() : pdf(r))],
  // --- Range
  ["Range, honest", "/range/ok.pdf", "viewer", (q, r) => ranged(q, r, BIG)],
  ["Range advertised, answered 200 whole", "/range/whole.pdf", "viewer", (q, r) => ranged(q, r, BIG, (res, b) => pdf(res, b, { "accept-ranges": "bytes" }))],
  ["Range advertised, answered 416", "/range/416.pdf", "viewer", (q, r) => ranged(q, r, BIG, (res) => { res.writeHead(416); res.end(); })],
  ["Range advertised, answered 403", "/range/403.pdf", "viewer", (q, r) => ranged(q, r, BIG, (res) => html(res, "no", 403))],
  ["Range advertised, redirected off-origin", "/range/cdn.pdf", "viewer", (q, r) => ranged(q, r, BIG, (res) => { res.writeHead(302, { location: `http://cdn.other.example:${port}/range/ok.pdf` }); res.end(); })],
  ["Range advertised, connection dropped", "/range/drop.pdf", "viewer", (q, r) => ranged(q, r, BIG, (res) => res.destroy())],
  // --- the body
  ["503 for good, no page", "/down.pdf", "banner", (q, r) => { r.writeHead(503, { "content-type": "text/plain" }); r.end("down"); }],
  ["cut off half way", "/cut.pdf", "viewer|banner", (q, r) => { r.writeHead(200, { "content-type": "application/pdf", "content-length": BIG.length }); r.write(BIG.subarray(0, BIG.length / 2)); setTimeout(() => r.destroy(), 300); }],
  ["empty body", "/empty.pdf", "banner", (q, r) => pdf(r, Buffer.alloc(0))],
  ["opens, but has no readable page", "/nopage.pdf", "banner", (q, r) => pdf(r, NO_PAGE)],
  ["a download to the browser only", "https:/zip.pdf", "leave", (q, r) => (q.headers["sec-fetch-dest"] === "document" ? pdf(r, Buffer.from("PK"), { "content-type": "application/zip", "content-disposition": "attachment" }) : html(r, "no", 403))],
  ["text called .pdf", "/fake.pdf", "banner", (q, r) => pdf(r, Buffer.from("this is not a document"))],
];

let port = 0, tlsPort = 0, tickets = 0;
const handler = (req, res) => {
  const path = req.url;
  const n = (seen.get(path) || 0) + 1;
  seen.set(path, n);
  log.push({ path, n, h: req.headers });
  if (path.startsWith("/from?")) return html(res, `<a id=go href="${decodeURIComponent(path.slice(6))}">the paper</a>`);
  if (path === "/member.pdf") return /member=1/.test(req.headers.cookie || "") ? pdf(res) : html(res, "<h1 id=landed>Please sign in</h1>");
  if (path === "/signin") return html(res, "<h1 id=landed>Welcome</h1>", 200, { "set-cookie": "member=1; Path=/" });
  if (path === "/refresh.pdf") return html(res, "<h1 id=landed>Please wait</h1><script>setTimeout(() => location.reload(), 300)</script>");
  if (path === "/slow.pdf") return req.headers["sec-fetch-dest"] === "document" ? undefined : html(res, "no", 403);
  if (path === "/login") return html(res, "<h1 id=landed>Sign in</h1>");
  if (path === "/cookies") {
    // Cookies ignore the port, so the two schemes need names of their own.
    const tls = req.socket.encrypted ? "; Secure" : "", s = req.socket.encrypted ? "s" : "";
    res.writeHead(200, { "content-type": "text/html", "set-cookie": [`${s}lax=1; Path=/; SameSite=Lax${tls}`, `${s}strict=1; Path=/; SameSite=Strict${tls}`] });
    return res.end("<h1 id=landed>cookies set</h1>");
  }
  if (path.startsWith("/ticket/")) {
    // A new address for every navigation, good for that one only.
    if (req.headers["sec-fetch-dest"] !== "document") return html(res, "no", 403);
    if (path === `/ticket/${tickets}` && n === 1) return pdf(res);
    res.writeHead(302, { location: `/ticket/${++tickets}` }); return res.end();
  }
  const hit = CASES.find(([, p]) => p.replace(/^https:/, "").replace(/#.*/, "") === path.replace("?again", ""));
  if (hit) return hit[3](req, res, n);
  res.writeHead(404); res.end();
};

const userDataDir = profileDir("loadmatrix");
mkdirSync(userDataDir, { recursive: true });
const httpServer = createServer(handler);
await new Promise((r) => httpServer.listen(0, "127.0.0.1", r));
port = httpServer.address().port;

// The https rows need a certificate; without openssl they are SKIPPED, by name.
let tls = null;
try {
  const key = join(userDataDir, "k.pem"), cert = join(userDataDir, "c.pem"), cnf = join(userDataDir, "o.cnf");
  writeFileSync(cnf, `[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=v3\n[dn]\nCN=${HOST}\n[v3]\nsubjectAltName=DNS:${HOST}\n`);
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-keyout", key, "-out", cert, "-config", cnf], { stdio: "ignore" });
  tls = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, handler);
  await new Promise((r) => tls.listen(0, "127.0.0.1", r));
  tlsPort = tls.address().port;
} catch { console.log("(no openssl: the https rows are skipped)"); }

const since = Date.now();
const browser = spawn(extensionBrowserPath(), [
  "--remote-debugging-port=0", "--headless=new", "--no-first-run", "--no-default-browser-check",
  "--disable-sync", "--window-size=1200,900", "--ignore-certificate-errors",
  // http stays http: the profile's https-first upgrade is not what is measured.
  "--disable-features=HttpsUpgrades,HttpsFirstBalancedModeAutoEnable",
  "--host-resolver-rules=MAP *.example 127.0.0.1",
  `--user-data-dir=${userDataDir}`, `--load-extension=${extensionDir}`,
  `--disable-extensions-except=${extensionDir}`, "about:blank",
], { stdio: "ignore" });

let failures = 0, skipped = 0;
try {
  const dbg = await devtoolsPort(userDataDir, since);
  const get = async (p, method = "GET") => (await fetch(`http://127.0.0.1:${dbg}${p}`, { method })).json();
  let sw = null;
  for (let i = 0; i < 60 && !sw; i++) { sw = (await get("/json/list")).find((t) => t.type === "service_worker" && t.url.includes("service-worker.mjs")); if (!sw) await sleep(250); }
  if (!sw) throw new Error("extension service worker not found");
  const extId = new URL(sw.url).hostname;
  const version = await get("/json/version");
  const downloads = [];
  const root = connect(version.webSocketDebuggerUrl, { where: "browser", onEvent: (m) => { if (m.method === "Browser.downloadProgress") downloads.push(m.params); } });
  await root.ready;
  console.log(`${version.Browser}${flag("incognito") ? " (private window)" : ""}\n`);

  let browserContextId;
  if (flag("incognito")) {
    const { targetId } = await root.send("Target.createTarget", { url: "chrome://extensions" });
    const t = (await get("/json/list")).find((x) => x.id === targetId);
    const c = connect(t.webSocketDebuggerUrl); await c.ready; await sleep(1500);
    await c.ev(`new Promise((ok, no) => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: ${JSON.stringify(extId)}, incognitoAccess: true }, () => chrome.runtime.lastError ? no(new Error(chrome.runtime.lastError.message)) : ok(1)))`);
    await sleep(2500);
    c.close();
    ({ browserContextId } = await root.send("Target.createBrowserContext"));
  }
  await root.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: join(userDataDir, "dl"), eventsEnabled: true, ...(browserContextId ? { browserContextId } : {}) });
  const openTab = async () => {
    const { targetId } = await root.send("Target.createTarget", { url: "about:blank", ...(browserContextId ? { browserContextId } : {}) });
    const c = connect(`ws://127.0.0.1:${dbg}/devtools/page/${targetId}`, { where: "tab" });
    await c.ready;
    await c.send("Page.enable");
    return { ...c, targetId, done: async () => { c.close(); await root.send("Target.closeTarget", { targetId }).catch(() => {}); } };
  };
  const STATE = `(() => {
    if (location.protocol !== "chrome-extension:") return { at: "page", url: location.href, ready: document.readyState, landed: !!document.getElementById("landed") };
    if (location.pathname === "/viewer/leave.html") return { at: "leave", url: document.getElementById("go")?.href };
    const a = window.PDFViewerApplication;
    return { at: "viewer", url: a?.url, pages: a?.pdfDocument?.numPages || 0, rendered: !!document.querySelector(".page .textLayer span"),
      banner: document.getElementById("fxLoadError")?.textContent || "" };
  })()`;

  // A private window lives as long as its last tab, and its worker with it: one
  // stays open throughout, so that closing the others is seen.
  if (flag("incognito")) await openTab();
  const warm = await openTab();
  for (const u of [`http://${HOST}:${port}/cookies`, tls && `https://${HOST}:${tlsPort}/cookies`].filter(Boolean)) { await warm.send("Page.navigate", { url: u }); await sleep(900); }
  await warm.done();

  /** Where the tab ends. It must hold for a second: a banner that turns into the
   *  page a moment later is the page, and a page bounced back is not one. */
  const settle = async (tab, limit = 25000) => {
    const t0 = Date.now();
    let s = null, end = "none", since = 0;
    while (Date.now() - t0 < limit) {
      await sleep(100);
      s = await tab.ev(STATE).catch(() => null);
      const now = !s ? "none" : s.at === "page" ? (s.url === "about:blank" || s.url.startsWith("chrome-error:") ? "none" : "page")
        : s.at === "leave" ? "leave" : s.pages && s.rendered ? "viewer" : s.banner ? "banner" : "none";
      if (now !== end) { end = now; since = Date.now(); }
      if (end !== "none" && Date.now() - since > 1000) break;
    }
    return { end, s, ms: since ? since - t0 : -1 };
  };
  const report = (name, ok, end, want, { s, ms }) => {
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  ${name.padEnd(44)} -> ${end}${ok ? "" : ` (wanted ${want})`}  ${ms}ms, ${log.length} requests`);
    if (!verbose && ok) return;
    if (s?.banner) console.log(`        banner: ${s.banner.slice(0, 140)}`);
    if (s?.url) console.log(`        at:     ${s.url.slice(0, 140)}`);
    for (const l of log.slice(0, 8)) console.log(`        req ${l.path.slice(0, 50)} dest=${l.h["sec-fetch-dest"]} site=${l.h["sec-fetch-site"]} origin=${l.h.origin ?? "-"} referer=${l.h.referer ?? "-"} cookie=${l.h.cookie ? "yes" : "no"} range=${l.h.range ?? "-"}`);
  };
  let row = 0;
  const wanted = (name) => (only ? name.toLowerCase().includes(only.toLowerCase()) : row++ % parts === part - 1);
  const address = (path) => (path.startsWith("https:") ? `https://${HOST}:${tlsPort}${path.slice(6)}` : `http://${HOST}:${port}${path}`);
  const go = (tab, url) => tab.send("Page.navigate", { url }).catch(() => {});

  for (const [name, path, want, , opts = {}] of CASES) {
    if (!wanted(name)) continue;
    if (path.startsWith("https:") && !tls) { skipped++; console.log(`SKIP  ${name}`); continue; }
    seen.clear(); log.length = 0;
    const tab = await openTab();
    if (opts.from) {
      // As a reader gets there: a click on the site's own page.
      const url = new URL(address(path));
      await go(tab, `${url.origin}/from?${encodeURIComponent(url.href)}`);
      await sleep(800);
      log.length = 0;
      await tab.ev(`document.getElementById("go").click()`);
    } else await go(tab, address(path));
    const r = await settle(tab);
    // opts.asked: how often the server may be asked at most (no second detour).
    const calls = log.filter((l) => !/favicon/.test(l.path)).length;
    report(name, want.split("|").includes(r.end) && (!opts.asked || calls <= opts.asked + 1), `${r.end}${opts.asked ? ` ${calls}` : ""}`, want, r);
    await tab.done();
  }

  // --- more than one step
  const flow = async (name, want, run) => {
    if (!wanted(name)) return;
    seen.clear(); log.length = 0;
    const tab = await openTab();
    let got = "error", r = { ms: -1 };
    try { ({ got, r } = await run(tab)); } catch (e) { got = String(e.message || e).slice(0, 160); }
    report(name, got === want, got, want, r);
    await tab.done();
  };
  await flow("Back from a page at a .pdf address", "/login", async (tab) => {
    await go(tab, address("/login")); await settle(tab);
    await tab.ev(`location.href = "/repo/blob/main/paper.pdf"`); await settle(tab);
    await tab.ev("history.back()");
    const r = await settle(tab);
    return { got: r.end === "page" ? new URL(r.s.url).pathname : r.end, r };
  });
  await flow("the same address after signing in", "page viewer", async (tab) => {
    await go(tab, address("/member.pdf")); const first = await settle(tab);
    await go(tab, address("/signin")); await settle(tab);
    await go(tab, address("/member.pdf")); const r = await settle(tab);
    return { got: `${first.end} ${r.end}`, r };
  });
  await flow("a page's address asked for again: no detour", "page 1", async (tab) => {
    await go(tab, address("/wiki/File:Paper.pdf?x=1&y=2")); await settle(tab);
    seen.clear();
    await go(tab, address("/wiki/File:Paper.pdf?x=1&y=2")); const r = await settle(tab);
    return { got: `${r.end} ${seen.get("/wiki/File:Paper.pdf?x=1&y=2")}`, r };
  });
  // https, where a request says whether the viewer or the browser asks.
  if (tls) await flow("a page that keeps refreshing: one round", "page 2 1", async (tab) => {
    await go(tab, address("https:/refresh.pdf")); await settle(tab); await sleep(2500);
    const r = await settle(tab);
    const asked = log.filter((l) => l.path === "/refresh.pdf");
    const viewer = asked.filter((l) => l.h["sec-fetch-dest"] === "empty").length;
    return { got: `${r.end} ${viewer} ${asked.length - viewer >= 5 ? 1 : 0}`, r };
  });
  if (tls) await flow("Stop on the way to a slow page, then a PDF", "viewer", async (tab) => {
    for (let i = 0; i < 2; i++) { // the second time by a single-tab rule
      await go(tab, address("https:/slow.pdf")); await settle(tab);
      await tab.send("Page.stopLoading"); await sleep(400);
    }
    await go(tab, address("/plain.pdf"));
    const r = await settle(tab);
    return { got: r.end, r };
  });
  if (tls) await flow("a download by way of the page in between", "leave saved", async (tab) => {
    const before = downloads.length;
    // (an address of its own: the row above has taught the worker that /zip.pdf is no PDF)
    await go(tab, address("https:/zip.pdf?again"));
    const r = await settle(tab); await sleep(500);
    return { got: `${r.end} ${downloads.slice(before).some((d) => d.state === "completed") ? "saved" : "not saved"}`, r };
  });
  if (tls) await flow("a new address for every navigation: no loop", "page", async (tab) => {
    await go(tab, address("https:/ticket/start")); const r = await settle(tab);
    return { got: r.end, r };
  });
  await flow("a bypassed address with a #fragment", "page page", async (tab) => {
    await go(tab, address("/plain.pdf")); await settle(tab);
    await tab.ev(`chrome.storage.sync.set({ bypassUrls: [${JSON.stringify(address("/plain.pdf"))}, ${JSON.stringify(address("/q.pdf?a=1&b=2"))}] }).then(() => new Promise((r) => setTimeout(r, 800)))`);
    const ends = [];
    for (const p of ["/plain.pdf#page=2", "/q.pdf?a=1&b=2#page=2"]) {
      const other = await openTab();
      await go(other, address(p)); await sleep(1500);
      ends.push((await other.ev("location.href").catch(() => "")).startsWith("chrome-extension:") ? "viewer" : "page");
      await other.done();
    }
    // (the worker takes its rules back on the storage event, a moment later)
    await tab.ev("chrome.storage.sync.remove('bypassUrls').then(() => new Promise((r) => setTimeout(r, 800)))");
    return { got: ends.join(" "), r: { ms: 0 } };
  });
  await flow("a bypass entry of 1000 characters", "viewer page", async (tab) => {
    const long = address(`/plain.pdf?token=${"a1B-".repeat(240)}`);
    await go(tab, address("/plain.pdf")); await settle(tab);
    await tab.ev(`chrome.storage.sync.set({ bypassUrls: [${JSON.stringify(long)}, ${JSON.stringify(address("/octet.pdf"))}] }).then(() => new Promise((r) => setTimeout(r, 800)))`);
    const other = await openTab(); // one at a time: a hidden tab renders nothing
    await go(other, address("/plain.pdf")); const r = await settle(other); const third = await openTab();
    await go(third, address("/octet.pdf?dl=1")); const by = await third.ev("location.href").catch(() => "");
    await sleep(800);
    await tab.ev("chrome.storage.sync.remove('bypassUrls')");
    await other.done(); await third.done();
    return { got: `${r.end} ${by.startsWith("chrome-extension:") ? "viewer" : "page"}`, r };
  });
  // Another site sends the tab to a page here. The hand-over must not lend it
  // the extension's standing: a SameSite=Strict cookie stays out, as it would
  // have without this extension.
  for (const [how, link] of [
    ["a .pdf link", (u) => u],
    ["a link to the viewer", (u) => `chrome-extension://${extId}/vendor/pdfjs/web/viewer.html?file=${encodeURIComponent(u)}`],
  ]) for (const secure of [false, true]) {
    if (secure && !tls) { skipped++; continue; }
    await flow(`${how} on another site${secure ? " (https)" : ""}`, "page lax", async (tab) => {
      const u = address(`${secure ? "https:" : ""}/repo/blob/main/paper.pdf`);
      await go(tab, `http://evil.example:${port}/from?${encodeURIComponent(link(u))}`); await sleep(800);
      log.length = 0;
      await tab.ev(`document.getElementById("go").click()`);
      const r = await settle(tab);
      const doc = log.filter((l) => l.path === "/repo/blob/main/paper.pdf" && l.h["sec-fetch-dest"] !== "empty").at(-1);
      const cookies = (doc?.h.cookie || "").match(/lax|strict/g) || ["none"];
      if (verbose) console.log("        document request:", doc?.h["sec-fetch-site"], doc?.h["sec-fetch-dest"], doc?.h.cookie);
      return { got: `${r.end} ${[...new Set(cookies)].join("+")}`, r };
    });
  }
  if (!flag("incognito")) await flow("a local SCAN.PDF#page=2", "viewer 2", async (tab) => {
    const file = join(userDataDir, "SCAN.PDF");
    writeFileSync(file, SMALL);
    await go(tab, `${pathToFileURL(file).href}#page=2`);
    const r = await settle(tab);
    const page = r.end === "viewer" ? await tab.ev("PDFViewerApplication.page") : "";
    return { got: `${r.end} ${page}`.trim(), r };
  });

  // What is left behind: no single-tab rule may outlive its tab.
  if (!only) {
    await sleep(800);
    const tab = await openTab();
    await go(tab, `chrome-extension://${extId}/options/options.html`); await sleep(500);
    const left = await tab.ev("chrome.declarativeNetRequest.getSessionRules().then((rs) => rs.filter((r) => r.id >= 900).length)");
    const privateRules = await tab.ev("chrome.declarativeNetRequest.getSessionRules().then((rs) => JSON.stringify(rs.filter((r) => r.condition.urlFilter)))");
    await tab.done();
    const ok = left === 0;
    if (!ok) failures++;
    console.log(`${ok ? "PASS" : "FAIL"}  single-tab rules left over: ${left}`);
    if (flag("incognito")) {
      const kept = JSON.parse(privateRules);
      if (kept.length) failures++;
      console.log(`${kept.length ? "FAIL" : "PASS"}  addresses from the private window kept in rules: ${kept.length}`);
    }
  }
  root.close();
  console.log(`\n${failures ? `${failures} FAILED` : "ALL PASSED"}${skipped ? `, ${skipped} skipped` : ""}`);
  process.exitCode = failures ? 1 : 0;
} catch (e) {
  console.error("loadmatrix error:", e.message || e);
  process.exitCode = 2;
} finally {
  killBrowser(browser);
  httpServer.closeAllConnections?.(); httpServer.close(); tls?.closeAllConnections?.(); tls?.close();
  await sleep(500);
  try { rmSync(userDataDir, { recursive: true, force: true }); } catch { /* a handle may outlive the browser */ }
}
