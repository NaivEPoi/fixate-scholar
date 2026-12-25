// How often a page pass runs and what it asks the worker for. The pages are
// stubs: a pass is cancelled (reading mode off) once it has its data, or left
// waiting for it, so nothing is classified.
import { test } from "node:test";
import assert from "node:assert/strict";
import { TypographyEngine, InkRetryQueue, joinRuns } from "../../extension/viewer/typography/engine.mjs";
import { ReferencesFeature } from "../../extension/viewer/references/citations.mjs";

function setup() {
  const views = [];
  const container = {
    classList: { toggle() {} },
    getBoundingClientRect: () => ({ width: 0, height: 0 }),
  };
  const app = {
    appConfig: { mainContainer: container },
    pdfViewer: {
      get pagesCount() { return views.length; },
      getPageView: (i) => views[i],
    },
  };
  return { views, engine: new TypographyEngine(app, { emphasisMode: "bold" }) };
}

function pageView(id, over = {}) {
  const calls = { text: 0, annots: 0 };
  return {
    id,
    calls,
    div: { querySelector: () => null },
    textLayer: {
      div: { childElementCount: 1, dataset: {}, querySelectorAll: () => [] },
      highlighter: { textDivs: [{}] },
    },
    pdfPage: {
      getTextContent: async () => { calls.text++; return { items: [], styles: {} }; },
      getAnnotations: async () => { calls.annots++; return []; },
      ...over,
    },
  };
}

const settle = () => new Promise((r) => setImmediate(r));

test("a unit is one word with its micro sign, a Greek letter before a word is not (R73)", () => {
  const run = (...texts) => {
    let x = 0;
    const pairs = texts.map((str) => { const width = str.length * 5, p = { div: { textContent: str }, item: { str, width, height: 10, transform: [10, 0, 0, 10, x, 100] } }; x += width; return p; });
    return joinRuns(pairs).get(pairs.at(-1).div)?.head;
  };
  assert.equal(run("\u03bc", "Pa."), "\u03bc");
  assert.equal(run("\u00b5", "m wide"), "\u00b5");
  assert.equal(run("\u03bc", "values"), undefined);
  assert.equal(run("\u03b1", "Pa."), undefined);
  assert.equal(run("i", "th"), "i");
});

/** One pass over `pv`, stopped before it classifies. */
async function pass(engine, pv) {
  await engine.setEnabled(true);
  const done = engine.onTextLayerRendered(pv);
  await engine.setEnabled(false);
  await done;
  await settle();
}

test("a page's text content and annotations are asked of the worker once", async () => {
  const { engine } = setup();
  const pv = pageView(1);
  await pass(engine, pv);
  await pass(engine, pv);
  assert.deepEqual(pv.calls, { text: 1, annots: 1 });
  engine.onDocumentLoaded();
  await pass(engine, pv);
  assert.deepEqual(pv.calls, { text: 2, annots: 2 });
});

test("a failed page read is asked again", async () => {
  const { engine } = setup();
  let n = 0;
  const pv = pageView(1, { getAnnotations: async () => { if (!n++) throw new Error("worker"); return []; } });
  await pass(engine, pv);
  await pass(engine, pv);
  await pass(engine, pv);
  assert.equal(n, 2);
});

test("page data is kept for a bounded number of pages", async () => {
  const { engine } = setup();
  const pages = Array.from({ length: 40 }, (_, i) => pageView(i + 1));
  for (const pv of pages) await pass(engine, pv);
  await pass(engine, pages[39]);
  await pass(engine, pages[0]);
  assert.equal(pages[39].calls.text, 1);
  assert.equal(pages[0].calls.text, 2);
});

test("structure hints re-process only the pages that have an anchor", async () => {
  const { engine, views } = setup();
  await engine.setEnabled(true);
  const never = () => new Promise(() => {});
  const touched = [];
  for (const id of [1, 2, 3]) {
    const pv = pageView(id, { getTextContent: () => { touched.push(id); return never(); } });
    pv.div.getBoundingClientRect = () => ({ left: 0, right: 1, top: 0, bottom: 1 });
    views.push(pv);
  }
  engine.setStructureHints({ available: true, counts: {}, headings: new Map([[2, []]]), captions: new Map() });
  await settle();
  await settle();
  assert.deepEqual(touched, [2]);
});

test("refreshFonts resolves to the pages it picked, null after a full refresh", async () => {
  const { engine } = setup();
  assert.deepEqual(await engine.refreshFonts(["a"]), []);
  await engine.setEnabled(true);
  assert.deepEqual(await engine.refreshFonts(["a"]), []);
  assert.equal(await engine.refreshFonts([]), null);
});

test("a detail canvas retries a rect once, and only when it covers it", () => {
  const q = new InkRetryQueue();
  const rect = [0.1, 0.1, 0.2, 0.12];
  q.note(1, rect, false);
  assert.equal(q.take(1, [0.5, 0.5, 1, 1]), false, "not covered: kept");
  assert.equal(q.take(1, [0, 0, 0.5, 0.5]), true);
  q.note(1, rect, true, "ink", false); // the retry judged it from detail
  q.note(1, rect, false);
  assert.equal(q.take(1, [0, 0, 0.5, 0.5]), false);
});

test("a retry that never read the detail canvas leaves the rect to be queued again", () => {
  const q = new InkRetryQueue();
  const rect = [0.1, 0.1, 0.2, 0.12];
  q.note(1, rect, false);
  assert.equal(q.take(1, [0, 0, 1, 1]), true);
  q.note(1, rect, false); // detail canvas gone by the time of the read
  assert.equal(q.take(1, [0, 0, 1, 1]), true);
});

test("a sharp verdict is kept for a later retry, per kind, until a new pass", () => {
  const q = new InkRetryQueue();
  const rect = [0.1, 0.1, 0.2, 0.12];
  q.note(1, rect, true, "ink", false);
  assert.equal(q.judged(1, rect, "ink"), false);
  assert.equal(q.judged(1, rect, "fit"), undefined);
  q.reset(1);
  assert.equal(q.judged(1, rect, "ink"), undefined);
});

test("kept text content naming a font PDF.js has dropped is read again", async () => {
  const { engine } = setup();
  let loaded = "g_d0_f1", reads = 0;
  const pv = pageView(1, {
    getTextContent: async () => { reads++; return { items: [{ str: "a", fontName: loaded }], styles: {} }; },
    commonObjs: { has: (name) => name === loaded },
  });
  await pass(engine, pv);
  await pass(engine, pv);
  assert.equal(reads, 1);
  loaded = "g_d0_f3"; // cleanup, then a re-render
  await pass(engine, pv);
  assert.equal(reads, 2);
});

test("a rect judged from detail pixels is not queued, until a new pass", () => {
  const q = new InkRetryQueue();
  const rect = [0.1, 0.1, 0.2, 0.12];
  q.note(1, rect, true);
  q.note(1, rect, false);
  assert.equal(q.take(1, [0, 0, 1, 1]), false);
  q.reset(1);
  q.note(1, rect, false);
  assert.equal(q.take(1, [0, 0, 1, 1]), true);
});

test("reannotatePages adds to a pending full run instead of replacing it", () => {
  const idle = [];
  const saved = globalThis.requestIdleCallback, savedDocument = globalThis.document;
  globalThis.requestIdleCallback = (fn) => idle.push(fn);
  globalThis.document = { addEventListener() {} }; // the constructor listens for focus
  try {
    const views = [1, 2, 3].map((id) => ({ id, textLayer: { div: { childElementCount: 1 } } }));
    const app = {
      appConfig: { mainContainer: { getBoundingClientRect: () => ({ width: 0, height: 0 }) } },
      pdfViewer: { pagesCount: 2, getPageView: (i) => views[i] },
    };
    const refs = new ReferencesFeature(app);
    const done = [];
    refs.annotatePage = (pv) => done.push(pv.id);
    const drain = () => { while (idle.length) idle.shift()(); };
    refs.reannotateRendered();
    refs.reannotatePages([views[1], views[2]]);
    assert.equal(idle.length, 1, "one queue, one callback");
    drain();
    assert.deepEqual(done, [1, 2, 3]);
    done.length = 0;
    refs.reannotatePages([views[2]]);
    drain();
    assert.deepEqual(done, [3]);
  } finally {
    globalThis.requestIdleCallback = saved;
    globalThis.document = savedDocument;
  }
});
