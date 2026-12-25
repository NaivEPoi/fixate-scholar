import { test } from "node:test";
import assert from "node:assert/strict";

import { installLoadRecovery, probeDocument, recoverLoad, verdict } from "../../extension/viewer/load-recovery.mjs";

const PDF = { status: 200, type: "application/pdf", head: "%PDF-1.7" };
const HTML = { status: 200, type: "text/html; charset=utf-8", head: "<!doctype html>" };
const BUSY = { status: 503, type: "text/plain", head: "" };

test("what a server's answer means", () => {
  assert.equal(verdict(PDF), "pdf");
  assert.equal(verdict({ ...PDF, head: "\r\n\r\n%PDF-1.4" }), "pdf", "bytes before the header");
  assert.equal(verdict({ ...PDF, type: "text/html" }), "pdf", "the bytes outrank a wrong type");
  assert.equal(verdict(HTML), "page");
  assert.equal(verdict({ status: 404, type: "text/html", head: "" }), "page", "the site's own error page");
  assert.equal(verdict({ status: 403, type: "application/xml", head: "" }), "page", "a refusal the browser may get past");
  for (const status of [0, 408, 425, 500, 503]) assert.equal(verdict({ status, type: "", head: "" }), "busy", String(status));
  assert.equal(verdict({ status: 404, type: "", head: "" }), "other");
  assert.equal(verdict({ status: 429, type: "text/plain", head: "" }), "other", "too many requests is no reason for more");
  assert.equal(verdict({ status: 200, type: "application/pdf", head: "not one" }), "other");
});

/** recoverLoad with scripted answers; records what it did. */
async function run(answers, { wanted = () => true, reopen = true, handOver = true } = {}) {
  const did = [];
  const outcome = await recoverLoad({
    probe: async () => { did.push("probe"); return answers.shift(); },
    wait: async (ms) => { did.push(ms); },
    stillWanted: wanted,
    reopen: async () => { did.push("reopen"); return reopen; },
    handOver: async () => { did.push("hand over"); return handOver; },
  });
  return { outcome, did };
}

test("a document that is there is opened again; a web page gets the tab", async () => {
  assert.deepEqual(await run([PDF]), { outcome: "opened", did: ["probe", "reopen"] });
  assert.deepEqual(await run([HTML]), { outcome: "handed-over", did: ["probe", "hand over"] });
});

test("a passing failure is waited out, a lasting one ends after three questions", async () => {
  assert.deepEqual(await run([BUSY, PDF]), { outcome: "opened", did: ["probe", 800, "probe", "reopen"] });
  assert.deepEqual(await run([BUSY, BUSY, BUSY]), { outcome: "failed", did: ["probe", 800, "probe", 2500, "probe"] });
  const check = { status: 503, type: "text/html", head: "" }; // a bot check of the old kind
  assert.equal((await run([check, check, check])).outcome, "handed-over");
});

test("nothing is done to a tab whose reader has moved on", async () => {
  let asked = 0;
  const r = await run([HTML], { wanted: () => asked++ === 0 }); // gone while the probe was out
  assert.deepEqual(r, { outcome: "superseded", did: ["probe"] });
});

test("a step that does not work out is a failure, not a success", async () => {
  assert.equal((await run([PDF], { reopen: false })).outcome, "failed");
  assert.equal((await run([HTML], { handOver: false })).outcome, "failed", "an older background worker does not answer");
});

test("the probe reads the first kilobyte, not the document", async () => {
  let pulled = 0, cancelled = false;
  const body = new ReadableStream({
    pull(c) { pulled++; c.enqueue(new TextEncoder().encode("%PDF-1.7".padEnd(700, "x"))); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 });
  const answer = await probeDocument("https://a.example/x.pdf", async (url, { signal }) => {
    signal.addEventListener("abort", () => { cancelled = true; });
    return new Response(body, { headers: { "content-type": "application/pdf" } });
  });
  assert.equal(verdict(answer), "pdf");
  assert.equal(pulled, 2, "two chunks reach 1024 bytes");
  assert.ok(cancelled, "the rest is let go");
  assert.deepEqual(await probeDocument("https://a.example/x.pdf", async () => { throw new TypeError("Failed to fetch"); }), { status: 0, type: "", head: "" });
});

/** A viewer whose load has just failed with `error`. */
function failingApp(error, url) {
  const listeners = [];
  const promise = Promise.reject(error);
  promise.catch(() => {});
  return { url, pdfLoadingTask: { promise }, eventBus: { on: (_n, f) => listeners.push(f) }, listeners };
}
const settled = () => new Promise((r) => setTimeout(r, 20));

test("a load that failed before anyone listened is still dealt with, once", async () => {
  const failed = [];
  // A dropped file: nobody to ask again, so it is reported straight away.
  const app = failingApp(new Error("Invalid PDF structure."), "blob:chrome-extension://x/1");
  installLoadRecovery(app, { documentUrl: () => "https://a.example/x.pdf", onFailed: (u) => failed.push(u) });
  await settled();
  app.listeners.forEach((f) => f()); // the event, arriving after all
  await settled();
  assert.deepEqual(failed, ["blob:chrome-extension://x/1"]);
});

test("a password prompt the reader closed is not asked again", async () => {
  const failed = [];
  const error = Object.assign(new Error("No password given"), { name: "PasswordException" });
  const app = failingApp(error, "https://a.example/x.pdf");
  app.open = () => assert.fail("reopened");
  installLoadRecovery(app, { documentUrl: () => "https://a.example/x.pdf", onFailed: (u) => failed.push(u) });
  await settled();
  assert.deepEqual(failed, ["https://a.example/x.pdf"]);
});

test("a document whose pages never came is a failed load; an earlier one's error is not", async () => {
  const failed = [];
  const listeners = [];
  const app = {
    url: "blob:chrome-extension://x/2", // reported at once, so what counts as failed is all that shows
    pdfLoadingTask: { promise: Promise.resolve({}) },
    pdfViewer: { pagesPromise: Promise.resolve() },
    eventBus: { on: (_n, f) => listeners.push(f) },
  };
  installLoadRecovery(app, { documentUrl: () => "https://a.example/x.pdf", onFailed: (u) => failed.push(u) });
  listeners.forEach((f) => f());
  await settled();
  assert.deepEqual(failed, [], "its own pages are there");
  app.pdfViewer.pagesPromise = Promise.reject(new Error("Page 1 not found"));
  app.pdfViewer.pagesPromise.catch(() => {});
  listeners.forEach((f) => f());
  await settled();
  assert.deepEqual(failed, ["blob:chrome-extension://x/2"]);
});

test("a second failure right after the reopening is final, however soon it comes", async () => {
  const failed = [], url = "https://a.example/x.pdf";
  let opened = 0;
  const app = failingApp(new Error("Invalid PDF structure."), url);
  app.open = async () => {
    opened++;
    app.pdfLoadingTask = null;
    await null; // (PDF.js closes the failed document first)
    const promise = Promise.reject(new Error("Invalid PDF structure."));
    promise.catch(() => {});
    app.pdfLoadingTask = { promise };
    app.listeners.forEach((f) => f()); // before anyone has seen the new task
    throw new Error("Invalid PDF structure.");
  };
  const real = globalThis.fetch;
  globalThis.fetch = async () => new Response("%PDF-1.7", { headers: { "content-type": "application/pdf" } });
  try {
    installLoadRecovery(app, { documentUrl: () => url, onFailed: (u) => failed.push(u) });
    await settled(); await settled();
  } finally { globalThis.fetch = real; }
  assert.equal(opened, 1, "opened again once");
  assert.deepEqual(failed, [url], "and reported once");
});
