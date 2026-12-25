// Applies fixation emphasis to PDF.js text layers.
//
// PDF.js paints glyphs on a canvas and overlays transparent, absolutely
// positioned text spans for selection/search. With the mode on we:
//   1. pick the spans belonging to the main document text (dominant body
//      font size — table/figure/caption/footnote text stays untouched on
//      the canvas),
//   2. make those spans visible in the document's own embedded font (the
//      FontFaces PDF.js loaded for the canvas) at the original size,
//   3. cover the duplicate canvas glyphs with a per-span mask layer placed
//      between the canvas and the text layer,
//   4. rewrite each span as bold-prefix + rest,
//   5. re-calibrate the span's scaleX so its rendered width still matches
//      the original glyph run (keeps selection/search geometry usable).
// Everything is reversible: pristine markup is kept in a WeakMap and restored
// on toggle-off. Work happens in idle-time chunks to avoid jank.

import { emphasizeParts, leftWhole } from "./segmenter.mjs";
import { findCitations, findInternalRefs, REF_LEADER_END, REF_ITEM_START } from "../references/parser.mjs";
import { scanRules } from "./rules.mjs";
import { artUnder, barsNear, misnamedWords, printedWords, vectorArt } from "./vector-art.mjs";
import { colourRuns, inkColour, wrapInk } from "./ink-runs.mjs";
import { anchorNear } from "./pdfhints.mjs";
import { buildLines, pageFeatures, textShape, tokensOfItems } from "./line-features.mjs";
import { classify, loadLineModel, releasesKeep } from "./line-model.mjs";

// The line classifier (line-model.mjs; trained in ml on DocBank and
// DocLayNet, exported by export_js.py), fetched once when the option is on;
// null when the file is not there. A class in LINE_MODEL_KEEP at its
// confidence or better keeps its candidates — evidence beside the rules,
// never against them.
let lineModelPromise = null;
let lineModelLoaded = null; // the model once resolved, for the synchronous first stage
// The classes the model may keep a line for, and the confidence each needs.
// Read against the rules on this project's 49 papers (ml/README.md, "In the
// engine"): of 190 spans the model kept at 0.75 across all its classes,
// the table rows and most headings were real gains the rules had missed
// (cells of a sparse table, a small-caps table title, a lettered
// sub-heading), while nearly every "caption", "furniture", "figure" and
// "formula" keep was body prose — a sentence under a figure or naming one,
// a page's last lines, a sentence's tail — so those classes stay with the
// rules here. The model's edge on those classes is real on unfamiliar
// layouts (DocLayNet), where the rules OVER-keep; the release below is
// how it is spent.
const LINE_MODEL_KEEP = { table: 0.75, heading: 0.9 };
// The release: a span the block pass kept for a WEAK reason — `line-head`,
// a line read as a heading — goes back to processing when the model names
// its line `text` at the confidence given AND the span has the shape of
// prose (releasesKeep: no number or list marker at the head of its line,
// of itself, or beside it on its baseline; `lower` lowercase words of its
// own; and `long` of them or a sentence's end). The rule fires on body
// prose on layouts it was not written for — a paragraph's last line under
// an outline anchor, a line of prose between inline formulas — and its
// own prose tests were already applied. The shape test is there because
// the model's confidence alone does not tell that prose from the
// affiliations, numbered reference entries, table stubs and box titles it
// names text just as confidently (the extra corpus: 31 gains against 68
// losses without it), and it reads the span rather than the model's line
// because that line joins a page's columns. `table-aligned` is not in the
// policy: read on the gate corpora, its releases were cells of tables whose
// cells are sentences — a label column beside a column of one-sentence
// descriptions — 8 lines of prose against 37 emphasised cells
// (ml/README.md, "In the engine"); the
// model names a sentence-shaped cell text, and no shape test tells it from
// a sentence. Rendering reasons (special-or-short, vector-art, rotated,
// mojibake, ocr-layer, refs-region) are not block reasons and
// are never released: the release lifts only the block pass's veto, and
// every other filter still applies to the span afterwards.
const LINE_MODEL_RELEASE = { "line-head": { p: 0.95, lower: 4, long: 8 } };
const LINE_MODEL_PATH = "vendor/model/line-model.json";
/** Whether the extension's package holds `path`. Asked of the package, since a
 *  request for a file that is not there is an error in the console whatever the
 *  caller does with it, and no published build holds the model. */
function inPackage(path) {
  return new Promise((resolve) => {
    chrome.runtime.getPackageDirectoryEntry((dir) => {
      if (chrome.runtime.lastError || !dir) return resolve(false);
      dir.getFile(path, {}, () => resolve(true), () => resolve(false));
    });
  });
}
function ensureLineModel() {
  if (lineModelPromise) return lineModelPromise;
  lineModelPromise = (async () => {
    try {
      if (!(await inPackage(LINE_MODEL_PATH))) return null;
      const res = await fetch(new URL(`../../${LINE_MODEL_PATH}`, import.meta.url));
      if (!res.ok) return null;
      lineModelLoaded = loadLineModel(await res.json());
      return lineModelLoaded;
    } catch { return null; }
  })();
  return lineModelPromise;
}
// The page's lines, their features and the model's verdicts: the page's
// items become the lines and features of line-features.mjs — the same
// numbers the model was trained on, which a fixture test holds the two
// extractors to. `lineOf` maps each item to its line. Null when the page
// has no view, or when anything in the computation fails: the rules alone.
function lineVerdicts(pageView, allPairs) {
  try {
    const view = pageView.pdfPage?.view;
    if (!view) return null;
    const pageW = view[2] - view[0], pageH = view[3] - view[1];
    const fontNameOf = (it) => { try { return pageView.pdfPage.commonObjs.get(it.fontName)?.name ?? it.fontName; } catch { return it.fontName; } };
    const items = allPairs.map((p) => p.item).filter((it) => it?.transform && it.str);
    const shifted = items.map((it) => ({ ...it, transform: [it.transform[0], it.transform[1], it.transform[2], it.transform[3], it.transform[4] - view[0], it.transform[5] - view[1]] }));
    const tokens = tokensOfItems(shifted, pageW, pageH, fontNameOf);
    // each token remembers its item (tokensOfItems keeps the source index in slot 9)
    const lines = buildLines(tokens);
    const feats = pageFeatures(lines);
    const lineOf = new Map();
    lines.forEach((L, li) => { for (const t of L) lineOf.set(items[t[9]], li); });
    const verdicts = feats.map((f) => classify(lineModelLoaded, f));
    return { lines, feats, verdicts, lineOf };
  } catch { return null; }
}

// A face whose LOWERCASE glyphs are small capitals, by measure (R58). A
// subset font that holds a word's small-cap glyphs and its lowercase ones
// maps both to the same code points — a proof's "Proof." set in small caps
// and the sentence after it in the same face. The canvas draws by glyph
// and is right; the overlay draws by code point through the face PDF.js
// built, where one glyph per code point survives, and the sentence came
// back in small capitals throughout, emphasised. Its name is the text
// face's, so SPECIAL_FONT cannot know it. Measured once the face is loaded
// (a face not yet loaded is unknown, and the page is processed again when
// it arrives) by the shape a small capital cannot have: a lowercase p, q,
// y, g or j reaches below the baseline and a b, d, h, k or l reaches the
// capitals' height, where a small capital at those code points does
// neither. Height alone would not do — an x-height stands at 0.65 to 0.73
// of the capitals on ordinary text faces, small capitals only a little
// higher. A letter the subset lacks falls back to the sans-serif the text
// layer names, which has its descenders and ascenders, so it never counts;
// a glyph that drew nothing (no ascent) never counts either. `fontName` is
// the loaded family itself (PDF.js's g_d0_fN).
let faceProbeCtx = null;
const faceProbeMemo = new Map(); // family -> true | false (an unknown face is not remembered)
function smallCapsByMeasure(family) {
  if (faceProbeMemo.has(family)) return faceProbeMemo.get(family);
  if (typeof document === "undefined" || !document.fonts?.check) return null;
  let verdict = null;
  try {
    const spec = `100px "${family}"`;
    if (!document.fonts.check(spec)) return null; // not loaded yet: unknown, measured on the next pass
    faceProbeCtx ??= document.createElement("canvas").getContext("2d");
    const ctx = faceProbeCtx;
    ctx.font = `${spec}, sans-serif`;
    const asc = (t) => ctx.measureText(t).actualBoundingBoxAscent || 0;
    const desc = (t) => ctx.measureText(t).actualBoundingBoxDescent || 0;
    const wid = (t) => ctx.measureText(t).width || 0;
    const cap = Math.max(asc("H"), asc("X"), asc("E"));
    // A letter the face lacks is drawn by the fallback and measures exactly
    // as the fallback does; such a letter says nothing about the face.
    const fb = {};
    ctx.font = "100px sans-serif";
    for (const t of ["p", "q", "y", "g", "j", "b", "d", "h", "k", "l"]) fb[t] = [asc(t), desc(t), wid(t)];
    ctx.font = `${spec}, sans-serif`;
    const own = (t) => { const f = fb[t]; return Math.abs(asc(t) - f[0]) > 0.5 || Math.abs(desc(t) - f[1]) > 0.5 || Math.abs(wid(t) - f[2]) > 0.5; };
    if (cap > 0) {
      const drawn = (t) => asc(t) > cap * 0.4 && own(t);
      const flat = ["p", "q", "y", "g", "j"].filter((t) => drawn(t) && desc(t) < cap * 0.05);
      const low = ["b", "d", "h", "k", "l"].filter((t) => drawn(t) && asc(t) < cap * 0.85);
      verdict = flat.length > 0 || low.length > 0;
      if (globalThis.__fxDebug) (globalThis.__fxFaceProbe ??= {})[family] = { cap: +cap.toFixed(1), flat: flat.join(""), low: low.join(""), p: +(desc("p") / cap).toFixed(2), b: +(asc("b") / cap).toFixed(2) };
    }
  } catch { verdict = null; }
  if (verdict !== null) faceProbeMemo.set(family, verdict);
  return verdict;
}

// Spans rewritten per idle callback. Each batch reads its rects, rewrites
// its spans and is measured again — one forced layout a batch — so a bigger
// batch is fewer layouts, and a longer task: at 150 a page's candidates fit
// in one batch, and with the first stage in the same callback the task ran
// 140–170 ms on a 2x display, a skipped frame on every page while scrolling.
// 60 trades a couple of layouts a page for tasks under ~60 ms (R55).
const CHUNK = 60;
// ...and what a batch is sized to. Sixty spans cost 25-50 ms, one task: the
// frames a reader loses while a page is being processed under the pointer.
// A batch now takes as many spans as fit BATCH_MS at the latest batch's cost
// per span — and the idle period's own remaining time, which is a few ms
// while the page scrolls — MIN_CHUNK at least (a batch pays one layout
// whatever its size), CHUNK at most. One batch to a callback once it has
// used most of that: two that each fit made one task of twice the length.
const BATCH_MS = 22;
const MIN_CHUNK = 10;
const BATCH_WAIT_MS = 70;
const ABSTRACT = /^\s*abstract\s*$/i;
// Words that end in a period WITHOUT ending a sentence. A run-in heading is cut
// at its first terminator, and an abbreviation inside the title — "Model vs.
// user interaction:", "Dr. Smith's approach." — looks exactly like one, which
// cut the heading mid-title and left the remainder to be emphasized as body.
const ABBREVIATION =
  /^(?:vs|cf|e\.g|i\.e|etc|al|Dr|Mr|Mrs|Ms|Prof|Fig|Figs|Tab|Eq|Eqs|Sec|Secs|Ch|App|No|Vol|pp|approx|resp|viz)\.$/i;

// PDF.js's drag-selection helper relocates its `.endOfContent` div next to the
// selection edge on every selectionchange, and before patch 5 (see
// scripts/fetch-pdfjs.mjs) a drag whose edge landed inside one of our
// <b class="fx-b"> prefixes parked it INSIDE the text span. Rewriting such a
// span (replaceChildren here, innerHTML in #restorePage) would DESTROY that
// node while PDF.js still holds it in its #textLayers map — selection would
// stay broken on the page even after toggling reading mode off. Hoist it back
// to the layer first. Cheap, and keeps us safe if a future PDF.js finds a new
// way to nest it.
function evictEndOfContent(span, layerDiv) {
  const stray = span.querySelector(".endOfContent");
  if (stray) (layerDiv ?? span.closest(".textLayer") ?? span).append(stray);
}

// Faces that are never emphasized — they mark intentional special typography:
// TeX/Type1 math and symbol fonts, monospace/typewriter (code, URLs), small
// caps (system names), and bold display variants.
//
// Every Computer Modern alternative is listed in BOTH cases: LaTeX Type1 subset
// names are conventionally UPPERCASE ("ABCDEF+CMBX12"), and a lowercase-only
// alternative silently misses that whole family (see R17 — the same hazard hid
// `CMTI` from ITALIC_FONT). `CMTT` needs no entry of its own; `TT(?=[0-9-])`
// already reaches it.
// The math/symbol faces alone. TeX sets DISPLAYED equations in these, and a
// displayed equation is never table structure — see isDisplayMathRow in
// #classifyBlocks, which uses this to keep the table passes off math-broken
// paragraphs.
export const MATH_FONT =
  /CMMI|CMSY|CMEX|CMBSY|MSAM|MSBM|Math|Symbol|cmmi|cmsy|cmex|cmbsy|msam|msbm|stmary|rsfs|eufm|eusm|wasy|esint|MnSymbol|AMSa|AMSb/;
export const SPECIAL_FONT = new RegExp(
  [
    MATH_FONT.source, // math
    // `Mon[oL]` also covers URW Nimbus Mono ("NimbusMonL-Regu"), the standard
    // LaTeX Courier clone — its name has no "Mono" in it, so code and URLs set
    // in it used to be treated as body text and emphasized.
    // Code faces LaTeX packages embed under their own names: Inconsolata
    // (zi4, "Inconsolatazi4-Regular" — an ACL prompt listing in it was
    // emphasized), Source Code Pro, Fira Code, the EC/TX typewriters, and
    // Courier as the PSNFSS "pcr" family.
    "cmtt|Typewriter|Mon[oL](?![a-z])|Courier|Consol|Menlo|LMTT|TT(?=[0-9-])|Inconsolata|SourceCode|FiraCode|(?:^|\\+)(?:ectt|ECTT|txtt|TXTT)(?![A-Z]*\\+)|(?:^|\\+)pcr[rbo]", // monospace
    "CMCSC|cmcsc|SmallCaps|[-+]SC(?![a-z])|Caps(?![a-z])", // small caps
    // Linux Libertine / Biolinum (ACM's acmart) name the bold face by a
    // suffix letter: LinLibertineTB, LinLibertineTBI, LinBiolinumTB. Missed,
    // every run-in heading of an ACM paper was emphasized as body.
    "Bold|bold|CMBX|cmbx|Heavy|Black(?![a-z])|Medi(?![a-z])|Lin(?:Libertine|Biolinum)[A-Z]*B", // bold display variants
  ].join("|"),
);
// Bold/medium display faces only — the subset of SPECIAL_FONT used to spot
// unlabelled run-in headings (a bold paragraph lead-in like "Minimizing
// duplicate states."). Kept (masked + redrawn) bold text renders lighter than
// the canvas, so such headings are skipped to the canvas instead. Keep the
// bold alternatives here identical to SPECIAL_FONT's bold line above.
export const BOLD_FONT = /Bold|bold|CMBX|cmbx|Heavy|Black(?![a-z])|Medi(?![a-z])|Lin(?:Libertine|Biolinum)[A-Z]*B/;
// Italic faces. Two consumers: styled run-in paragraph leads ("Establishing
// privacy-preserving mutual authentication …:" set in underlined italics) are
// kept on the canvas, because processing such a lead erases its UNDERLINE
// (canvas art hugging the glyphs) with the mask — ordinary inline italic
// emphasis is untouched, since that rule requires the italic run to open the
// line and end with a colon; and a PROCESSED span in a bundled reading font
// gets fontStyle:italic re-applied, because swapping the face would otherwise
// flatten the document's italics to roman.
//
// Both name cases are listed for the Computer Modern faces, as in SPECIAL_FONT:
// LaTeX Type1 subsets are conventionally UPPERCASE ("ABCDEF+CMTI10"), and only
// matching `cmti` left italic body prose rendering UPRIGHT. `Ital(?![a-z])`
// covers URW Nimbus (the standard LaTeX Times clone), whose italics are named
// `NimbusRomNo9L-ReguItal` / `-MediItal` — no hyphen before `Ital`, so neither
// `Italic` nor `-It(?![a-z])` reached them.
// SPECIAL_FONT / BOLD_FONT / ITALIC_FONT are exported for fontclass.test.mjs —
// the face-name tables there are the guard against a whole CLASS of face going
// unrecognized (a case variant, a name spelled without the expected hyphen).
export const ITALIC_FONT = /Italic|italic|Oblique|Slanted|Ital(?![a-z])|CMTI|CMMI|cmti|cmmi|-It(?![a-z])|Libertine\w*I(?![a-zA-Z])/;

/**
 * Whole lowercase WORDS in a string — the prose signal used by the rule-bounded
 * zone exemption (the paragraph that legitimately sits between two framed
 * listings stays emphasized).
 *
 * A word must begin at a boundary and end at one, which is what separates prose
 * from code: `/[a-zà-ÿ]{2,}/g` counted the letter runs INSIDE identifiers, so a
 * query line of the shape `RETURN x.name AS label, y.name AS owner,` scored as
 * high as a sentence, and a lone camelCase continuation line (`itemCount`)
 * scored 2 ("item" + "ount") and chained off it as that paragraph's tail — the
 * span was then processed inside a framed listing, the only remaining table leak
 * in either corpus. Here such a token scores 0 and `parseName ( id )` scores 1.
 */
export function proseWordCount(s) {
  return (s.match(/(?:^|[\s(“"'])[a-zà-ÿ]{2,}(?=[\s.,;:)\]”"']|$)/g) || []).length;
}

// Bundled reading fonts (SIL OFL, vendored by scripts/fetch-pdfjs.mjs);
// @font-face rules live in overlay.css. These ship real 700 weights, so
// emphasis uses true bold instead of the original-mode hairline stroke.
const FONT_STACKS = {
  atkinson: '"FX Atkinson Hyperlegible", sans-serif',
  inter: '"FX Inter", sans-serif',
  literata: '"FX Literata", serif',
  lexend: '"FX Lexend", sans-serif',
  "source-serif-4": '"FX Source Serif 4", serif',
};

// Per-font visual scale factor normalizing visual x-height and glyph metrics to
// standard paper typefaces (e.g. Computer Modern, Times New Roman). Modern
// screen reading typefaces have 12-22% larger x-heights and wider letterforms;
// scaling prevents font-swap bloat, horizontal squeeze, and cramped word gaps.
const FONT_SCALES = {
  original: 1.0,
  atkinson: 0.96,
  inter: 0.93,
  literata: 0.91,
  lexend: 0.92,
  "source-serif-4": 0.91,
};

// Base word-spacing boost (em) for fonts whose native space glyph is
// unusually narrow (e.g. Literata native space is 0.20em vs standard 0.25-0.28em).
const FONT_BASE_WORD_SPACING = {
  literata: 0.04,
  "source-serif-4": 0.02,
};

// How long a pass waits for a bundled face to load (#bundledFacesReady)
// before it goes ahead in the fallback, as every pass did before the wait.
const FACE_LOAD_MS = 3000;

// Characters that can sit either side of a mid-word span break: Latin letters,
// the accent glyphs TeX sets separately, and intra-word punctuation.
const WORD_EDGE = /[A-Za-z\u00c0-\u024f'\u2019\u00a8\u00b4\u0060\u00af\u00b8\u02c6\u02c7\u02d8\u02d9\u02da\u02db\u02dc\u02dd]/;
// Script families a span's letters may belong to; three of them in one span
// is a text layer that does not say what the page says (candidate filter).
const MOJIBAKE_SCRIPTS = [
  /\p{Script=Latin}/u, /\p{Script=Greek}/u, /\p{Script=Cyrillic}/u, /\p{Script=Armenian}/u,
  /[\p{Script=Arabic}\p{Script=Syriac}\p{Script=Hebrew}]/u,
  /[\p{Script=Tibetan}\p{Script=Georgian}\p{Script=Thai}\p{Script=Devanagari}]/u,
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u,
];
const HEAD_FRAG = new RegExp(WORD_EDGE.source + "+$");
const TAIL_FRAG = new RegExp("^" + WORD_EDGE.source + "+");

/** Two settings objects that differ at most in `enabled` (values compared as JSON). */
function sameExceptEnabled(a, b) {
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (k !== "enabled" && JSON.stringify(a[k]) !== JSON.stringify(b[k])) return false;
  }
  return true;
}

/**
 * Pairs of text-layer spans that carry one word between them.
 *
 * Two spans continue the same word when they sit on the SAME baseline with no
 * room for a space between them (PDF.js would have emitted the space
 * character) and the characters facing each other across the break are both
 * word characters. Returns div -> {head, tail, prev, next}: `head` is the
 * fragment the previous span ended with, `tail` the fragment the next span
 * starts with, `prev`/`next` those spans' divs.
 */
// The narrowest rendered word gap a bundled face is let down to (em), and the
// width of each face's own space, measured once (in em: it scales with size).
const MIN_WORD_GAP_EM = 0.205;
const SPACE_EM = new Map();
function spaceEmOf(span, mode) {
  if (SPACE_EM.has(mode)) return SPACE_EM.get(mode);
  let em = 0;
  try {
    const family = getComputedStyle(span).fontFamily;
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.font = `100px ${family}`;
    em = ctx.measureText("a a").width / 100 - ctx.measureText("aa").width / 100;
  } catch { em = 0; }
  if (em > 0.05 && em < 0.6) SPACE_EM.set(mode, em); // (a fallback face not yet swapped in is not remembered as zero)
  return em > 0.05 && em < 0.6 ? em : 0;
}
// The same for a face of the document's own, by its family: null where it is not
// known. (A face whose space glyph has no width at all is common: PDF text
// positions its words and need not print a space.)
const EMBEDDED_SQUEEZE = 0.96; // the least --scale-x given for the sake of the spaces
const TRIMMED_SPACE_EM = 0.25;
const EMBEDDED_SPACE = new Map();
let embeddedCtx = null;
function embeddedSpaceEm(span) {
  const family = span.style.fontFamily;
  if (!family) return null;
  let em = EMBEDDED_SPACE.get(family);
  if (em === undefined) {
    em = null;
    try {
      embeddedCtx ??= document.createElement("canvas").getContext("2d");
      embeddedCtx.font = `100px ${family}`;
      em = embeddedCtx.measureText("a a").width / 100 - embeddedCtx.measureText("aa").width / 100;
      if (!(em > -0.01 && em < 0.6)) em = null;
    } catch { em = null; }
    if (EMBEDDED_SPACE.size > 400) EMBEDDED_SPACE.clear();
    EMBEDDED_SPACE.set(family, em);
  }
  return em === null ? null : Math.max(0, em);
}
export function joinRuns(allPairs) {
  const out = new Map();
  for (let k = 1; k < allPairs.length; k++) {
    const a = allPairs[k - 1];
    const b = allPairs[k];
    const ia = a?.item;
    const ib = b?.item;
    if (!a?.div || !b?.div || !ia?.transform || !ib?.transform) continue;
    const h = Math.min(ia.height || 0, ib.height || 0);
    if (!(h > 0)) continue;
    const aText = (a.div.textContent ?? "").trimEnd();
    const bText = b.div.textContent ?? "";
    if (Math.abs(ia.transform[5] - ib.transform[5]) > h * 0.3) {
      // Different lines — a word BROKEN AT A LINE END ("findabil-" / "ity")
      // continues on the next line down, in the same column, in lowercase.
      // Its tail is a continuation like any other: no emphasis of its own,
      // and the head's prefix sized against the whole word. Every such tail
      // used to open in bold ("it" of "ity"), a fixation mark on a word
      // already fixated on the line above (R55, every justified paper).
      const down = ia.transform[5] - ib.transform[5];
      if (!(down > h * 0.5 && down < h * 2.2)) continue;
      if (!/[A-Za-zÀ-ɏ]-$/.test(aText) || !/^[a-zà-ɏ]/.test(bText)) continue;
      // The next line starts at the column's edge, at or left of where this
      // span starts (an indent apart), and the two share a column.
      if (ib.transform[4] > ia.transform[4] + h || ia.transform[4] + (ia.width ?? 0) - ib.transform[4] > h * 60) continue;
      // The last 64 characters only: HEAD_FRAG is anchored at the end, not
      // the start, so on a span of one long run it was quadratic (R55
      // security review); no word fragment at a line end is longer.
      const head = HEAD_FRAG.exec(aText.replace(/-$/, "").slice(-64))?.[0];
      const tail = TAIL_FRAG.exec(bText)?.[0];
      if (!head || !tail) continue;
      out.set(a.div, { ...(out.get(a.div) ?? {}), tail, next: b.div, wrapNext: true });
      out.set(b.div, { ...(out.get(b.div) ?? {}), head, prev: a.div, wrapPrev: true });
      continue;
    }
    const gap = ib.transform[4] - (ia.transform[4] + (ia.width ?? 0));
    // A space fits — or the next span starts well BEHIND this one's end: not a
    // word continuing but a jump back (another column on the same baseline).
    // A TeX accent sits over the letter after it, so a continuation may start
    // a little behind; never a line height behind.
    if (gap >= h * 0.15 || gap < -h) continue;
    // ...and a space the span itself carries is a space: "… the value of "
    // ends on one, its box reaches to the math letter after it, and the two
    // were joined as one word — the letter was kept, and five words of the
    // sentence stayed with it (a public paper).
    if (/\s$/.test(a.div.textContent ?? "") || /^\s/.test(bText)) continue;
    // A one- or two-character head wholly in Latin Extended-B or IPA is a
    // glyph of a font with no usable ToUnicode map (a fullwidth paren read as
    // U+022A on a Japanese paper, R55), not a word's first letters: joined,
    // the word after it was a continuation and lost its emphasis.
    const aTrim = aText.trim();
    if ([...aTrim].length <= 2 && /^[ƀ-ʯ]+$/.test(aTrim)) continue;
    const tail = TAIL_FRAG.exec(bText)?.[0];
    // (A unit under its micro sign is one word too: "1 μPa" had its P in bold, R73.)
    const head = HEAD_FRAG.exec(aText.slice(-64))?.[0] ?? (tail?.length <= 3 ? /[\u00b5\u03bc]$/.exec(aText)?.[0] : undefined); // bounded, as above
    if (!head || !tail) continue;
    out.set(a.div, { ...(out.get(a.div) ?? {}), tail, next: b.div });
    out.set(b.div, { ...(out.get(b.div) ?? {}), head, prev: a.div });
  }
  return out;
}

// Bounds on the width correction a processed span may take out of its spaces,
// as a fraction of the span's line height. Both are consumed in the width pass
// at the end of #processPage, where the asymmetry is explained: opening spaces
// is what justification itself does, closing them is what destroys word
// separation.
const MAX_SPACE_STRETCH = 0.45;
const MAX_SPACE_TRIM = 0.02;

// Canvas line-art detection (#detectCanvasRules) and the rule-bounded table
// zones built from it, in PAGE units: CSS px at 100% zoom (0.75 pt each). They
// used to be CSS px at whatever the zoom was, and thresholded each device pixel
// on its own, so the same page yielded different rules at different zooms —
// R47, 12 spans on the ACL paper flipping emphasis between 100% and 180%. Each
// value below is what the constant was at a zoom the gate had validated —
// named beside it — and for the rule-finding lengths the most inclusive of
// those, so no zoom loses an obstacle it used to have. The scan's own
// constants and the scan itself are in rules.mjs (it also runs in a worker).
const RULE_MIN_WIDTH = 22; // hRule width for table zones — ~40 CSS px at 180%
const RULE_SAME_GAP = 2; // padded rule rects this close are one visual rule — 2 CSS px at 100%
// Rules are found on ONE render of each page at this resolution — bitmap px per
// page px — whatever the viewer's zoom (#baselineRules). 2 is the 100% zoom
// on a 2x display: the resolution the constants above were tuned against.
const RULE_PPU = 2;
// A baseline render that has not settled by then is cancelled: they run one
// at a time, so one that never settled would hold every later page's rules.
const RULE_RENDER_MS = 8000;
// A page of more drawing operators than this is not parsed a second time for
// its vector art: a plot of a million took 14 s, and every pass waited (R73).
const ART_MAX_OPS = 400000;
// Table-zone line buckets. Five CSS px at the page-fit (~1.24) that tables.mjs
// validated; a paragraph continuation may sit ≤ ZONE_CONT_LINES buckets below.
const ZONE_LINE_Q = 4;
const ZONE_CONT_LINES = 5;

// Text set well below body size is FIGURE material — a diagram's labels, a
// plot's axes, the code or the annotated panel inside a figure — that reached
// the text layer because the figure is vector art with real text in it. It
// stays on the canvas, as the figure draws it. Measured over both corpora
// (test/diag-sizes.mjs): the smallest PROSE convention sits at 0.75-0.8 of
// body (footnotes, table notes, copyright blocks), and everything processed
// below 0.7 was figure material — diagram and plot labels down to 0.3 of body,
// pseudocode tokens, and the explanatory text of boxed figure panels. A size
// cut alone, not a guess at what reads as prose: grouping small spans into
// runs and counting their words was tried, and neighbouring diagram labels
// merged into "sentences".
const SMALL_TEXT = 0.7;

// Operator names TeX sets upright in the text face inside mathematics
// (\max, \operatorname{diag}, "s.t."): a span that is exactly one of these,
// touching a math glyph, is notation (the candidate filter's math-op).
const MATH_OP_SPAN = /^(?:exp|log|ln|lg|cos|sin|tan|cot|sec|csc|sinh|cosh|tanh|arg|max|min|sup|inf|lim|det|dim|deg|gcd|lcm|mod|ker|hom|tr|diag|rank|span|sgn|sign|argmax|argmin|dist|supp|Pr|Var|Cov|s\.t\.)$/;

// A pass's obstacles as plain numbers, four per rect (left, right, top,
// bottom), for the two scans that test every obstacle against every span:
// the read pass's duplicate check and the mask pass's clamp. Most of the
// obstacles are DOMRects, and every read of a DOMRect's side boxed a
// fresh number, as did every double read in the pass's own (too large to
// optimize) function: those two scans allocated 4-11 MB a batch, and the
// collections that followed — a full one of 11-14 ms in a session's first
// font switch — landed in the batches. The values are the rects' own, so
// every test below answers exactly as it did on the rects.
// Appends rects[from..] to the store (grown as needed); returns the store.
function obstacleBoxes(rects, from, store) {
  const n = rects.length;
  if (store.length < n * 4) {
    const grown = new Float64Array(Math.max(n * 4, store.length * 2, 256));
    grown.set(store.subarray(0, from * 4));
    store = grown;
  }
  for (let k = from; k < n; k++) {
    const o = rects[k];
    store[k * 4] = o.left;
    store[k * 4 + 1] = o.right;
    store[k * 4 + 2] = o.top;
    store[k * 4 + 3] = o.bottom;
  }
  return store;
}

// Whether a rect overlaps any of the first n boxes by more than 35% of its
// area (the read pass's overlapsObstacle).
function overlapsBox(box, n, left, right, top, bottom, area) {
  for (let k = 0; k < n * 4; k += 4) {
    const w = Math.min(right, box[k + 1]) - Math.max(left, box[k]);
    const h = Math.min(bottom, box[k + 3]) - Math.max(top, box[k + 2]);
    if (w > 0 && h > 0 && w * h > area * 0.35) return true;
  }
  return false;
}

// The first box at or after index k (of n) that reaches into L..R × T..B —
// the mask clamp's quick test, negated — or n when none does.
function nextBoxInto(box, n, k, L, R, T, B) {
  for (; k < n; k++) {
    const i = k * 4;
    if (box[i + 1] <= L || box[i] >= R || box[i + 3] <= T || box[i + 2] >= B) continue;
    return k;
  }
  return n;
}

// A line of prose that ends in an accent of its own: TeX sets the accent of a
// math letter ("from x̃") before the letter, in the text font, and the text item
// took it along.
const EDGE_ACCENT = /[\s([{][\u00a8\u00b4\u0060\u00af\u02c6\u02c7\u02d8-\u02dd\u0300-\u036f]+\s*$/;

/** Take the accent at the end of a processed span out of its layout: it stays in
 *  the text (selection, search, copy) and takes no room and no ink. */
function tuckAccent(span) {
  if (span.querySelector("fx-acc")) return;
  const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
  let last = null;
  for (let n = walker.nextNode(); n; n = walker.nextNode()) if (n.data) last = n;
  // (By the accents themselves: Unicode counts the circumflex and the caron,
  // U+02C6 and U+02C7, as LETTERS, and "from P̂" kept a second hat.)
  const m = last?.data.match(/[\u00a8\u00b4\u0060\u00af\u02c6\u02c7\u02d8-\u02dd\u0300-\u036f]+\s*$/);
  if (!m) return;
  const tail = m.index > 0 ? last.splitText(m.index) : last;
  const acc = document.createElement("fx-acc");
  acc.style.fontSize = "0";
  tail.before(acc);
  acc.append(tail);
}

// The mask cuts (descenderZones) the same way, five numbers per zone: its
// sides and whether it carries a kept glyph's own box. The mask pass made
// a cut's variants for this span (spread copies of the zone) before
// testing whether any of them reached the mask at all, for every zone and
// every span; this tests first, on bounds that hold every variant: none
// is wider than the zone, except a kept glyph's sideways overhang, which
// reaches no further than one px into this span's own glyph box (gL..gR).
function zoneBoxes(zones, from, store) {
  const n = zones.length;
  if (store.length < n * 5) {
    const grown = new Float64Array(Math.max(n * 5, store.length * 2, 320));
    grown.set(store.subarray(0, from * 5));
    store = grown;
  }
  for (let k = from; k < n; k++) {
    const z = zones[k];
    store[k * 5] = z.left;
    store[k * 5 + 1] = z.right;
    store[k * 5 + 2] = z.top;
    store[k * 5 + 3] = z.bottom;
    store[k * 5 + 4] = z.own ? 1 : 0;
  }
  return store;
}

// The first zone at or after index k (of n) any variant of which can reach
// into L..R × T..B, or n.
function nextZoneInto(box, n, k, L, R, T, B, gL, gR) {
  for (; k < n; k++) {
    const i = k * 5;
    const own = box[i + 4] === 1;
    const left = own ? Math.min(box[i], gR - 1) : box[i];
    const right = own ? Math.max(box[i + 1], gL + 1) : box[i + 1];
    if (right <= L || left >= R || box[i + 3] <= T || box[i + 2] >= B) continue;
    return k;
  }
  return n;
}


// Key a font by its bare leading family name: the same face reaches spans as
// both '"g_d0_f12", sans-serif' (our swap string) and 'g_d0_f12, sans-serif'
// (PDF.js's own), and both must hit the same entry. Module scope because
// refreshFonts() needs it too — it used to exist only as a local inside
// #processPage, so every refreshFonts() call with a non-empty family list threw
// ReferenceError and the affected pages were never re-processed. That silently
// disabled the font-reload recovery this function exists for: pages measured
// against a fallback face stayed mis-spaced.
const famKey = (f) => f.split(",")[0].replace(/["']/g, "").trim();
const seatKey = (family, px, css) => `${css || ""}|${(+px).toFixed(2)}|${family}`;

/** Resolves in a later task. Not a timer: a hidden tab's are held back. */
function nextTask() {
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(0);
  });
}

// Pages whose text content and annotations are kept between passes: more than
// PDF.js keeps rendered, and far short of a whole book.
const PAGE_DATA_MAX = 32;

/**
 * The rects a pass judged from a capped canvas, per page, as fractions of the
 * page box [x0, y0, x1, y1], so that a detail canvas retries the page only when
 * it covers one of them. A rect already judged from detail pixels is not queued
 * again (at 1x the detail canvas reads as coarse too, and the page was
 * re-processed on every detail render), and its verdict is kept: a later retry
 * that reads the rect from the base canvas must not undo it.
 */
export class InkRetryQueue {
  #pages = new Map(); // pageNumber -> { pending: Map<key, box>, done: Map<key, verdict> }
  #key(box, kind) {
    return `${kind} ${box.map((v) => v.toFixed(3)).join(" ")}`;
  }

  /** A pass from a new cause starts over; a retry pass keeps the record. */
  reset(page) {
    this.#pages.delete(page);
  }

  clear() {
    this.#pages.clear();
  }

  /** `sharp`: read from the detail canvas, otherwise from a capped base. */
  note(page, box, sharp, kind = "ink", verdict = true) {
    let entry = this.#pages.get(page);
    if (!entry) this.#pages.set(page, (entry = { pending: new Map(), done: new Map() }));
    const key = this.#key(box, kind);
    if (sharp) {
      entry.done.set(key, verdict);
      entry.pending.delete(key);
    } else if (!entry.done.has(key)) entry.pending.set(key, box);
  }

  /** The verdict detail pixels gave this rect, or undefined. */
  judged(page, box, kind = "ink") {
    return this.#pages.get(page)?.done.get(this.#key(box, kind));
  }

  /**
   * Whether `area` covers a queued rect; those it covers leave the queue. Only
   * note() marks one judged: a pass cancelled, or finding the detail canvas
   * gone, queues it again.
   */
  take(page, area) {
    const entry = this.#pages.get(page);
    if (!entry) return false;
    let found = false;
    for (const [key, box] of entry.pending) {
      if (box[0] < area[0] || box[1] < area[1] || box[2] > area[2] || box[3] > area[3]) continue;
      entry.pending.delete(key);
      found = true;
    }
    return found;
  }
}

export class TypographyEngine {
  #app;
  #settings;
  #enabled = false;
  #pristine = new WeakMap(); // span -> { html, scaleX, fontFamily }
  #inkRuns = new WeakMap(); // span -> its colour runs, re-applied after a rewrite (wrapInk)
  #wordStart = new WeakMap(); // span -> running word index it was emphasized from
  #edgeAccent = new WeakSet(); // spans whose last glyph is the next formula's accent (tuckAccent)
  #joinCtx = new WeakMap(); // span -> {head, tail} of a word split across spans
  #pending = new Map(); // pageNumber -> cancel flag holder
  #refsBoxes = null; // Map<pageNumber, Array<{x0,x1,y0,y1}>> — bibliography region
  #furnitureBoxes = null; // Map<pageNumber, Array<{x0,x1,y0,y1}>> — running heads/feet
  #contentStart = null; // { page, y, h } — the Abstract heading; front matter above it
  #bodyHeight = null; // document-wide body-text height (from the refs extractor)
  // What the FILE says about its own structure: hyperref's named destinations
  // for headings, float captions and numbered equations, in text-item user
  // space (see typography/pdfhints.mjs). null, or `available: false`, whenever
  // the document states nothing — the geometry rules below are unchanged and
  // remain the only path for those documents.
  #hints = null;
  #ascentCache = new Map(); // fontFamily -> browser ascent ratio (baseline align)
  #hangCache = new Map(); // face|sign -> its ink where it hangs from the baseline, or null
  #seatCache = new Map(); // face and size -> rendered baseline ratio (#seatFaces)
  #seatProvisional = new Set(); // ...of those, measured before the face had loaded
  #spaceInkCache = new Map(); // famKey -> the embedded face PAINTS U+0020
  #measureCtx = null; // offscreen 2d context for ascent measurement
  #snapCtx = null; // offscreen willReadFrequently context for canvas pixel reads
  #ruleBaseline = new WeakMap(); // pdfPage -> its rules in page px (#baselineRules)
  #ruleQueue = Promise.resolve(); // baseline renders, one at a time
  #ruleGen = 0; // bumped per document: a queued render of a closed one is skipped
  #scanWorker = undefined; // rules-worker.mjs: undefined until first needed, null if unavailable
  #scanJobs = new Map(); // job id -> { resolve, reject }
  #scanSeq = 0;
  #pageFonts = new Map(); // pageNumber -> Set<famKey> its processed spans were laid out in before the face had loaded
  #spaceInkProvisional = new Set(); // famKeys whose #spaceInkCache answer was probed before the face had loaded
  #inkRetry = new InkRetryQueue(); // ink decisions that used a capped-resolution canvas
  #pageData = new Map(); // pdfPage -> { text, annots } promises, least recently used first
  #batching = false; // document-wide setters record only; endBatch re-processes once
  #passSeq = 0; // bumped by every page pass as it starts
  #pageSeq = new Map(); // pageNumber -> #passSeq of its latest pass
  #allGen = 0; // bumped by every restore/re-process of all pages: an older queue (#processPages) stops
  #faceLoads = new Map(); // fontMode -> promise: its bundled faces loaded, or waited for FACE_LOAD_MS
  #spanMs = 0; // how long the latest batch of a pass took, per span (#batchBudget)
  #faceWarm = new Map(); // font stack -> promise: the face used once, in an idle task of its own (#warmFace)
  #inkMemo = new WeakMap(); // span -> { canvas, key, ink }: its colour as last read off that canvas (inkColor)
  #runsDue = new Map(); // pageNumber -> the pass's paintRuns, while a batch's colour runs wait for the next idle period

  constructor(app, settings) {
    this.#app = app;
    this.#settings = settings;
    if (settings?.lineModel === true) ensureLineModel();
    this.#primeFaces();
  }

  /**
   * Load one bundled face now, while the viewer has little or no text: the
   * current reading font's regular face when it is a bundled one (the first
   * pass asks for it anyway, #bundledFacesReady, whose wait starts with that
   * pass as before), otherwise the smallest bundled file (Lexend 400, 14 KB),
   * which nothing renders in.
   *
   * The first of our @font-face faces to load in a document makes the
   * browser lay out every text object again, the whole text layer of every
   * rendered page, and repaint it: measured on a switch to a bundled face,
   * headless, seven rendered pages of a two-column paper, one rendering task
   * of 107 ms (layout 40-48 ms over 32,000 objects, paint 50-70 ms) right
   * after the face arrived. A face loaded after another one does not (the
   * second switch, to another face, has no such task, whichever face comes
   * first), so with one loaded here a switch costs its own face's load only.
   */
  #primeFaces() {
    if (typeof document === "undefined" || !document.fonts?.load) return;
    const stack = FONT_STACKS[this.#settings?.fontMode] ?? FONT_STACKS.lexend;
    document.fonts.load(`16px ${stack}`).catch(() => {});
  }

  /**
   * Open a batch: the four document-wide setters below record their values but
   * skip re-processing until endBatch().
   *
   * They all arrive together, once, when the reference extractor finishes —
   * and each one used to restore and re-process the rendered pages on its own,
   * so a document load paid up to FOUR full passes over every rendered page
   * (plus a re-annotation after each) to reach a single final state. The
   * values, the globals they publish, and the conditions under which they are
   * applied are untouched; only the redundant intermediate passes are gone.
   */
  beginBatch() {
    this.#batching = true;
  }

  /** Close the batch and re-process once, from a clean state. This is the
   *  superset of what the individual setters would each have re-processed:
   *  setBodyHeight already restores + processes EVERY rendered page, and the
   *  other three process a subset of those pages. */
  endBatch() {
    if (!this.#batching) return Promise.resolve();
    this.#batching = false;
    if (!this.#enabled) return Promise.resolve();
    return this.#reprocessAll();
  }

  /** Reset document-specific state and font metric caches when a new document loads. */
  onDocumentLoaded() {
    this.#refsBoxes = null;
    faceProbeMemo.clear(); // a new document's faces are measured afresh (smallCapsByMeasure)
    // Reset here as well as in setRefsRegion: that setter only runs when a
    // document HAS a bibliography, so without this a document that has none,
    // opened in a tab that previously held one, would leave the harnesses
    // reading the previous document's reference pages.
    globalThis.__fxRefPages = []; // test introspection
    this.#furnitureBoxes = null;
    this.#contentStart = null;
    this.#bodyHeight = null;
    this.#hints = null;
    this.#pageFonts.clear();
    this.#ruleGen++;
    this.#inkRetry.clear();
    this.#pageData.clear();
    this.#ascentCache.clear();
    this.#seatCache.clear();
    this.#seatProvisional.clear();
    this.#spaceInkCache.clear();
    this.#spaceInkProvisional.clear();
    this.#pageSeq.clear();
    this.#allGen++;
    for (const holder of this.#pending.values()) {
      holder.cancelled = true;
      holder.resolve();
    }
    this.#pending.clear();
    this.#runsDue.clear();
  }

  /** Document-wide body-text height (char-weighted height mode over every
   *  page, computed by the references extractor). Used by the size filter so a
   *  small-text-heavy page can't skew the body size and drop real prose.
   *  Re-processes rendered pages since the size cut may now differ. */
  setBodyHeight(h) {
    if (!h || h === this.#bodyHeight) return Promise.resolve();
    this.#bodyHeight = h;
    if (!this.#enabled || this.#batching) return Promise.resolve();
    return this.#reprocessAll();
  }

  /**
   * What the document states about its own structure — hyperref's named
   * destinations for headings, float captions and numbered equations, already
   * resolved to page + user-space position (typography/pdfhints.mjs).
   *
   * These are PRIORS for the block classifier, not a replacement for it: the
   * geometry rules still decide everything the file is silent about, and a
   * document with no name tree (a pre-hyperref paper) is classified exactly as
   * before. Nothing is ever treated as body text because a hint is missing.
   */
  setStructureHints(hints) {
    const before = this.#hints;
    this.#hints = hints?.available ? hints : null;
    globalThis.__fxHints = this.#hints // test introspection
      ? { ...this.#hints.counts, pages: this.#hints.headings.size + this.#hints.captions.size }
      : null;
    if (!this.#enabled || !this.#hints || this.#batching) return Promise.resolve();
    // The classifier reads hints only per page (anchorNear), so a page with no
    // anchor cannot change. A document-wide hint consumer must widen this.
    const anchored = (h, page) => !!h && (h.headings.has(page) || h.captions.has(page));
    const pages = [];
    this.#eachRenderedPage((pv) => {
      if (anchored(this.#hints, pv.id) || anchored(before, pv.id)) pages.push(pv);
    });
    return this.#processPages(pages);
  }

  /** The article body starts here (Abstract heading). Cover pages and the
   *  title/authors/emails block before it stay untouched. */
  setContentStart(pos) {
    this.#contentStart = pos;
    globalThis.__fxContentStart = pos; // test introspection
    if (!this.#enabled || !pos || this.#batching) return Promise.resolve();
    const promises = [];
    this.#eachRenderedPage((pv) => {
      if (pv.id <= pos.page) promises.push(this.#processPage(pv));
    });
    return Promise.all(promises);
  }

  /** The bibliography occupies exactly these line boxes (PDF coordinates,
   *  column-aware) — leave them as the author set them. Text after the
   *  region (appendices) is still processed. Re-processes affected pages. */
  setRefsRegion(boxesByPage) {
    this.#refsBoxes = boxesByPage;
    globalThis.__fxRefPages = boxesByPage ? [...boxesByPage.keys()] : []; // test introspection
    if (!this.#enabled || !boxesByPage?.size || this.#batching) return Promise.resolve();
    const promises = [];
    this.#eachRenderedPage((pv) => {
      if (boxesByPage.has(pv.id)) promises.push(this.#processPage(pv));
    });
    return Promise.all(promises);
  }

  /** Running heads and feet occupy exactly these line boxes (PDF coordinates) —
   *  page furniture, never emphasized. The margin cut in the candidate filter
   *  covers the common ONE-LINE head; a multi-line head (a title block repeated
   *  at the top of every odd page) hangs below that band at body size or under,
   *  and only a document-wide repetition pass can recognize it. Re-processes the
   *  affected pages, as the refs region does. */
  setFurniture(boxesByPage) {
    this.#furnitureBoxes = boxesByPage;
    globalThis.__fxFurniturePages = boxesByPage ? [...boxesByPage.keys()] : []; // test introspection
    if (!this.#enabled || !boxesByPage?.size || this.#batching) return Promise.resolve();
    const promises = [];
    this.#eachRenderedPage((pv) => {
      if (boxesByPage.has(pv.id)) promises.push(this.#processPage(pv));
    });
    return Promise.all(promises);
  }

  get enabled() {
    return this.#enabled;
  }

  /** Resolves when re-processing (if any) has finished. */
  updateSettings(settings) {
    // Only `enabled` changed, which setEnabled owns: nothing the pages were
    // processed with is different. Re-processing here restored and
    // re-emphasized every rendered page on every toggle (twice from the
    // toolbar button, which applies the change and then hears it back), and
    // under load the off and on changes' re-processes cancelled each other
    // until the document had no emphasis at all.
    const unchanged = this.#settings && sameExceptEnabled(this.#settings, settings);
    this.#settings = settings;
    // The line model is fetched before the re-process, so the pages the
    // switch re-processes see it (a harness turns the option on after load).
    const modelReady = settings?.lineModel === true ? ensureLineModel() : Promise.resolve();
    if (!this.#enabled || unchanged) return Promise.resolve();
    // A newly chosen bundled face is loaded first, the pages keeping what
    // they show meanwhile: re-processed before it arrives, they were laid
    // out in the fallback, and processed all over again when it came.
    return Promise.all([modelReady, this.#bundledFacesReady()]).then(() => {
      // Reading mode switched off, or newer settings, while it loaded.
      if (!this.#enabled || this.#settings !== settings) return;
      return this.#reprocessAll();
    });
  }

  /**
   * Resolves when the current reading font's bundled faces, regular and
   * bold, have loaded — at once in original-font mode — or after
   * FACE_LOAD_MS, whichever comes first. Asked for once per mode.
   *
   * Nothing asked for the face before: the browser fetched it when the first
   * pass laid a span out in it, so that pass measured the fallback face, and
   * the face's arrival (refreshFonts) re-processed every page it had touched.
   * That fetch is not prompt while the pages are being processed. Measured
   * on the real display, a face first used by a font switch finished loading
   * 0.3 to 22 seconds after the browser marked it loading (in one trace its
   * request went out 12 s late and then took 8 ms) — the second pass came
   * as a freeze of its own, long after the switch — while
   * document.fonts.load() of a face took 5 ms. The fallback's metrics also
   * stayed behind in the baseline probe's cache, which nothing then
   * re-measured, so every processed span's baseline was seated with the
   * fallback's ratio; with the face loaded first it is the face's own.
   */
  #bundledFacesReady() {
    const mode = this.#settings?.fontMode ?? "original";
    const stack = FONT_STACKS[mode];
    if (!stack || typeof document === "undefined" || !document.fonts?.load) return Promise.resolve();
    let ready = this.#faceLoads.get(mode);
    if (!ready) {
      const loads = Promise.all([
        document.fonts.load(`16px ${stack}`),
        document.fonts.load(`bold 16px ${stack}`),
      ]).catch(() => {});
      ready = Promise.race([loads, new Promise((r) => setTimeout(r, FACE_LOAD_MS))]);
      this.#faceLoads.set(mode, ready);
    }
    return ready;
  }

  /**
   * Resolves once the current reading font's bundled face has been used for
   * the first time, in an idle task of its own — at once in original-font
   * mode. Once per face; tried again by the next pass if the face had not
   * loaded.
   *
   * The first batch of a pass in a newly chosen face paid for that face's
   * first use: the baseline probe (#seatFaces) laid out text in it and
   * the space-ink probe (#spacePaintsInk) drew it on a canvas, 5-9 ms
   * together, inside a batch that already runs 40-60 ms. The space's answer is
   * cached per family and computed here exactly as the batch would compute it
   * (the baseline's is per size, a small layout once the face is in use), with
   * the face loaded (probed before it loads they would be the fallback's, so
   * nothing is probed then); the bold face, which the emphasis prefixes are set
   * in, is laid out once as well.
   */
  #warmFace() {
    const stack = FONT_STACKS[this.#settings?.fontMode ?? "original"];
    if (!stack || typeof document === "undefined" || typeof requestIdleCallback !== "function") {
      return Promise.resolve();
    }
    let warm = this.#faceWarm.get(stack);
    if (!warm) {
      warm = new Promise((resolve) => {
        requestIdleCallback(() => {
          try {
            if (!this.#faceLoaded(stack)) {
              this.#faceWarm.delete(stack);
              return;
            }
            this.#seatFaces([{ family: stack, px: 16 }]);
            this.#spacePaintsInk(stack);
            const probe = document.createElement("div");
            probe.style.cssText =
              "position:absolute;left:-99999px;top:0;visibility:hidden;white-space:nowrap;font-weight:700;font-size:16px;font-family:" +
              stack;
            probe.textContent = "Hxbdfhklgjpqy";
            document.body.append(probe);
            probe.getBoundingClientRect();
            probe.remove();
          } catch {
            /* the pass probes for itself */
          } finally {
            resolve();
          }
        }, { timeout: 200 });
      });
      this.#faceWarm.set(stack, warm);
    }
    return warm;
  }

  /** Re-process every rendered page from a clean (restored) state. Used when
   *  the page geometry our corrections depend on may have gone stale without a
   *  textlayerrendered — e.g. the embedded fonts were evicted when the window
   *  was backgrounded and re-loaded with different (fallback) metrics on
   *  return, leaving spans we measured during the fallback window mis-spaced. */
  refresh() {
    if (!this.#enabled) return Promise.resolve();
    return this.#reprocessAll();
  }

  /** Re-process only the rendered pages whose processed spans USE any of the
   *  given (newly loaded) font families. Re-decoded faces change metrics only
   *  for the pages set in them — a blanket refresh() on every `loadingdone`
   *  is O(pages²) as each newly scrolled-to page loads its own subsets, and
   *  it left long documents flashing native text for seconds. Falls back to a
   *  full refresh when the affected faces are unknown.
   *  Resolves to the page views it picked, or null after a full refresh. */
  refreshFonts(families) {
    if (!this.#enabled) return Promise.resolve([]);
    if (!families?.length) return this.refresh().then(() => null);
    const keys = new Set(families.map((f) => famKey(f)));
    // A face that has only just loaded was probed against the FALLBACK, whose
    // space is blank — so the cached answer for it is a false negative. Drop it
    // and let the re-process below measure the real face.
    for (const k of keys) {
      this.#spaceInkCache.delete(k);
      this.#spaceInkProvisional.delete(k);
    }
    // Only the pages laid out in one of these faces BEFORE it had loaded
    // (#pageFonts records nothing else): a page measured in the loaded face
    // would be re-processed into exactly what it already shows. On a switch
    // to a bundled face, the pages processed after the face arrived were all
    // re-processed a second time here.
    const pages = [];
    this.#eachRenderedPage((pv) => {
      const used = this.#pageFonts.get(pv.id);
      if (!used) return; // never processed — textlayerrendered will handle it
      for (const k of used) {
        if (keys.has(k)) {
          pages.push(pv); // #processPage restores first
          return;
        }
      }
    });
    return this.#processPages(pages).then(() => pages);
  }

  /** Hook for `pagerendered` events with isDetailView set: a full-resolution
   *  DETAIL canvas just finished for this page. PDF.js caps large base
   *  canvases (outputScale can drop below 1), and at capped resolution the
   *  hidden-text / duplicate-overlap ink metrics are unreliable — such
   *  decisions queue their rects (InkRetryQueue), and the page is re-processed
   *  here once sharp pixels cover one. Resolves true when a re-process ran. */
  onDetailRendered(pageView) {
    const area = this.#enabled && pageView ? this.#detailArea(pageView) : null;
    if (!area || !this.#inkRetry.take(pageView.id, area)) return Promise.resolve(false);
    return this.#processPage(pageView, true).then(() => true);
  }

  /** The detail canvas's box as fractions of the page box, a px of slack as the
   *  pass allows, or null when it is no sharper than the base canvas. */
  #detailArea(pageView) {
    const base = pageView.canvas, detail = pageView.detailView?.canvas;
    const page = pageView.textLayer?.div?.getBoundingClientRect();
    if (!base || !detail || !(page?.width > 0 && page.height > 0)) return null;
    const b = base.getBoundingClientRect(), d = detail.getBoundingClientRect();
    // The pass reads from the detail canvas only past this ratio.
    if (!(d.width > 0 && b.width > 0 && detail.width / d.width > (base.width / b.width) * 1.2)) return null;
    return [
      (d.left - 1 - page.left) / page.width, (d.top - 1 - page.top) / page.height,
      (d.right + 1 - page.left) / page.width, (d.bottom + 1 - page.top) / page.height,
    ];
  }

  /** Resolves when all (re)processing it triggered has finished. */
  setEnabled(on) {
    if (on === this.#enabled) return Promise.resolve();
    this.#enabled = on;
    // appConfig.viewerContainer is the inner #viewer div; our CSS hangs off
    // the scrolling #viewerContainer (appConfig.mainContainer).
    const container =
      this.#app.appConfig.mainContainer ??
      document.getElementById("viewerContainer");
    container.classList.toggle("fx-on", on);
    if (on) return this.#processAll();
    this.#restoreAll();
    return Promise.resolve();
  }

  /** Hook for the textlayerrendered event: (re)process one page lazily.
   *  Resolves when the page is fully processed (immediately if disabled). */
  onTextLayerRendered(pageView) {
    if (!this.#enabled) return Promise.resolve();
    return this.#processPage(pageView);
  }

  /**
   * Write now the colour runs a page's pass has left for its next idle
   * period (paintRuns), before anything else wraps the page's text: the
   * citations' wraps then go inside the runs' `<fx-ink>`, as they did when the
   * runs were written with their batch. Wrapped the other way round, a run
   * edge inside a citation split the citation's wrap and the digit after the
   * edge took the run's colour, not the citation's. No-op when none wait.
   */
  flushInkRuns(pageView) {
    this.#runsDue.get(pageView?.id)?.();
  }

  /**
   * Re-apply the emphasis markup on pages whose processed spans were rewritten
   * by PDF.js itself. Searching does exactly that: for every matched text div
   * TextHighlighter sets `div.textContent` — first to "" while rendering a
   * match, then back to the raw item string when the match is cleared — which
   * drops our <b class="fx-b"> wrappers, so matched lines lost their fixation
   * prefixes (and rendered at a --scale-x calibrated for the bolded text) until
   * something forced a re-process. Re-processing the page is not an option
   * here: it restores from the pristine markup and would delete the match
   * spans PDF.js just built. So re-wrap the prefixes IN PLACE instead, leaving
   * every element PDF.js inserted where it is.
   *
   * pageIndex -1 (the find controller's "all pages" signal) does every
   * rendered page. Returns the number of spans repaired.
   */
  reapplyEmphasis(pageIndex = -1) {
    if (!this.#enabled) return 0;
    let n = 0;
    const one = (pv) => {
      this.flushInkRuns(pv);
      const spans = pv.textLayer?.div?.querySelectorAll("span[data-fx-done]");
      for (const span of spans ?? []) {
        if (this.#reapplyEmphasisSpan(span)) n++;
        if (this.#edgeAccent.has(span)) tuckAccent(span);
        // PDF.js rebuilt the div, so a mixed span's colour wraps went with it
        // — re-applied whether or not there was emphasis to repair, and only
        // onto the same text.
        const ink = this.#inkRuns.get(span);
        if (ink && ink.len === span.textContent.length) wrapInk(span, ink.runs);
      }
    };
    if (pageIndex >= 0) {
      const pv = this.#app.pdfViewer.getPageView(pageIndex);
      if (pv?.textLayer?.div?.childElementCount) one(pv);
    } else {
      this.#eachRenderedPage(one);
    }
    return n;
  }

  /** Re-wrap one processed span's emphasis prefixes around whatever is
   *  currently inside it. No-op when the markup is still intact (a <b.fx-b> is
   *  present) or when the span was never emphasized. Returns true if repaired. */
  #reapplyEmphasisSpan(span) {
    const wordStart = this.#wordStart.get(span);
    if (wordStart === undefined || span.querySelector("b.fx-b")) return false;
    // Re-derive from the CURRENT text: PDF.js rebuilds the div from its own
    // (normalized) item string, which can differ from the string we measured,
    // and re-deriving stays correct either way. Same call as the first pass, so
    // identical text yields identical parts — including the saccade phase.
    const result = emphasizeParts(span.textContent, this.#settings, wordStart, this.#joinCtx.get(span));
    if (!result) return false;
    // One bold flag per character, then split the span's text nodes on the
    // flag boundaries. Walking TEXT NODES (not innerHTML) is what preserves
    // the match <span class="highlight"> elements: they keep their identity and
    // only the text inside them gets wrapped, so a matched word stays bolded
    // and the find controller's own bookkeeping still points at live nodes.
    const flags = [];
    for (const part of result.parts) {
      for (let i = 0; i < part.text.length; i++) flags.push(part.bold);
    }
    const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
    const nodes = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
    let total = 0;
    for (const node of nodes) total += node.data.length;
    if (total !== flags.length) return false; // text moved under us — leave it
    let at = 0;
    for (const node of nodes) {
      const text = node.data;
      const runs = [];
      for (let i = 0; i < text.length; ) {
        const bold = flags[at + i];
        let j = i + 1;
        while (j < text.length && flags[at + j] === bold) j++;
        runs.push({ text: text.slice(i, j), bold });
        i = j;
      }
      at += text.length;
      if (!runs.some((r) => r.bold)) continue;
      // Same space-glyph guard as the first pass: this path re-wraps a span
      // PDF.js rebuilt, so without it a repaired span would go back to painting
      // .notdef boxes for its spaces.
      const frag = this.#emphasisFragment(
        runs,
        this.#spacePaintsInk(span.style.fontFamily),
      );
      node.replaceWith(frag);
    }
    return true;
  }

  #eachRenderedPage(fn) {
    const viewer = this.#app.pdfViewer;
    for (let i = 0; i < viewer.pagesCount; i++) {
      const pageView = viewer.getPageView(i);
      if (pageView?.textLayer?.div?.childElementCount) fn(pageView);
    }
  }

  #processAll() {
    const pages = [];
    this.#eachRenderedPage((pv) => pages.push(pv));
    return this.#processPages(pages);
  }

  /** Cancel every pass in flight and any older queue (#processPages). */
  #cancelAll() {
    this.#allGen++;
    for (const holder of this.#pending.values()) {
      holder.cancelled = true;
      holder.resolve();
    }
    this.#pending.clear();
    this.#runsDue.clear();
  }

  #restoreAll() {
    this.#cancelAll();
    this.#eachRenderedPage((pv) => this.#restorePage(pv));
  }

  /**
   * Re-process every rendered page from a clean state, as #restoreAll then
   * #processAll did — but each page is restored where its own pass starts
   * (#processPage restores first), not all of them up front: a page waiting
   * its turn keeps what it showed until then, instead of flashing back to the
   * plain text layer.
   */
  #reprocessAll() {
    this.#cancelAll();
    return this.#processAll();
  }

  /**
   * Process these pages: the ones in view at once, the rest one at a time,
   * nearest first, each starting when the one before it has finished.
   *
   * PDF.js keeps ten or more pages rendered, not only the ones in view, and
   * every document-wide change (a font switch, the reference extractor's
   * batch) re-processed all of them at once. Each pass works in idle
   * callbacks with a 200 ms timeout, so ten passes in flight timed out
   * together and ran back to back: on a font switch, measured on the real
   * display over ten rendered pages of a two-column paper, two to three
   * seconds of 50–190 ms tasks with hardly a frame between them — the
   * browser froze. One pass in flight leaves the frames between its
   * callbacks free. The passes and what they write are unchanged; only
   * their order and overlap are.
   *
   * A page whose text layer went away before its turn is skipped (its next
   * render processes it), and so is one that a pass started on meanwhile —
   * a re-render, a font refresh. A newer #reprocessAll, or reading mode
   * switched off, ends the queue (#allGen).
   */
  async #processPages(pages) {
    if (!pages.length) return;
    const gen = this.#allGen;
    const since = this.#passSeq;
    // Still to do: not evicted, and no pass started on it since the call.
    const due = (pv) =>
      !!pv.textLayer?.div?.childElementCount && (this.#pageSeq.get(pv.id) ?? 0) <= since;
    // Where the pages are is read after the next frame. The change that
    // asked for this pass may just have restyled the whole document (the
    // emphasis style used to follow a font switch on every page at once), and
    // measuring the pages at once forced that restyle and layout — 90 ms
    // and 80 ms over ten pages — inside the settings handler; after the
    // frame the browser has done it in its own rendering step, and the
    // boxes read clean.
    await this.#afterNextFrame();
    if (gen !== this.#allGen || !this.#enabled) return;
    const { near, far } = this.#byDistanceFromView(pages.filter(due));
    await Promise.all(near.map((pv) => this.#processPage(pv)));
    for (const pv of far) {
      // Each page starts in an idle period of its own. The pass before it
      // resolves in its last batch's callback, and the next page's start —
      // its restore — ran on in that callback's microtasks, adding to a task
      // already 40-50 ms long.
      await this.#nextIdle();
      if (gen !== this.#allGen || !this.#enabled) return;
      if (!due(pv)) continue;
      await this.#processPage(pv);
    }
  }

  /** Resolves in the next idle callback (at once where there is none). */
  #nextIdle() {
    if (typeof requestIdleCallback !== "function") return Promise.resolve();
    return new Promise((resolve) => requestIdleCallback(() => resolve(), { timeout: 200 }));
  }

  /**
   * The idle time a pass needs left before it starts another batch: twice
   * what the latest batch took, and never under 4 ms.
   *
   * A batch (CHUNK spans) costs 20-40 ms, and the pass started one whenever
   * 4 ms of the idle period remained — so a callback given a full 50 ms
   * period ran a second batch past its end, and the first callback of a
   * page, the first stage and a batch after it, ran 55-70 ms. Measured,
   * those were the longest tasks of a font switch. Twice, not once: the
   * first batch in a newly chosen face costs more than the last one in the
   * old face, which is the estimate it gets. A batch is still never split
   * (its spans' masks clamp against the obstacles its own read pass
   * records), and a callback past its deadline still runs one, as before;
   * only where the pass hands over to the next idle period moves.
   *
   * The estimate is per span, for the batch about to start: the latest
   * batch is often a page's last, a few spans long, and its time taken
   * whole let the next page's first stage and first full batch share one
   * callback (a 13-span batch of 6 ms asked for 12 ms, where 60 spans take
   * 25-50).
   */
  #batchBudget(spans) {
    return Math.max(4, 2 * this.#spanMs * spans);
  }

  /** Resolves once the browser has rendered the next frame — or at once in
   *  a hidden document, and after 100 ms at the latest, as frames are not
   *  produced for a page nobody sees. */
  #afterNextFrame() {
    if (typeof document === "undefined" || document.hidden || typeof requestAnimationFrame !== "function") {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 100);
      requestAnimationFrame(() => setTimeout(() => { clearTimeout(timer); resolve(); }, 0));
    });
  }

  /** The pages intersecting the viewer's scroll box, and the others ordered
   *  by their distance from it. All of them "near" when there is no box to
   *  measure (a hidden viewer), which is how every page was processed. */
  #byDistanceFromView(pages) {
    const container =
      this.#app.appConfig?.mainContainer ?? document.getElementById("viewerContainer");
    const view = container?.getBoundingClientRect();
    if (!view || !(view.width > 0) || !(view.height > 0)) return { near: pages, far: [] };
    const near = [], far = [];
    for (const pv of pages) {
      const r = pv.div.getBoundingClientRect();
      const dx = Math.max(0, view.left - r.right, r.left - view.right);
      const dy = Math.max(0, view.top - r.bottom, r.top - view.bottom);
      if (dx === 0 && dy === 0) near.push(pv);
      else far.push({ pv, d: Math.hypot(dx, dy) });
    }
    far.sort((a, b) => a.d - b.d);
    return { near, far: far.map((f) => f.pv) };
  }

  /** Whether the document's own face is registered under this name (PDF.js adds
   *  one FontFace per embedded or substituted font). */
  #hasFace(name) {
    try {
      for (const f of document.fonts) if (famKey(f.family) === name) return true;
    } catch {
      /* no font set to ask */
    }
    return false;
  }

  /** Whether the faces a CSS font-family list names are loaded now, regular
   *  and bold — false when the browser cannot say (the conservative answer:
   *  the page is then re-processed when the face loads, as before). */
  #faceLoaded(family) {
    try {
      const fonts = document.fonts;
      return !!fonts?.check && fonts.check(`16px ${family}`) && fonts.check(`bold 16px ${family}`);
    } catch {
      return false;
    }
  }

  #restorePage(pageView) {
    pageView.div.querySelector(".fx-mask")?.remove();
    const layerDiv = pageView.textLayer?.div;
    if (!layerDiv) return;
    // The pristine --scale-x is dimensionless (canvas width / measured text
    // width — both scale with zoom), so restoring it is valid at any scale.
    for (const span of layerDiv.querySelectorAll("span[data-fx-done]")) {
      const orig = this.#pristine.get(span);
      if (orig) {
        evictEndOfContent(span, layerDiv);
        span.innerHTML = orig.html;
        span.style.setProperty("--scale-x", orig.scaleX || "");
        span.style.fontFamily = orig.fontFamily;
        span.style.fontSize = orig.fontSize || "";
        span.style.fontStyle = orig.fontStyle || "";
        span.style.fontWeight = orig.fontWeight || "";
        span.style.wordSpacing = orig.wordSpacing || "";
        span.style.marginTop = orig.marginTop || "";
      }
      span.style.removeProperty("--fx-ink");
      this.#inkRuns.delete(span);
      delete span.dataset.fxDone;
    }
    for (const d of layerDiv.querySelectorAll("[data-fx-keep]")) {
      delete d.dataset.fxKeep;
    }
    for (const d of layerDiv.querySelectorAll("[data-fx-table]")) {
      delete d.dataset.fxTable;
    }
    for (const d of layerDiv.querySelectorAll("[data-fx-refs]")) {
      delete d.dataset.fxRefs;
    }
  }

  /**
   * A page's getTextContent / getAnnotations, asked of the worker once: PDF.js
   * caches neither, and each call re-parsed the page on every pass. Keyed on
   * the page proxy (replaced with its document); a failure is asked again.
   * Nothing writes to the results, and annotations the reader adds live in
   * annotationStorage, not in these.
   *
   * A kept answer still arrives in a task of its own, as the worker's did: given
   * at once, the pass went from restoring the page to rebuilding it within the
   * animation frame that started it (tasks of 36-43 ms became 48-60 ms).
   */
  #cachedPageData(page, key, make) {
    let entry = this.#pageData.get(page);
    if (entry) this.#pageData.delete(page); // re-inserted as the most recent
    else entry = {};
    this.#pageData.set(page, entry);
    if (this.#pageData.size > PAGE_DATA_MAX) this.#pageData.delete(this.#pageData.keys().next().value);
    if (entry[key]) return nextTask().then(() => entry[key] ?? this.#cachedPageData(page, key, make));
    return (entry[key] = make().catch((err) => {
      entry[key] = undefined;
      throw err;
    }));
  }

  /**
   * Pair every text-layer div with its getTextContent item, giving us the
   * item's fontName (the FontFace PDF.js registered for the canvas) and
   * height. Falls back to bare divs when the mapping is unavailable.
   */
  async #pagePairs(pageView) {
    try {
      const divs = pageView.textLayer.highlighter?.textDivs;
      if (divs?.length) {
        const page = pageView.pdfPage;
        const read = () => this.#cachedPageData(page, "text", () =>
          page.getTextContent({
            includeMarkedContent: true,
            disableNormalization: true,
          }));
        const kept = !!this.#pageData.get(page)?.text;
        let content = await read();
        // PDF.js's idle cleanup drops its fonts, and one without a descriptor
        // comes back under a new name: a kept read naming the old one is stale.
        if (kept && content.items.some((it) => it.fontName && page.commonObjs && !page.commonObjs.has(it.fontName))) {
          this.#pageData.delete(page);
          content = await read();
        }
        const strItems = content.items.filter((it) => it.str !== undefined);
        if (strItems.length === divs.length) {
          return strItems.map((item, i) => ({
            div: divs[i],
            item,
            style: content.styles[item.fontName],
          }));
        }
      }
    } catch {
      /* fall through */
    }
    return [...pageView.textLayer.div.querySelectorAll("span")]
      .filter((s) => !s.querySelector("span"))
      .map((div) => ({ div, item: null, style: null }));
  }

  /** Group page items into visual baseline lines, top→bottom (descending PDF
   *  y). Each line carries its x-extent and joined text. */
  #lineGroups(items) {
    const sorted = [...items].sort(
      (a, b) =>
        b.item.transform[5] - a.item.transform[5] ||
        a.item.transform[4] - b.item.transform[4],
    );
    const lines = [];
    let cur = null;
    for (const p of sorted) {
      const y = p.item.transform[5];
      const h = p.item.height || 8;
      if (cur && Math.abs(y - cur.y) < Math.max(cur.h, h) * 0.6) {
        cur.items.push(p);
        cur.h = Math.max(cur.h, h);
      } else {
        cur = { y, h, items: [p] };
        lines.push(cur);
      }
    }
    for (const ln of lines) {
      ln.items.sort((a, b) => a.item.transform[4] - b.item.transform[4]);
      ln.xStart = ln.items[0].item.transform[4];
      const last = ln.items.at(-1).item;
      ln.xEnd = last.transform[4] + (last.width ?? 0);
      ln.text = ln.items.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
    }
    return lines;
  }

  /**
   * Block-based content recognition (recursive-XY-cut / Docstrum style).
   * Returns the set of text-layer divs to LEAVE on the canvas — every block
   * that is NOT running body text: section headings, figure/table captions,
   * table cells, figure labels, displayed equations, and pseudocode listings.
   *
   * Pipeline:
   *   1. group items into baseline lines (#lineGroups);
   *   2. assign each line to a column region — left / right / full-width — by
   *      the page-centre gutter. A line with text in the gutter band is
   *      full-width (a title, a figure/table spanning both columns); a line
   *      with the gutter empty is split into the two column streams (PDF.js
   *      collapses a left and a right line onto one baseline);
   *   3. cut each stream into blocks at vertical whitespace gaps wider than the
   *      stream's body leading, and at font-size jumps;
   *   4. classify each block; everything that is not body text is skipped.
   * Captions are skipped whole — treated as part of their figure/table.
   */
  #classifyBlocks(allPairs, vx0, pageW, pageH, isSpecial, isBold, isItalic, vy0 = 0, isMath = () => false, pageNumber = null) {
    const skip = new Set();
    // Divs whose SURROUNDINGS carry structural canvas art hugging the text (a
    // displayed formula's box frame): masks of neighbouring lines must clamp a
    // margin away from these, not just off their glyphs.
    const protect = new Set();
    const blockWhy = new Map(); // div -> the reason it was skipped for (see dbg below)
    let items = allPairs.filter((p) => p.item?.transform && p.item.str.trim());
    // Review-template LINE-NUMBER GUTTERS: submission drafts number every
    // line down the outer margins (a column of tiny pure-digit items on
    // dozens of distinct baselines, often BOTH sides). To every table
    // heuristic those numbers are a phantom first column that glues the
    // whole page into one giant ruled grid — every row gets an extra
    // "cell", and the body text's constant start-x becomes an
    // aligned-interior-starts band spanning the page — so nothing gets
    // processed. They are margin furniture: excluded from classification
    // geometry entirely (they are already non-candidates via the no-Latin
    // filter, so they stay on the canvas as obstacles like page numbers).
    let gutterNums = []; // (listing line numbers can be among them: see the end)
    {
      const gutterDivs = new Set();
      for (const sideTest of [
        (cx) => cx < pageW * 0.12,
        (cx) => cx > pageW * 0.88,
      ]) {
        const digits = items.filter((p) => {
          if (!/^\d{1,4}$/.test(p.item.str.trim())) return false;
          const cx = p.item.transform[4] + (p.item.width ?? 0) / 2 - vx0;
          return sideTest(cx);
        });
        if (digits.length < 10) continue;
        // one narrow x-band + many distinct baselines = a numbered gutter
        digits.sort(
          (a, b) =>
            a.item.transform[4] + (a.item.width ?? 0) / 2 - (b.item.transform[4] + (b.item.width ?? 0) / 2),
        );
        let run = [];
        let best = [];
        for (const p of digits) {
          const cx = p.item.transform[4] + (p.item.width ?? 0) / 2;
          const c0 = run.length ? run[0].item.transform[4] + (run[0].item.width ?? 0) / 2 : cx;
          if (run.length && cx - c0 > pageW * 0.025) {
            if (run.length > best.length) best = run;
            run = [];
          }
          run.push(p);
        }
        if (run.length > best.length) best = run;
        const baselines = new Set(best.map((p) => Math.round(p.item.transform[5])));
        if (best.length >= 10 && baselines.size >= 10) {
          for (const p of best) {
            gutterDivs.add(p.div);
            if (globalThis.__fxDebug) p.div.dataset.fxWhy = "margin-num";
          }
        }
      }
      if (gutterDivs.size) { gutterNums = items.filter((p) => gutterDivs.has(p.div)); items = items.filter((p) => !gutterDivs.has(p.div)); }
    }
    // A WATERMARK set on the slant lies across the columns, and read as text it
    // joined them: the page was one region, a displayed equation's row took in
    // the other column's line and lost its shape, and two of its words went
    // bold (R73). Nothing on the slant is a line, a cell or a column. (A label
    // set upright at a figure's side is square to the page and stays: the
    // figure rules read it. The filter keeps both, "rotated".) A STAMP up the
    // page's margin is no label: arXiv's starts level with some line of the
    // page, a line it then joined — beside a first page's funding note it cut
    // the note in two, and the lines at the cut were emphasised (R73, two
    // public papers).
    items = items.filter((p) => {
      const t = p.item.transform, ax = Math.abs(t[0]), ay = Math.abs(t[1]);
      if (ay > ax && (t[4] < vx0 + pageW * 0.07 || t[4] > vx0 + pageW * 0.93)) return false;
      return Math.min(ax, ay) <= Math.max(ax, ay) * 0.05;
    });
    // A CLIPPED PAGE'S TEXT. A figure that is a cropped page of another
    // document keeps that page's text in the text layer, clipped away on the
    // canvas: lines in a face of their own lying across the body's lines,
    // into the margins and off the page. Read as text they made the column
    // under them a figure's body and joined its footnotes to their own lines
    // (a private paper). Printed text does not lie on printed text: a face
    // whose wordy items mostly overlap another face's wordy items is that
    // layer, kept and left out of the geometry.
    {
      const wordy = items.filter((p) => !p.item.transform[1] && !p.item.transform[2] && (p.item.height || 0) >= 5 && /[A-Za-zÀ-ɏ]{3}/.test(p.item.str));
      const order = wordy.slice().sort((a, b) => a.item.transform[5] - b.item.transform[5]);
      const all = new Map(), hit = new Map();
      for (const p of order) all.set(p.item.fontName, (all.get(p.item.fontName) || 0) + 1);
      if (all.size > 1) {
        const over = new Set();
        for (let i = 0; i < order.length; i++) {
          const A = order[i].item, ay = A.transform[5], ah = A.height, ax0 = A.transform[4], ax1 = ax0 + (A.width ?? 0);
          for (let j = i + 1; j < order.length; j++) {
            const B = order[j].item, by = B.transform[5];
            if (by >= ay + ah) break;
            if (B.fontName === A.fontName) continue;
            const bx0 = B.transform[4], bx1 = bx0 + (B.width ?? 0);
            const w = Math.min(ax1, bx1) - Math.max(ax0, bx0), h = Math.min(ay + ah, by + B.height) - by;
            if (w < Math.min(ax1 - ax0, bx1 - bx0) * 0.5 || w < Math.min(ah, B.height) * 2 || h < Math.min(ah, B.height) * 0.5) continue;
            over.add(order[i]); over.add(order[j]);
          }
        }
        for (const p of over) hit.set(p.item.fontName, (hit.get(p.item.fontName) || 0) + 1);
        // The layer, not what it lies on: most of its own items overlap, and
        // it is the smaller face of the page.
        const most = Math.max(...all.values());
        const layer = new Set([...hit].filter(([f, n]) => n >= 4 && n >= all.get(f) * 0.5 && all.get(f) < most).map(([f]) => f));
        if (layer.size) {
          const out = new Set(items.filter((p) => layer.has(p.item.fontName)).map((p) => p.div));
          for (const d of out) { skip.add(d); blockWhy.set(d, "clipped-layer"); if (globalThis.__fxDebug) d.dataset.fxWhy = "clipped-layer"; }
          items = items.filter((p) => !out.has(p.div));
        }
      }
    }
    const lines = this.#lineGroups(items);
    const leadIn = new Map(); // div -> characters of a run-in lead that opens it (no emphasis there)
    if (!lines.length) return { skip, protect, why: blockWhy, leadIn };
    // Two pieces of furniture that read as prose wherever they stand, told by
    // their wording alone (a private paper each, on a later page of the
    // document: a second title page, the foot of the last column):
    // - an AUTHOR LINE set a name an item, each after the first opening on
    //   its comma (the affiliation marks between them are items of their own);
    // - a journal's HISTORY line, "Received <date>; revised …; accepted …".
    for (const ln of lines) {
      const mark = (p, why) => { skip.add(p.div); blockWhy.set(p.div, why); if (globalThis.__fxDebug) p.div.dataset.fxWhy = why; };
      const NAME = /^[A-ZÀ-Ý][\p{L}'’.-]*(?:\s+[A-ZÀ-Ý][\p{L}'’.-]*){1,3}$/u;
      const names = ln.items.filter((p) => /^,\s*(?:and\s+)?/.test(p.item.str.trim()) && NAME.test(p.item.str.trim().replace(/^,\s*(?:and\s+)?/, "")));
      if (names.length >= 3) {
        for (const p of names) mark(p, "author-line");
        const first = ln.items.filter((p) => p.item.str.trim()).sort((a, b) => a.item.transform[4] - b.item.transform[4])[0];
        if (first && NAME.test(first.item.str.trim())) mark(first, "author-line");
      }
      // ...and the block's e-mail lines: an item that is addresses and nothing else.
      for (const p of ln.items) {
        const t = p.item.str.trim();
        if (/@/.test(t) && /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/.test(t) && !/[A-Za-zÀ-ɏ]{2}/.test(t.replace(/[{(]?[\w.+,\s|-]*[})]?@[\w-]+(?:\.[\w-]+)+/g, "").replace(/\band\b/g, ""))) mark(p, "author-line");
      }
      for (const p of ln.items) {
        const t = p.item.str.trim();
        if (/^Received\s+(?:\d{1,2}\s+[A-Z][a-z]+|[A-Z][a-z]+\s+\d{1,2},?)\s+\d{4}\s*[;,.]/.test(t) && /\b(?:revised|accepted)\b/i.test(ln.items.map((q) => q.item.str).join(" "))) {
          // (its own run: the other column's line shares the baseline)
          let right = p.item.transform[4];
          for (const q of ln.items.filter((q) => q.item.transform[4] >= p.item.transform[4]).sort((a, b) => a.item.transform[4] - b.item.transform[4])) {
            if (q.item.transform[4] - right > (p.item.height || 8) * 2) break;
            mark(q, "history-line");
            right = Math.max(right, q.item.transform[4] + (q.item.width ?? 0));
          }
          break;
        }
      }
    }

    const centerX = vx0 + pageW * 0.5;
    const LOWER_WORD = /^[a-zà-ÿ]{2,}$/;
    // Caption leaders, section labels, and pseudocode/algorithm leaders.
    // REVTeX sets its labels in capitals ("FIG. 2:", "TABLE I"), and an
    // appendix float carries a letter with its number ("Table A.3.", "Figure
    // B.1:") — both were body prose and emphasised (R55, a physics paper and
    // an economics working paper).
    const CAP_LEAD = /^(?:Fig(?:ure)?\.?|FIG\.?|Tab(?:le)?\.?|TAB\.?|TABLE|FIGURE|Algorithm|Listing)\s*(?:\d|[IVXLCDM]+\b|[A-Z]\.?\d)/;
    // Appendix labels — "A.2 Hint Retrieval Prompt", "B.1.3" — carry a letter
    // AND dotted numbers (R55, a line-numbered submission: its small-caps
    // appendix headings were processed as body, their word fragments bold).
    const HEAD_LEAD = /^(?:\d+(?:\.\d+)*\.?|[A-Z]\d*[.:]|[A-Z](?:\.\d+)+\.?|[IVX]{1,5}\.|(?:[a-zA-Z]|\d+)\))(?:$|\s+[A-Z(])/;
    const ALGO_LEAD = /^(?:\d{1,3}:|Require:|Ensure:|Input:|Output:|Algorithm\s+\d+)/;
    // An in-text reference opening a running sentence ("Figure 5 shows …",
    // "Table 8 lists …", "Algorithm 1 in Appendix …", "Listing 3
    // (representative of …"): the label+number is followed by a LOWERCASE word
    // — directly or inside a parenthetical — so it is body prose, not a caption
    // or a listing header (those read "Figure 5: …", "Figure 5. …",
    // "Algorithm 1 TraceBuild", or stand alone). Such lines must be
    // emphasized, not skipped.
    // Punctuation after the number may be a run of closers — a WRAPPED in-text
    // ref line can start "Figure 4), and (v) restarting …". A colon is NOT in
    // the class: "Figure 5: …" is always a caption. The parenthetical
    // alternative requires ≥2 lowercase letters so a single-letter SUBFIGURE
    // label — "Figure 5 (a) …", a caption — is not mistaken for prose
    // ("Listing 3 (representative of …" still is).
    // A sub-figure label between the number and the lowercase word — "Figure
    // 3(b) shows …", "Fig. 3(a)–(c) compare …", "Fig. 8.A shows …", "Figure
    // 8A shows …" — is the same in-text reference, as is a chapter-numbered
    // figure's "Figure 2.1 shows …": the lowercase word after it is what
    // makes the line prose, as it does after a bare number, and a caption
    // under its label reads "Figure 3(b) The …" or stands alone. Without
    // this, a paragraph whose first line opened on such a reference, under
    // a heading (so no prose above to tell it from a float), was kept whole
    // as a caption and every line under it absorbed; a wrapped "Fig. 3(c)"
    // at a line's head made the paragraph above it a figure's body (R60,
    // two private papers; the dotted letter, R61's visual step, a third).
    const REF_PROSE = /^(?:Fig(?:ure)?|Figs?|FIG|Tab(?:le)?|TAB|TABLE|FIGURE|Algorithm|Alg|Listing|Section|Sec)\.?\s*(?:\d+(?:\.\d+)*(?:[.\-]?[a-zA-Z])?|[IVXLCDM]+\b|[A-Z]\.?\d+(?:\.\d+)*(?:[.\-]?[a-zA-Z])?)(?:\s*\(\s*[a-zA-Z]\s*\)(?:\s*[-–]\s*\(\s*[a-zA-Z]\s*\))?)?\s*(?:[)\],;.]*\s+[a-zà-ÿ]|\(\s*[a-zà-ÿ]{2,})/;
    // Publisher boilerplate markers (permission/copyright block, ISBN/DOI
    // lines, ACM self-citation). Matched against a whole block's text.
    const LEGAL_TEXT = /(Permission to make digital or hard copies|Copyrights? for components of this work|Request permissions from|licensed to ACM|ACM ISBN|ACM Reference Format|©\s*(19|20)\d\d\s|creativecommons\.org|(https?:\/\/)?(dx\.)?doi\.org\/)/i;
    const isCaptionLead = (t) => CAP_LEAD.test(t) && !REF_PROSE.test(t);
    // A caption line ending on a word that cannot end a sentence — "… set
    // as in", "… drawn by" — or a word broken at a hyphen runs on to
    // the next line: the next line is not a new caption even if it opens with
    // "Table 1.", and this one does not end the caption even if it falls short
    // of the measure (a narrower, centred caption). A word or compound
    // broken at its hyphen ("experi-", "LSTM-"), not a lone minus; and see
    // brokeOff.
    // ...and a word that opens a clause or a reference and cannot close one:
    // "… does not succeed (see" above "Figure 5(b)). This signifies …" ran
    // on by no listed word, the figure pass took the line under it for a
    // caption, and the paragraph's last line was swept as the figure's body
    // (R62, ACM acmart (full) p9). Words that CAN end a sentence — "this",
    // "is", "that", "each", "such", "not" — stay out.
    const DANGLING = /\b(?:a|an|and|as|at|between|by|for|from|in|into|of|on|or|over|than|the|to|under|versus|via|vs\.?|with|see|i\.e\.|e\.g\.|cf\.|which|whose|be|been|if|when|where|because|since|although|whereas|but|its|their|our|every|Fig\.|Figs\.|Figure|Figures|Tab\.|Table|Tables|Sec\.|Section|Sections|Eq\.|Eqs\.|Equation|Algorithm|Theorem|Lemma|Definition|Appendix)\s*$/i;
    const BROKEN = /[A-Za-zÀ-ÿ\d]{2}-\s*$/;
    const lineText = (its) => its.map((p) => p.item.str).join(" ").trim();
    const runsOn = (its) => DANGLING.test(lineText(its)) || BROKEN.test(lineText(its));
    // A SHORT line runs on only by its broken word when the next line does
    // not finish that word in lowercase: a short caption ending in a hyphen
    // ("… of Cl-") above a body paragraph ("The …") swallowed the paragraph.
    const brokeOff = (its, next) => BROKEN.test(lineText(its)) && !/^[a-zà-ÿ]/.test(lineText(next));
    const isAlgoLead = (t) => ALGO_LEAD.test(t) && !REF_PROSE.test(t);

    const lowerWords = (its) => {
      let lc = 0;
      for (const p of its)
        for (const w of p.item.str.trim().split(/\s+/)) if (LOWER_WORD.test(w)) lc++;
      return lc;
    };
    // Column-gap-separated cells in a row (a wide gap = a column boundary). The
    // gap multiplier controls how wide a gap must be to count: the default 1.5×
    // catches column boundaries AND a justified line's stretched inter-word
    // spaces; a larger multiplier (e.g. 3×) catches ONLY true column gaps, since
    // justification never stretches a space that far — used to spot a table row
    // even when a cell holds a prose phrase (whose mask would white out the rules).
    const maxCells = (rows, mult = 1.5) => {
      let m = 0;
      for (const r of rows) {
        let cells = 1;
        for (let k = 1; k < r.items.length; k++) {
          const prev = r.items[k - 1].item;
          const gap = r.items[k].item.transform[4] - (prev.transform[4] + (prev.width ?? 0));
          if (gap > Math.max(prev.height || 8, r.items[k].item.height || 8) * mult) cells++;
        }
        m = Math.max(m, cells);
      }
      return m;
    };
    // A DISPLAYED-EQUATION row. TeX sets display math in math faces, cuts it
    // into many small items, and leaves wide gaps around its relation and
    // operator symbols; a multi-line derivation additionally aligns those
    // symbols at one x, row after row. That is precisely the signature all
    // three table passes look for (a cell gap, a shared gap-x, aligned interior
    // starts), so a paragraph broken by displayed equations was read as a table
    // and its PROSE lines were swept onto the canvas with it (Shor
    // quant-ph/9508027 p17/p18/p20-p22: "It would be sufficient to observe
    // solely the value…" skipped as blk-table / table-starts / table-region).
    // Such rows are therefore invisible to the table passes — no cell tally, no
    // band seeds — exactly as off-size figure-label rows already are.
    //
    // A row only qualifies with NO prose word of its own: a body line with an
    // inline formula keeps its lowercase words and stays ordinary evidence, and
    // a real table's cells (numerals in the body face, or a math cell sitting
    // among rows that carry the structure themselves) are unaffected.
    // \exp, \log, \cos … are the exception — TeX sets them as upright lowercase
    // words INSIDE the equation, so they must not read as prose here: on Shor
    // p21 the "exp" in (6.7) kept three equation rows out of this test, and the
    // gap before their (6.7)/(6.8)/(6.9) TAGS — the same x on all three — then
    // formed an aligned run that swept the prose between them.
    // Juxtaposed math variables are the other trap: LOWER_WORD accepts 2-letter
    // tokens, so "rc", "br", "bT" in "T = rc + d − r{c(p−1)}q, (6.8)" counted as
    // prose and kept THAT row out of the test too. A word of 3+ letters is the
    // prose signal here; a real prose line always has several.
    const MATH_OP = /^(?:exp|log|ln|lg|cos|sin|tan|cot|sec|csc|sinh|cosh|tanh|arg|max|min|sup|inf|lim|det|dim|deg|gcd|mod|ker|hom)$/;
    const PROSE_WORD = /^[a-zà-ÿ]{3,}$/;
    const proseWords = (r) => {
      let n = 0;
      for (const p of r.items)
        for (const w of p.item.str.trim().split(/\s+/))
          if (PROSE_WORD.test(w) && !MATH_OP.test(w)) n++;
      return n;
    };
    const isDisplayMathRow = (r) => {
      if (!r.items.length || proseWords(r) > 0) return false;
      let math = 0;
      let tot = 0;
      for (const p of r.items) {
        const n = p.item.str.trim().length;
        tot += n;
        if (isMath(p)) math += n;
      }
      return tot > 0 && math / tot >= 0.25;
    };
    const specialRatio = (its) => {
      let s = 0;
      let t = 0;
      for (const p of its) {
        const n = p.item.str.trim().length;
        t += n;
        if (isSpecial(p)) s += n;
      }
      return t ? s / t : 0;
    };
    // Aligned-gap table pass (stream level — the block cutter often splits a
    // table into 1-2-row blocks, so this can't run per block). A table's cell
    // boundary produces an inter-item gap containing the SAME x on row after
    // row; justified prose also stretches spaces past 1.4× line height, but at
    // VARYING positions, so consecutive prose rows never share one x. For each
    // stream, find runs of rows sharing a gap-x: ≥3 rows with the gap (rows
    // wholly on one side of x — wrapped description-cell lines, short label
    // cells — are absorbed into the run). Everything in the run is a table:
    // processing its prose cells would lay masks across the table's rules
    // (whiting out row/column lines) and ghost the cell text where the mask is
    // clamped by neighbouring cells. Bullet/numbered lists indent at the row
    // START (no inter-item gap), so they never seed a run.
    // Two SEPARATE uses of the page-centre gutter, deliberately not one
    // parameter — conflating them is what let a whole page of body text be
    // skipped as a table (see below):
    //
    //   gutterX  — a gap spanning it is NEVER a band candidate. On a two-column
    //              page the merged left+right baselines all share the gutter gap
    //              at the same x, so without this the gutter itself reads as a
    //              perfect column boundary held across every row of the page.
    //   splitX   — a detected run skips only the row SEGMENT on the band's side
    //              of the gutter, so a table in one column cannot swallow the
    //              other column's body sharing its baselines.
    //
    // The per-region call needs the first and must NOT have the second: its
    // regions are already column-scoped, and segment-bounding a full-width
    // table's rows there would release the half of each row on the far side of
    // the centre. Passing one argument for both meant the region call opted out
    // of the gutter guard as well, and on a page whose full-width table puts the
    // body lines into the full-width region, the gutter seeded a 29-row run that
    // skipped both columns of prose (usenixsecurity24-tu p12: band [296,318] is
    // exactly the 296/318 column boundary, processed=0 for the whole page).
    // The page's dominant line start — the x most BODY-SIZE items start
    // at, over distinct baselines, the leftmost of any near-tie. A band
    // whose right edge is that x, with nothing but SMALLER text to its
    // left, is not a cell boundary but the margin before the main text
    // column: on a page with a narrow side column beside a wide body (a
    // publisher's front page with its editor, dates and data statement
    // down the left, set a size under the body's), the gap between the side
    // column's lines and the body's shares one x on row after row, exactly
    // as a cell boundary does, and the page is not two-column, so the gutter
    // guard below is off — a 7-row run took the abstract for a table (R57).
    // Body size, because a table's description column outnumbers its label
    // column wherever cells wrap, and the first version of this, counting
    // every item, took a last page that is one such table for a side column
    // and released its cells. The start needs a third of the body-size
    // baselines; the document's body height when known, the page's else.
    const bodyH = this.#bodyHeight || this.#dominantHeight(items);
    // A BULLET's line set a word an item and justified: "• <Word> a <word>
    // <word> <name>′," has four even gaps, each a stretched space, and three
    // lowercase words. A row of cells is not led by a bullet, and its gaps are
    // not all alike. (Gaps between words: a relation sign has its own on top.)
    const justifiedBullet = (its) => {
      const row = its.filter((p) => p.item?.transform && p.item.str.trim()).sort((p, q) => p.item.transform[4] - q.item.transform[4]);
      if (row.length < 4 || !/^[•◦▪∗*·–-]$/.test(row[0].item.str.trim())) return false;
      const gaps = [];
      for (let k = 2; k < row.length; k++) {
        const g = row[k].item.transform[4] - (row[k - 1].item.transform[4] + (row[k - 1].item.width ?? 0));
        if (g > (row[k].item.height || 8) * 0.5 && [row[k], row[k - 1]].every((q) => /[A-Za-zÀ-ɏ]/.test(q.item.str))) gaps.push(g);
      }
      return gaps.length >= 3 && Math.max(...gaps) <= Math.min(...gaps) * 1.5 && Math.max(...gaps) <= (row[1].item.height || 8) * 6;
    };
    // A line of prose with few words, set a word an item and justified: a long
    // identifier takes half of it, and its three even gaps read as a table's
    // columns. From margin to margin, a function word in it, the gaps alike.
    const justifiedLine = (its, left, right) => {
      const row = its.filter((p) => p.item?.transform && p.item.str.trim()).sort((p, q) => p.item.transform[4] - q.item.transform[4]);
      if (row.length < 4 || !row.some((p) => /^(?:the|of|and|or|to|in|is|are|for|with|by|as|on|at|from|that)$/.test(p.item.str.trim()))) return false;
      const h = row[0].item.height || 8;
      const end = (p) => p.item.transform[4] + (p.item.width ?? 0);
      if (Math.abs(row[0].item.transform[4] - left) > h * 0.3 || Math.abs(end(row.at(-1)) - right) > h * 0.3) return false;
      if (row.some((p) => !/[A-Za-zÀ-ɏ]/.test(p.item.str) || isBold(p))) return false;
      const gaps = row.slice(1).map((p, k) => p.item.transform[4] - end(row[k]));
      return Math.min(...gaps) > 0 && Math.max(...gaps) <= Math.min(...gaps) * 1.2 && Math.max(...gaps) <= h * 3;
    };
    const dominantStart = (() => {
      if (!bodyH) return null;
      const rowsAt = new Map(), rows = new Set();
      for (const p of items) {
        if (Math.abs((p.item.height || 0) - bodyH) > bodyH * 0.12) continue;
        const y = Math.round(p.item.transform[5]), x = Math.round(p.item.transform[4]);
        rows.add(y);
        if (!rowsAt.has(x)) rowsAt.set(x, new Set());
        rowsAt.get(x).add(y);
      }
      let max = 0;
      for (const ys of rowsAt.values()) max = Math.max(max, ys.size);
      if (!rows.size || max < rows.size / 3) return null;
      let best = null;
      for (const [x, ys] of rowsAt) if (ys.size >= max * 0.9 && (best == null || x < best)) best = x;
      return best;
    })();
    const skipAlignedTable = (rows, splitX = null, gutterX = splitX) => {
      if (rows.length < 3) return;
      const sorted = rows.slice().sort((a, b) => b.y - a.y); // top → bottom
      const gapsOf = (r) => {
        if (isDisplayMathRow(r)) return []; // an equation's operator gaps are not cells
        const g = [];
        for (let k = 1; k < r.items.length; k++) {
          const prev = r.items[k - 1].item;
          const a = prev.transform[4] + (prev.width ?? 0);
          const bx = r.items[k].item.transform[4];
          if (bx - a > Math.max(prev.height || 8, r.items[k].item.height || 8) * 1.4 &&
              // (The gutter gap TOUCHES the centre: a right column that starts
              // exactly on the page's centre line, or a pixel left of it, left
              // a gap ending at the centre, not past it — it seeded a run down
              // both columns of an appendix page's prose, a public paper.)
              !(gutterX != null && a < gutterX + 2 && bx > gutterX - 2 && a < bx)) g.push([a, bx]);
        }
        return g;
      };
      // Items of the row segment containing the band (split at the gutter gap
      // when one exists); the whole row when no gutter gap crosses it.
      const segItems = (r, band) => {
        if (splitX == null) return r.items;
        // A row with an item ACROSS the centre is a table's that spans the
        // gutter (a description cell running through it): there is no other
        // column's text on it to spare, and splitting it at the centre left
        // the half-row beyond the cut to be emphasised.
        // (...when what stands past the centre is set at the cell's own size:
        // a figure's small label that ends a few units past the centre has
        // the other column's BODY line beside it, a size up — two lines of
        // that paragraph were taken with the figure's rows, a public paper.)
        if (r.items.some((p) => p.item.transform[4] < splitX - 2 && p.item.transform[4] + (p.item.width ?? 0) > splitX + 2 && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str) &&
            r.items.every((q) => q.item.transform[4] <= splitX || !/[A-Za-zÀ-ɏ]{2}/.test(q.item.str) || Math.abs((q.item.height || 0) - (p.item.height || 0)) <= (p.item.height || 8) * 0.12))) return r.items;
        let cut = null;
        for (let k = 1; k < r.items.length; k++) {
          const a = r.items[k - 1].item.transform[4] + (r.items[k - 1].item.width ?? 0);
          const bx = r.items[k].item.transform[4];
          if (a < splitX && bx > splitX && bx - a > 2) { cut = (a + bx) / 2; break; }
        }
        // No gutter gap in this row: it may live entirely in ONE column (a
        // left-only body line swept up while the band sits in the right
        // column). Split at the gutter itself so only the band's side is
        // taken — for such a row that is the empty set, never the whole row.
        const cutX = cut ?? splitX;
        const mid = (band[0] + band[1]) / 2;
        return mid < cutX ? r.items.filter((p) => p.item.transform[4] < cutX) : r.items.filter((p) => p.item.transform[4] >= cutX);
      };
      const gaps = sorted.map(gapsOf);
      // ALL inter-item gaps of a row (no minimum width) — a full cell still
      // leaves its small word-gap at the column boundary.
      const allGapsOf = (r) => {
        const g = [];
        for (let k = 1; k < r.items.length; k++) {
          const prev = r.items[k - 1].item;
          const a = prev.transform[4] + (prev.width ?? 0);
          const bx = r.items[k].item.transform[4];
          if (bx - a > 1) g.push([a, bx]);
        }
        return g;
      };
      for (let i = 0; i < sorted.length; i++) {
        let bestLast = -1;
        let bestBand = null;
        for (const g0 of gaps[i]) {
          // The column boundary is wherever the rows' gaps keep a COMMON
          // interval — cells fill their column to different widths, so probe
          // the running INTERSECTION of gaps, not a fixed x.
          let band = g0.slice();
          let withGap = 1;
          let last = i;
          let ext = i;
          for (let j = i + 1; j < sorted.length; j++) {
            if (sorted[j - 1].y - sorted[j].y > Math.max(sorted[j].h, sorted[j - 1].h) * 2.5) break; // vertical gap — table ended
            // Wide gap intersecting the band → shrink the band, strong row.
            let hit = null;
            for (const [a, b] of gaps[j]) {
              const lo = Math.max(band[0], a);
              const hi = Math.min(band[1], b);
              if (hi - lo >= 1.5 && (!hit || hi - lo > hit[1] - hit[0])) hit = [lo, hi];
            }
            if (hit) { band = hit; withGap++; last = j; ext = j; continue; }
            // No wide gap. A SMALL gap still intersecting the band is a full
            // cell word-breaking at the boundary ("…initi-│Only …"); a row
            // wholly on one side of the band is a wrapped cell line or label.
            // Both extend the table, but at most 2 rows past the last strong
            // row so the run can't creep into the body below. A row COVERING
            // the band with glyphs is running prose — the run is over.
            const rowLead = sorted[j].items[0]?.item.str.trim() || "";
            if (HEAD_LEAD.test(rowLead) || isCaptionLead(rowLead) || REF_PROSE.test(rowLead)) break;
            const smallHit = allGapsOf(sorted[j]).some(([a, b]) => Math.min(band[1], b) - Math.max(band[0], a) >= 1.5);
            const oneSide =
              sorted[j].items.every((p) => p.item.transform[4] + (p.item.width ?? 0) <= band[0] + 1) ||
              sorted[j].items.every((p) => p.item.transform[4] >= band[1] - 1);
            // Running prose reaching across the band ENDS the run, even when a
            // word gap happens to land inside it. The coverage test above was
            // meant to catch this, but smallHit took priority: a justified line
            // leaves a word gap wherever it likes, and one landing in the band
            // read as a cell boundary — so prose lines between the inline
            // fraction fragments of a math paragraph were swept into the run
            // (Shor p22 "…so the error term is O(…)"). A prose-cell table is
            // unaffected: its wordy cell sits INSIDE a column (oneSide), it
            // does not straddle the boundary.
            const straddlesBand =
              (lowerWords(sorted[j].items) >= 3 || sorted[j].items.map((p) => p.item.str).join(" ").trim().split(/\s+/).length >= 5) &&
              sorted[j].items.some((p) => p.item.transform[4] < band[0]) &&
              sorted[j].items.some((p) => p.item.transform[4] + (p.item.width ?? 0) > band[1]);
            if (straddlesBand || (!smallHit && !oneSide) || j - last > 2) break;
            ext = j;
          }
          // The margin before the main column is no cell boundary (dominantStart):
          // the band ends at the body's start and only smaller text sits left of
          // it — or glyphs that are no word at all (a publisher's icon font sets
          // its badges a point larger than the body).
          if (dominantStart != null && Math.abs(band[1] - dominantStart) <= 2 &&
              sorted.slice(i, ext + 1).every((r) => r.items.every((p) =>
                p.item.transform[4] >= band[0] - 1 || (p.item.height || 0) <= bodyH * 0.92 || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)))) continue;
          // ...nor printed line numbers left of it beside a list set in from it.
          if (dominantStart != null && band[0] <= dominantStart + 2 && sorted.slice(i, ext + 1).every((r) => r.items.every((p) =>
                p.item.transform[4] >= band[0] - 1 || ((p.item.height || 0) <= bodyH * 0.8 && /^\s*(?:\d{1,4})?\s*$/.test(p.item.str))))) continue;
          if (withGap >= 3 && ext > bestLast) { bestLast = ext; bestBand = band; }
        }
        if (bestLast >= 0) {
          // Every run this rule seeds, for test/diag-aligned.mjs. The column
          // model is recorded next to the band because the two failures this
          // rule has are told apart by it: a band that IS the gutter means the
          // gutter guard was off, a band inside a column means the run walked
          // out of a real table.
          if (globalThis.__fxDebug) {
            (globalThis.__fxAligned ??= []).push({
              seed: sorted[i].items.map((p) => p.item.str).join(" ").slice(0, 48),
              band: bestBand.map((v) => Math.round(v)),
              n: bestLast - i + 1,
              y: Math.round(sorted[i].y),
              h: Math.round(sorted[i].h * 10) / 10,
              split: splitX != null,
              centerX: Math.round(centerX),
              twoColumn,
              gutterRows,
              gutterX: gutterX == null ? null : Math.round(gutterX),
            });
          }
          // A table centred on a two-column page's centre line has its LABEL
          // column on the far side of it: the run keeps only the band's
          // side of each row (splitX), so the numbers were kept and the row
          // labels beside them emphasised — 38 of a 49-row appendix table's
          // names (a public paper, AAAI layout). What the rows leave on the
          // other side is that column when it is a word or a few on most of
          // them, all starting at one x: a column of body text there is full
          // lines, and a paragraph's short last line is one row, not most.
          if (splitX != null) {
            const rests = [];
            for (let k = i; k <= bestLast; k++) {
              const seg = segItems(sorted[k], bestBand);
              const rest = sorted[k].items.filter((p) => !seg.includes(p) && p.item.str.trim());
              if (rest.length && rest.map((p) => p.item.str).join(" ").trim().split(/\s+/).length <= 4) rests.push(rest);
            }
            if (rests.length >= Math.max(3, (bestLast - i + 1) * 0.6)) {
              const xs = rests.map((r) => Math.min(...r.map((p) => p.item.transform[4])));
              const x0 = xs.slice().sort((a, b) => a - b)[xs.length >> 1];
              if (xs.filter((x) => Math.abs(x - x0) <= 1.5).length >= rests.length * 0.8) {
                for (const r of rests) for (const p of r) { skip.add(p.div); dbg(p.div, "table-aligned"); }
              }
            }
          }
          // A row's one item of words, ending on a colon, beside nothing but
          // bare glyphs: the sentence that leads into a display whose tall
          // brackets share its row ("… the following update equations:" over
          // two bracketed sums; a public paper), not a cell. A table's row
          // carries words or numbers in its other cells.
          for (let k = i; k <= bestLast; k++) {
            const seg0 = segItems(sorted[k], bestBand);
            const wordy0 = seg0.filter((p) => /[A-Za-zÀ-ɏ]{2}/.test(p.item.str));
            const runLead = wordy0.length === 1 && lowerWords(wordy0) >= 4 && /:$/.test(wordy0[0].item.str.trim()) &&
              seg0.every((p) => p === wordy0[0] || !/[A-Za-zÀ-ɏ0-9]/.test(p.item.str)) ? wordy0[0] : null;
            const seg = seg0.filter((p) => p !== runLead);
            for (const p of seg) { skip.add(p.div); dbg(p.div, "table-aligned"); }
            // Feed the region pass: a two-column table's single-sided rows (a
            // tall cell's 3rd+ continuation line — "Modify a random byte")
            // extend a run at most 2 rows, so only the REGION fill can absorb
            // the rest; without these extents the table never forms a region.
            if (seg.length) tableLines.push(bandExtent(seg, sorted[k]));
          }
          i = bestLast; // resume after the table
        }
      }
    };

    // Reference body-text height: char-weighted mode over the whole page.
    const hist = new Map();
    for (const p of items) {
      if (!p.item.height) continue;
      const b = Math.round(p.item.height * 2) / 2;
      hist.set(b, (hist.get(b) || 0) + p.item.str.length);
    }
    let dominant = 8;
    let best = 0;
    for (const [b, w] of hist) if (w > best) { best = w; dominant = b; }

    // --- Column model: two-column iff few items cross the centre gutter. ---
    let occupy = 0;
    for (const ln of lines)
      if (ln.items.some((p) => p.item.transform[4] < centerX && p.item.transform[4] + (p.item.width ?? 0) > centerX))
        occupy++;
    const fewCross = lines.length > 4 && occupy < lines.length * 0.35;

    // Is there a gutter down the middle of the BODY? Used only to keep the
    // aligned-gap table rule from reading that gutter as a column boundary.
    //
    // Deliberately a different question from `twoColumn`, which counts every
    // line equally and so can be outvoted by a wide table: page 12 of
    // usenixsecurity24-tu carries a 24-row full-width table over a two-column
    // body, every one of those rows crosses the centre, and `twoColumn` comes
    // out FALSE for a page that plainly has two columns of prose. The band
    // guard then switched itself off, the gutter seeded a 29-row "table", and
    // both columns of body text on that page were skipped — the page rendered
    // with no emphasis at all. Counting only body-height lines is what the
    // table cannot outvote, because its rows are not at body height.
    // Body height: the page's dominant one, or the DOCUMENT's — on an appendix
    // page that is mostly a table set a size down, the table's size is the
    // page's dominant one and the two columns of prose under it were counted
    // by neither vote (gutterRows 0: the gutter then seeded a "table" down
    // both columns, a public paper).
    const atBody = (h) => (h >= dominant * 0.9 && h <= dominant * 1.15) || (bodyH > 0 && h >= bodyH * 0.9 && h <= bodyH * 1.15);
    let gutterRows = 0;
    const rightEdges = new Map(); // where the right column's lines start -> how many do
    for (const ln of lines) {
      if (!atBody(ln.h)) continue;
      for (let k = 1; k < ln.items.length; k++) {
        const a = ln.items[k - 1].item.transform[4] + (ln.items[k - 1].item.width ?? 0);
        const bx = ln.items[k].item.transform[4];
        if (a < centerX && bx > centerX && bx - a > dominant * 1.4) { gutterRows++; rightEdges.set(Math.round(bx), (rightEdges.get(Math.round(bx)) || 0) + 1); break; }
      }
    }
    // Enough paired baselines to be a column layout rather than one wide space
    // that a justified line happened to leave near the centre.
    //
    // A vertical-spread condition was tried here as well, to spare a
    // single-column paper holding one two-column table whose boundary sits at
    // the page centre. It was removed: it costs more than it buys. A short
    // two-column body under a tall figure would fail it and fall straight back
    // into the defect above (a whole page with no emphasis, very visible),
    // whereas a centred table losing THIS rule still meets line-cells,
    // table-starts, table-rules and the region fill. `tables.mjs` over the
    // single-column papers is the check that this is the right trade.
    const gutterX = gutterRows >= 6 ? centerX : null;
    // The same vote taken over body-height lines alone: a full-width table's
    // rows all cross the centre and outvoted the two columns of prose under
    // it, so the page was read as one column and every rule that looks at a
    // column's first item (run-in leads, headings) saw only the left one.
    let bodyLines = 0;
    let bodyCross = 0;
    // (At the DOCUMENT's body height where it is known: on a page whose
    // dominant size is its table's, the table's rows are no body lines.)
    const atDocBody = (h) => (bodyH > 0 ? h >= bodyH * 0.9 && h <= bodyH * 1.15 : atBody(h));
    // (A row with a wide gap AWAY from the centre is a table's or a display's:
    // a body line has none, or the gutter's. A two-cell table across the page
    // sets its rows at the body's size and outvoted the columns under it.)
    const gappedRow = (ln) => {
      const its2 = ln.items.filter((p) => p.item?.transform && p.item.str.trim()).sort((p, q) => p.item.transform[4] - q.item.transform[4]);
      for (let k = 1; k < its2.length; k++) {
        const a = its2[k - 1].item.transform[4] + (its2[k - 1].item.width ?? 0), bx = its2[k].item.transform[4];
        if (bx - a > dominant * 1.4 && !(a < centerX + 2 && bx > centerX - 2)) return true;
      }
      return false;
    };
    for (const ln of lines) {
      if (!atDocBody(ln.h) || gappedRow(ln)) continue;
      bodyLines++;
      if (ln.items.some((p) => p.item.transform[4] < centerX && p.item.transform[4] + (p.item.width ?? 0) > centerX)) bodyCross++;
    }
    // ...or the columns' baselines do not PAIR (a float in one column shifts
    // every line under it): no row holds both columns' lines, so no gutter row
    // is counted, yet eight body lines end left of the centre and eight start
    // right of it at one x — the right column's edge.
    let leftOnly = 0;
    const rightStarts = [];
    for (const ln of lines) {
      if (!atDocBody(ln.h) || gappedRow(ln)) continue;
      const its2 = ln.items.filter((p) => p.item?.transform && p.item.str.trim());
      if (!its2.length) continue;
      const x0 = Math.min(...its2.map((p) => p.item.transform[4]));
      const x1 = Math.max(...its2.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
      if (x1 <= centerX + 2) leftOnly++;
      else if (x0 >= centerX - 2) rightStarts.push(Math.round(x0));
    }
    const edgeCount = (() => {
      const by = new Map();
      for (const x of rightStarts) by.set(x, (by.get(x) || 0) + 1);
      let best = 0;
      for (const [x] of by) { let c = 0; for (const [y, k] of by) if (Math.abs(y - x) <= 1) c += k; best = Math.max(best, c); }
      return best;
    })();
    const unpaired = leftOnly >= 8 && rightStarts.length >= 8 && edgeCount >= rightStarts.length * 0.6 && bodyLines > 16 && bodyCross < bodyLines * 0.2;
    const twoColumn = fewCross || unpaired || (gutterRows >= 8 && bodyLines > 8 && gutterRows >= bodyLines * 0.4 && bodyCross < bodyLines * 0.2);

    // An OVERFULL line of the left column runs its last glyphs over the centre
    // and into the gutter. Its row is still two lines: the run up to it holds no
    // cell gap, what crosses is a glyph or two, and the next item stands off it
    // by a gutter, at the right column's edge or past it. Read as one full-width
    // row, the equation beside it lost its shape and two of its words went bold
    // (R73, a private paper). Returns the item the right column's line opens on.
    const edgeRight = [...rightEdges].reduce((m, e) => (e[1] > m[1] ? e : m), [0, 0]);
    const overfull = (ln) => {
      if (edgeRight[1] < 8) return -1;
      const its = ln.items;
      for (let k = 1; k < its.length; k++) {
        const pv = its[k - 1].item, a = pv.transform[4] + (pv.width ?? 0), bx = its[k].item.transform[4];
        if (bx - a <= dominant * 1.4) continue;
        const over = its.find((p) => p.item.transform[4] < centerX && p.item.transform[4] + (p.item.width ?? 0) > centerX);
        return a > centerX && a <= edgeRight[0] + dominant && bx >= edgeRight[0] - 2 && !!over && (over.item.width ?? 0) <= dominant * 3 ? k : -1;
      }
      return -1;
    };
    const left = [];
    const right = [];
    const full = [];
    for (const ln of lines) {
      // An item that actually CROSSES the centre (spans it) ⇒ full-width
      // content: a title, a figure/table spanning both columns, single-column
      // prose. A left- or right-column line merely reaching toward the gutter
      // does NOT cross it, so a merged two-column baseline (left line + right
      // line collapsed by PDF.js, with an empty gutter between) splits into the
      // column streams rather than being mistaken for one wide row. (Using a
      // gutter *band* here would misfire: a column's inner edge sits within a
      // few percent of the centre, so its lines would all read as full-width.)
      const crosses = ln.items.some((p) => {
        const x0 = p.item.transform[4];
        return x0 < centerX && x0 + (p.item.width ?? 0) > centerX;
      });
      const cut = twoColumn && crosses ? overfull(ln) : -1;
      if (cut > 0) {
        left.push({ y: ln.y, h: ln.h, items: ln.items.slice(0, cut) });
        right.push({ y: ln.y, h: ln.h, items: ln.items.slice(cut) });
        continue;
      }
      if (!twoColumn || crosses) {
        full.push({ y: ln.y, h: ln.h, items: ln.items });
        continue;
      }
      const l = ln.items.filter((p) => p.item.transform[4] < centerX);
      const r = ln.items.filter((p) => p.item.transform[4] >= centerX);
      if (l.length) left.push({ y: ln.y, h: ln.h, items: l });
      if (r.length) right.push({ y: ln.y, h: ln.h, items: r });
    }

    // --- Cut a column stream into blocks at whitespace gaps / size jumps. ---
    const blocksOf = (rows) => {
      if (!rows.length) return [];
      rows = rows.slice().sort((a, b) => b.y - a.y); // top → bottom
      const gaps = [];
      for (let i = 1; i < rows.length; i++) gaps.push(rows[i - 1].y - rows[i].y);
      const pitch = gaps.length
        ? gaps.slice().sort((a, b) => a - b)[Math.floor(gaps.length / 2)]
        : rows[0].h * 1.2;
      // A body-height row and an off-size row are cut apart even inside the
      // size tolerance below. That tolerance is for a paragraph's own
      // variation; it also let a code listing set at 70% of the body size
      // (its line numbers nearer 75%) run on from the paragraph above it into
      // one block, whose lowercase words were then counted over the listing's
      // rows too, fell short of four a row, and the paragraph went onto the
      // canvas as a table with it (two body paragraphs over a 19-line listing:
      // 43 rows, 141 words against the 172 needed). The body size is the
      // page's: a row at it is body text, a row well under it is not, and a
      // change between the two is a block boundary. Measured on the stream's
      // own items — a column stream's `h` is the baseline's, so a listing row
      // sharing a baseline with the other column's prose carries body height.
      const ownH = (r) => {
        let m = 0;
        for (const p of r.items) m = Math.max(m, p.item.height || 0);
        return m || r.h;
      };
      const body = rows.map((r) => ownH(r) >= dominant * 0.9);
      // Only a RUN of the other size is a boundary: three rows, or fewer that
      // carry prose. A sub- or superscript sits on its own baseline and so
      // makes a row of its own, a few small glyphs between two body rows —
      // one row, or two where one line's subscripts meet the next line's
      // superscripts. Cut there, a sentence between two equations was a block
      // of its own, short of lowercase words, and went onto the canvas as a
      // table (measured on two papers). Such a run keeps its neighbours' size.
      for (let i = 0; i < rows.length;) {
        let j = i;
        while (j < rows.length && body[j] === body[i]) j++;
        const real = j - i >= 3 || rows.slice(i, j).some((r) => proseWords(r) >= 3);
        if (!real) {
          const around = i > 0 ? body[i - 1] : j < rows.length ? body[j] : body[i];
          for (let k = i; k < j; k++) body[k] = around;
        }
        i = j;
      }
      const groups = [];
      let cur = [rows[0]];
      for (let i = 1; i < rows.length; i++) {
        const gap = rows[i - 1].y - rows[i].y;
        const dh = Math.abs(rows[i].h - rows[i - 1].h);
        if (gap > Math.max(pitch * 1.5, rows[i].h * 1.8) ||
            dh > Math.max(rows[i].h, rows[i - 1].h) * 0.3 ||
            body[i] !== body[i - 1]) {
          groups.push(cur);
          cur = [];
        }
        cur.push(rows[i]);
      }
      if (cur.length) groups.push(cur);
      return groups.map((rs) => {
        const its = rs.flatMap((r) => r.items);
        let hsum = 0;
        let hc = 0;
        for (const p of its) {
          hsum += (p.item.height || 0) * p.item.str.length;
          hc += p.item.str.length;
        }
        const leadItems = rs[0].items;
        return {
          rows: rs,
          items: its,
          h: hc ? hsum / hc : rs[0].h,
          yTop: rs[0].y,
          yBot: rs.at(-1).y,
          lead: leadItems.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim(),
          leadBold: leadItems[0] ? isBold(leadItems[0]) : false,
        };
      });
    };

    // Every reason is also kept in `why` (the last one written wins, as the
    // debug attribute does), option or not: the line classifier's release
    // (#processPage, LINE_MODEL_RELEASE) reads a span's reason from it, and
    // a decision must not depend on the debug flag.
    const dbg = (div, why) => { if (globalThis.__fxDebug) div.dataset.fxWhy = why; blockWhy.set(div, why); };
    const skipBlock = (b, why) => { for (const p of b.items) { skip.add(p.div); dbg(p.div, why || "block"); } };
    // ...sparing the block's RUNNING-PROSE rows: a "where f represents the
    // mean of f at the total length T," under a display, four lowercase
    // words with no cell gap running most of the block's width, is the
    // paragraph's line however the block it fell into was judged — a table
    // by its formula rows' gaps, or the equation block above it (R63, two
    // private papers). A table's description cell shares its row with the
    // cells before it (a gap), and a tall cell's wrapped line is narrow.
    // The block skipped row by row, sparing the rows `spare` accepts.
    const skipBlockExcept = (b, why, spare) => {
      for (const r of b.rows) {
        if (spare(r)) continue;
        for (const p of r.items) { skip.add(p.div); dbg(p.div, why); }
      }
    };
    const skipBlockSparing = (b, why) => {
      const bx0 = Math.min(...b.items.map((p) => p.item.transform[4]));
      const bx1 = Math.max(...b.items.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
      // A WRAP is spared too: two rows of three lowercase words, no cell gap, the
      // upper running to the block's right edge and the lower starting back
      // at its left — a sentence carried over a line end, at any width. A
      // labelled item's description opens after its label and wraps short,
      // so neither line runs the measure; with its equation under it in the
      // block, both were kept (R64, a private paper). A table's wrapped
      // cell restarts at its column, not at the block's left edge.
      const wordRow = (r) => !!r && lowerWords(r.items) >= 3 && maxCells([r]) < 2 &&
        Math.max(...r.items.map((p) => p.item.height || 0)) >= dominant * 0.92;
      const wrap = (u, l) => wordRow(u) && wordRow(l) &&
        Math.max(...u.items.map((p) => p.item.transform[4] + (p.item.width ?? 0))) >= bx1 - dominant &&
        Math.min(...l.items.map((p) => p.item.transform[4])) <= bx0 + dominant;
      // ...and at the BODY's size: a table's key under its last row is
      // prose-shaped too, at the table's own small size (R63's first gate).
      skipBlockExcept(b, why, (r) => {
        const rx0 = Math.min(...r.items.map((p) => p.item.transform[4]));
        const rx1 = Math.max(...r.items.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
        const rh = Math.max(...r.items.map((p) => p.item.height || 0));
        if (wrap(r, b.rows[b.rows.indexOf(r) + 1]) || wrap(b.rows[b.rows.indexOf(r) - 1], r)) return true;
        return lowerWords(r.items) >= 4 && maxCells([r]) < 2 && rx1 - rx0 >= (bx1 - bx0) * 0.6 && rh >= dominant * 0.92;
      });
    };
    // A run-in heading that opens a body block ("Minimizing duplicate states.
    // We also …" / "A1: … reuse. To address …"): skip the leading bold/glyph
    // run so the heading stays pristine on the canvas (a kept redraw renders
    // lighter), while the rest of the block is emphasized as body.
    // A heading that WRAPS ("Effectiveness of considering both security
    // property and guid- / ing PSM. We compare …") fills its first row with
    // bold: the run goes on into the next row, up to four, until the first
    // body word.
    const skipLeadRun = (b) => {
      for (const row of b.rows.slice(0, 4)) {
        const its = row.items;
        for (let j = 0; j < its.length; j++) {
          const t = its[j].item.str.trim();
          const glyphBit = t.length < 2 || !/[A-Za-zÀ-ÿ]/.test(t);
          if (!isSpecial(its[j]) && !glyphBit) return; // first body word
          skip.add(its[j].div);
          dbg(its[j].div, "leadrun");
        }
      }
    };

    const regions = twoColumn ? [left, right, full] : [full];
    // An equation TAG ("(3)", "(2.1a)") sits out at the column margin and is
    // not part of the equation's own line box - measuring the row with it makes
    // every numbered display equation look flush-right.
    const EQ_TAG = /^\(\d+(?:[.\d]*\d)?[a-z]?\)$/;
    const rowSpan = (r) => {
      let x0 = Infinity;
      let x1 = -Infinity;
      const its = r.items.filter((p) => !EQ_TAG.test(p.item.str.trim()));
      for (const p of its.length ? its : r.items) {
        const x = p.item.transform[4];
        x0 = Math.min(x0, x);
        x1 = Math.max(x1, x + (p.item.width ?? 0));
      }
      return [x0, x1];
    };
    const quantile = (arr, f) => {
      const a = arr.slice().sort((m, n) => m - n);
      if (!a.length) return 0;
      return a[Math.min(a.length - 1, Math.max(0, Math.round((a.length - 1) * f)))];
    };
    // Relation and operator glyphs. A displayed equation carries at least one,
    // even when every NAME in it is set in an ordinary text face.
    const MATH_SIGNAL = /[=<>≤≥≈≠→←↔±∓∈∉∀∃∑∏∫√⊕⊗×÷]/;
    for (const region of regions) {
      const blocks = blocksOf(region);
      // The column's own text edges, from a robust quantile so one wide item
      // (a full-width figure remnant) cannot set them.
      const spans = region.map(rowSpan);
      const regX0 = quantile(spans.map((v) => v[0]), 0.1);
      const regX1 = quantile(spans.map((v) => v[1]), 0.9);
      const regW = regX1 - regX0;
      /**
       * A DISPLAYED equation: a short block whose every row is inset from BOTH
       * of the column's text edges, carrying a math face or a relation glyph.
       *
       * TESTING.md lists displayed equations as a skip class, but the only rule
       * that could catch them (blk-figlabel) is gated on `lc < 2` - fewer than
       * two lowercase words. TeX sets operator names and connectives as
       * ordinary lowercase text INSIDE the equation, so on NeurIPS p5
       * "MultiHead(Q,K,V) = Concat(head_1, ..., head_h)W^O / where head_i =
       * Attention(...)" counted as prose and every one of those names was
       * emphasized - visibly, against a uniform math face in the control.
       * Centering is the signal the lowercase count cannot see: body prose is
       * never inset from both margins, a paragraph's last line is inset only on
       * the right, and a heading only on neither.
       *
       * Deliberately NOT caught: equations set flush-left (the fleqn class
       * option), which present no centering signal at all.
       */
      const isDisplayEquation = (b) => {
        if (!(regW > 0) || b.rows.length > 4) return false;
        const text = b.items.map((q) => q.item.str).join("");
        if (!b.items.some((q) => isMath(q)) && !MATH_SIGNAL.test(text)) return false;
        for (const r of b.rows) {
          const [x0, x1] = rowSpan(r);
          const insetL = x0 - regX0;
          const insetR = regX1 - x1;
          if (insetL < regW * 0.06 || insetR < regW * 0.06) return false;
          // Roughly balanced about the centre - an indented block quote or a
          // hanging-indent reference is inset on one side only.
          const lo = Math.min(insetL, insetR);
          const hi = Math.max(insetL, insetR);
          if (hi > lo * 4) return false;
        }
        return true;
      };
      for (let bi = 0; bi < blocks.length; bi++) {
        const b = blocks[bi];
        const lc = lowerWords(b.items);
        // Cell gaps must come from body-height rows. A block can merge a
        // paragraph with the figure content below it (small-label rows whose
        // height sits just inside the block cutter's 0.3 size tolerance); the
        // figure labels' wide gaps then read as table cells and the whole
        // paragraph is skipped as a table (B p10 §7.3). Off-size rows are
        // figure labels / sub- superscript fragments, never table cells — a
        // real table's rows share the block's height.
        const bodyRows = b.rows.filter((r) => r.h >= b.h * 0.8 && !isDisplayMathRow(r));
        const cells = maxCells(bodyRows);
        const spc = specialRatio(b.items);
        // `cells` is the widest row's count. A table repeats its columns on
        // row after row; a proof paragraph opens a gap around an inline
        // formula on a few of its forty rows, and with its lowercase words
        // thinned by the mathematics (3.6 a row) it was skipped whole as a
        // table — most of a page's prose unemphasised, patchy to the eye
        // (R62, a private paper). Rows carrying the structure, counted
        // below, must be a share of the block's: three in ten.
        const cellRows = bodyRows.filter((r) => maxCells([r]) >= (spc >= 0.5 ? 2 : 3)).length;
        // ...and a table has no FULL prose rows: a row of four lowercase
        // words running the block's measure with no cell gap in it is a
        // paragraph's line, which no table sets (a description cell shares
        // its row with the cells before it). A derivation page's paragraphs,
        // thirteen prose rows among thirty-one of mathematics, still met
        // the repeated-structure test by their formula rows' gaps (R62's
        // visual step, a private paper); two such rows, or a fifth of the
        // body rows, say prose.
        const bx0 = Math.min(...b.items.map((p) => p.item.transform[4]));
        const bx1 = Math.max(...b.items.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
        const fullProseRows = bodyRows.filter((r) => {
          if (lowerWords(r.items) < 4 || maxCells([r]) >= 2) return false;
          const rx0 = Math.min(...r.items.map((p) => p.item.transform[4]));
          const rx1 = Math.max(...r.items.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
          return rx1 - rx0 >= (bx1 - bx0) * 0.85;
        }).length;
        const offSize = b.h < dominant * 0.82 || b.h > dominant * 1.18;

        // Caption → skip whole block, plus the figure/table body in the block
        // directly above it in this column (figures are captioned below). An
        // in-text "Figure N shows …" prose ref is NOT a caption (REF_PROSE).
        if (isCaptionLead(b.lead)) {
          // The figure sits ABOVE its caption. One-block absorption misses
          // diagrams whose labels split into several small blocks ("Context
          // Encoder", "MIB,SIBs", "all traffic" — body-sized, plain-faced, no
          // row structure): walk upward absorbing every block until the first
          // running-prose block, a heading, another caption, a large gap, or
          // the height budget — by geometry everything between the caption
          // and the prose above it in this column is figure content.
          let below = b;
          let budget = pageH * 0.6;
          for (let k = bi - 1; k >= 0; k--) {
            const pb = blocks[k];
            if (pb.yBot - below.yTop > pageH * 0.16) break; // vertical gap
            const plc = lowerWords(pb.items);
            if (plc >= pb.rows.length * 4 && plc >= 4) break; // running prose
            // ...or the shape of it: a body-height row of four lowercase
            // words and the next body-height row carrying on with two — a
            // line and its continuation, the last line of a paragraph being
            // short. The average above is diluted by rows that carry no
            // words — a small-caps heading cut in with the paragraph under
            // it, a sub- or superscript on a baseline of its own — and once
            // the figure's own wordy label rows were cut out of such a block
            // (R54), two body lines above a figure read as its content. The
            // off-size rows are passed over, not counted against it. The
            // first of the two must be a LINE: from the column's left edge
            // (a first-line indent allowed) across most of its measure. A
            // table's description cells make the same word counts — "Generate
            // a string with a random length" over "Generate an empty string"
            // — but start at their column, a third of the way in, and span a
            // third of the region; a paragraph's lines fill it.
            const bodyRows = pb.rows.filter((r) => r.items.some((q) => (q.item.height || 0) >= dominant * 0.9));
            let para = false;
            for (let k = 1; k < bodyRows.length && !para; k++) {
              if (lowerWords(bodyRows[k - 1].items) < 4 || lowerWords(bodyRows[k].items) < 2) continue;
              const [x0, x1] = rowSpan(bodyRows[k - 1]);
              para = regW > 0 && x1 - x0 >= regW * 0.7 && x0 - regX0 <= regW * 0.1;
            }
            if (para) break;
            if (pb.h > dominant * 1.15) break; // heading/title
            if (isCaptionLead(pb.lead)) break; // the previous figure's caption
            budget -= Math.max(0, pb.yTop - pb.yBot);
            if (budget < 0) break;
            skipBlock(pb, "blk-capprev");
            below = pb;
          }
          // A caption is short. A prose-dense caption-led block of ≥3 rows is a
          // caption that block-grouping MERGED with the body paragraph below it
          // (no whitespace gap between them); skipping it whole would drop the
          // body (the round-4 regression — A p10/p14, C p08/p11, F p04, and at
          // ≥3 rows 5GCVerif p03's caption + two body lines). Leave such a
          // block to the dedicated caption pass (which skips only the caption
          // lead + its short continuation) so the body is processed. Genuine
          // short captions still end up fully skipped: 1-2-row caption blocks
          // are skipped whole here, and a 3-4-line dense caption that is spared
          // here is consumed by the caption pass's lead+absorption instead.
          const captionBodyMerged = b.rows.length >= 3 && lc >= b.rows.length * 4;
          // ...and where the two differ in SIZE the caption ends with its own rows:
          // a one-line caption a size under the body, no gap below it, took the
          // paragraph and the list after it down a whole column (R73, a private
          // paper).
          const capH = Math.max(...b.rows[0].items.filter((q) => /[A-Za-z]{2}/.test(q.item.str)).map((q) => q.item.height || 0));
          const bodySized = (r) => r.items.some((q) => /[A-Za-z]{2}/.test(q.item.str)) && r.items.every((q) => !/[A-Za-z]{2}/.test(q.item.str) || (q.item.height || 0) >= dominant * 0.98);
          let bodyFrom = capH > 0 && capH <= dominant * 0.95
            ? b.rows.findIndex((r, n) => n > 0 && lowerWords(r.items) >= 4 && bodySized(r))
            : -1;
          // (...from its first row, which may be short of plain words.)
          while (bodyFrom > 1 && bodySized(b.rows[bodyFrom - 1])) bodyFrom--;
          if (bodyFrom > 0) { const mine = new Set(b.rows.slice(0, bodyFrom)); skipBlockExcept(b, "blk-caption", (r) => !mine.has(r)); }
          else if (!captionBodyMerged) skipBlock(b, "blk-caption");
          continue;
        }
        // Pseudocode listing (always skipped, even with prose-looking operands).
        if (isAlgoLead(b.lead)) { skipBlock(b, "blk-algo"); continue; }
        // Publisher legal/metadata blocks (page-1 template furniture): the
        // ACM/IEEE permission-and-copyright statement, ISBN/DOI lines, the
        // "ACM Reference Format" self-citation, and the CCS-concepts line
        // (bullet + arrow taxonomy). Prose-dense, so no other rule catches
        // them, but they are boilerplate, not body text.
        const btext = b.items.map((p) => p.item.str).join(" ");
        // Legal boilerplate is always set smaller than body — the size guard
        // keeps a BODY paragraph that merely cites a DOI from being skipped.
        if (b.h < dominant * 0.95 && LEGAL_TEXT.test(btext)) { skipBlock(b, "blk-legal"); continue; }
        // CCS-concepts line: "X → Y; Z; W." — an arrow plus a semicolon list
        // (the leading bullet is often cut into its own block, so it can't be
        // required). Running prose never combines a literal arrow with a
        // semicolon-separated Title-Case list.
        // The arrow has to sit between LETTERS. R25: an ordinary body paragraph
        // — "… reduces pooled held-out error by a sixth (0.12→0.10 m); run five is the hardest …; disambiguating …" — was skipped as boilerplate.
        // Prose does use an arrow for a numeric change, and semicolons to
        // separate clauses, so arrow-plus-two-semicolons is not the CCS shape on
        // its own. A real CCS line always joins TERMS ("… and privacy → Mobile
        // and wireless security; Network security"), never digits.
        // ...and it is front matter, a few lines of it: a mathematics paper
        // writes maps with the same arrow ("f : M → N; …"), and one page of
        // five paragraphs set as a single block — 186 spans, the theorem's
        // statement and the open questions after it — was skipped whole as
        // boilerplate on its thirty-seventh page (a public paper).
        if ((!pageNumber || pageNumber <= 2) && b.rows.length <= 10 &&
            /[A-Za-z]\s*→\s*[A-Za-z]/.test(btext) && ((btext.match(/;/g) || []).length >= 2 ||
              // (one semicolon, where the block OPENS on the concept and its arrow — R73)
              (b.rows.length <= 4 && /;/.test(btext) && /^(?:CCS concepts:?)?[•·\s]*[A-Z][A-Za-z\s-]{3,60}→\s*[A-Z]/i.test(btext)))) { skipBlock(b, "blk-ccs"); continue; }
        // Footnotes: a smaller-than-body block in the page's bottom band that
        // OPENS with a footnote marker — a symbol (•†‡§¶*) or a superscript
        // numeral (a tiny leading item). A plain smaller-than-body cut would
        // wrongly drop small-set appendix/notes prose, so all three signals
        // are required. (Also covers the ACM "authors contributed equally" /
        // "Corresponding Author" notes.)
        const fnLead = b.rows[0]?.items[0];
        const supMark =
          fnLead && fnLead.item.str.trim().length <= 2 &&
          (fnLead.item.height || b.h) < b.h * 0.8;
        // ...or no marker at all: a footnote continued from the page before
        // ("timekeeping, meaning …" and footnote 13 in one block, an
        // economics working paper), or the first-page notes of an AMS paper
        // ("Z. Reichstein was partially supported …"). Small PROSE at the
        // bottom of its column with a body-sized block above it is a
        // footnote; an appendix set small throughout has no body block over
        // it, and keeps its emphasis (R55). The marker class takes the
        // asterisk operator (U+2217) TeX sets for \thanks.
        // "Lowest": no body prose under it — a folio ("11") or a running
        // footer below it is not body.
        const bodyProse = (o) => o.h >= dominant * 0.95 && lowerWords(o.items) >= 4;
        // ...under it IN ITS COLUMN: the other column's text running lower
        // than a note at the foot of this one said nothing about it, and a
        // copyright note with no marker was emphasised (a public paper).
        const xRange = (o) => { let x0 = Infinity, x1 = -Infinity; for (const p of o.items) { const x = p.item.transform[4]; x0 = Math.min(x0, x); x1 = Math.max(x1, x + (p.item.width ?? 0)); } return [x0, x1]; };
        const [fnX0, fnX1] = xRange(b);
        const sameColumn = (o) => { const [x0, x1] = xRange(o); return Math.min(x1, fnX1) - Math.max(x0, fnX0) > (fnX1 - fnX0) * 0.3; };
        const lowest = !blocks.some((o) => o !== b && o.yTop < b.yBot && bodyProse(o) && sameColumn(o));
        const bodyAbove = blocks.some((o) => o !== b && o.yBot > b.yTop && bodyProse(o));
        // Not the bibliography's last entries (small, under the body, at the
        // column's foot — the shape exactly) nor a small table: those have
        // their own reasons, and the gate's reason diff must keep saying so.
        const refsHere = this.#refsBoxes?.get(pageNumber);
        const fn0 = b.rows[0]?.items[0]?.item;
        const inRefs = !!refsHere && !!fn0?.transform && refsHere.some(
          (bx) => fn0.transform[5] >= bx.y0 && fn0.transform[5] <= bx.y1 && fn0.transform[4] >= bx.x0 - 2 && fn0.transform[4] <= bx.x1 + 2);
        // (Nor a passage quoted in a box at the column's foot, set small: it
        // opens on its quotation mark, R73, a public paper.)
        const markerless = lc >= 4 && lowest && bodyAbove && !inRefs && cells < 3 && !/^["“„«]/.test(b.lead);
        // ...or a NUMBER set on the line at the notes' own size ("18. Theano
        // is …", a journal's footnote style): no superscript to find, and a
        // note quoting two URLs has cells enough to fail the markerless test —
        // two notes of one page were emphasised (a public paper, JMLR layout).
        const numMark = /^\d{1,3}\.\s/.test(b.lead) && lowest && bodyAbove && !inRefs;
        // ...or a marker set as an item of its OWN just left of the note's
        // first word, raised and smaller — "∗" before "Corresponding
        // authors: …", a superscript "2" — which falls to another block and
        // was not the note's lead (three public papers).
        const fnFirst = b.rows[0]?.items[0]?.item;
        const sideMark = !!fnFirst?.transform && items.some((p) => {
          const q = p.item, t = (q?.str || "").trim();
          if (!q?.transform || !/^(?:[•†‡§¶*∗⁎]|\d{1,2})$/.test(t)) return false;
          const fh = fnFirst.height || b.h;
          if ((q.height || fh) > fh * 0.85) return false;
          const gap = fnFirst.transform[4] - (q.transform[4] + (q.width ?? 0));
          return gap >= -1 && gap <= fh * 1.5 && q.transform[5] - fnFirst.transform[5] >= -1 && q.transform[5] - fnFirst.transform[5] <= fh;
        }) && lowest && bodyAbove && !inRefs;
        if (globalThis.__fxDebug && globalThis.__fxTitleProbe && b.items.some((p) => p.item.str.includes(globalThis.__fxTitleProbe))) {
          (globalThis.__fxCapTrace ??= []).push({ why: "footnote?", lead: b.lead.slice(0, 30), rows: b.rows.length, h: +b.h.toFixed(2), dominant, foot: +((b.yBot - vy0) / pageH).toFixed(2), lc, cells, lowest, bodyAbove, inRefs, supMark: !!supMark, markerless, numMark, sideMark });
        }
        // (A note with its raised mark may stand higher: a figure under it, at
        // the column's foot, R73, a private paper.)
        if (b.h < dominant * 0.92 && b.yBot - vy0 < pageH * ((sideMark || (supMark && /^\d{1,2}$/.test(fnLead.item.str.trim()))) && b.rows.length <= 3 && lowest && bodyAbove ? 0.5 : 0.3) &&
            (/^[•†‡§¶*∗⁎]/.test(b.lead) || supMark || markerless || numMark || sideMark)) {
          // ...sparing its BODY-SIZE rows. `b.h` is an average over the
          // rows, so a body paragraph's lines dense with inline mathematics
          // — each with a row of sub- and superscripts beside it — average
          // below the body and pass for a footnote, the first script glyph
          // standing in for the marker; the sentence resuming after a
          // formula (". As shown in") was kept with them (R64, a public
          // paper). A footnote's own rows are set small throughout: a row
          // whose words are at the body's size is the body's.
          skipBlockExcept(b, "blk-footnote", (r) => r.items.some((p) =>
            /[A-Za-zÀ-ɏ]{2}/.test(p.item.str) && !isMath(p) && (p.item.height || 0) >= dominant * 0.92));
          continue;
        }
        // Table: wide column gaps (cells) or special-font label columns. Spare
        // RUNNING PROSE — a justified body line stretches its inter-word spaces
        // wide enough to read as column gaps, but it averages ≥4 lowercase words
        // per line (a table cell has few). Without this, dense body paragraphs
        // and bulleted prose lists are wrongly skipped as tables.
        // …and count that average over the rows that CAN carry prose. A
        // paragraph broken by displayed equations spends whole rows on math
        // (relation symbols, big delimiters, sum limits, the equation tag),
        // which drove the per-row average below 4 and made the paragraph read
        // as a table even though every prose row was full running text (Shor
        // p17: 20 rows, lc=78, needed 80 — off by two words). Same rule as the
        // cell tally above: a displayed equation is not table structure.
        const proseRows = b.rows.filter((r) => !isDisplayMathRow(r)).length;
        const proseDense = lc >= proseRows * 4;
        const repeated = bodyRows.length <= 2 || cellRows >= Math.ceil(bodyRows.length * 0.3);
        // ...and only where the cell rows are no majority: a comparison
        // table whose block took two full lines of its note still has
        // seven cell rows in ten (the second run's diff, a private paper).
        const proseLined = fullProseRows >= Math.max(2, Math.ceil(bodyRows.length * 0.2)) && cellRows <= bodyRows.length * 0.5;
        if (globalThis.__fxDebug && (cells >= 3 || (spc >= 0.5 && cells >= 2))) (globalThis.__fxBlkStats ??= []).push({ lead: b.lead.slice(0, 48), rows: b.rows.length, proseRows, cells, cellRows, fullProseRows, spc: +spc.toFixed(2), lc, table: !proseDense && repeated && !proseLined });
        // (Nor a definition or a theorem: its italic set wide between formulas
        // leaves a cell's gap at every word. Italic words, and every row but the
        // last from margin to margin — R73, a private paper.)
        const words = b.items.filter((p) => /[a-zà-ÿ]{3,}/.test(p.item.str) && !isSpecial(p));
        const statement = lc >= 6 && words.length > 0 && b.items.some((p) => isMath(p) || (isSpecial(p) && !/[A-Za-z]{3}/.test(p.item.str))) && words.filter((p) => isItalic(p)).length >= words.length * 0.55 && (() => {
          const full = b.rows.filter((r) => r.items.some((p) => (p.item.height || 0) >= b.h * 0.9)).slice(0, -1);
          return full.length > 0 && full.every((r) => {
            const its = r.items.filter((p) => p.item.str.trim());
            return Math.min(...its.map((p) => p.item.transform[4])) <= regX0 + b.h && Math.max(...its.map((p) => p.item.transform[4] + (p.item.width ?? 0))) >= regX1 - b.h;
          });
        })();
        if ((cells >= 3 || (spc >= 0.5 && cells >= 2)) && !proseDense && repeated && !proseLined && !statement && !b.rows.some((r) => justifiedBullet(r.items))) {
          skipBlockSparing(b, "blk-table"); continue;
        }
        // Heading: short, not a sentence, label- / bold- / large-led.
        // (A bold run-in lead and one short sentence after it, "<Lead>. We
        // <verb> the following <noun>:", is a paragraph of one line: the lead
        // is the line pass's to keep, the sentence is prose — R73, a private paper.)
        const leadPlus = b.leadBold && b.rows.length <= 2 && (() => {
          const bi = b.items.filter((p) => p.item.str.trim());
          const k = bi.findIndex((p) => !isBold(p));
          return k > 0 && /[.:]$/.test(bi[k - 1].item.str.trim()) && bi.slice(k).every((p) => !isBold(p)) &&
            /^(?:We|This|These|Our|It|They|There|In|The)\s[^]*\s[a-z]{2,}\s[^]*[.:]$/.test(bi.slice(k).map((p) => p.item.str).join(" ").trim());
        })();
        // (Nor a section's one-line opening sentence, a name in another face in it —
        // alone, or under its heading.)
        const opening = (its) => {
          const bi = its.filter((p) => p.item.str.trim());
          if (!bi.length || lowerWords(bi) < 2) return false;
          const t = bi.map((p) => p.item.str).join(" ").trim();
          return /^(?:We|This|These|Our|Here|In this)\s[^]*\s[a-z]{2,}[^]*[a-z]\.$/.test(t) && !isBold(bi[0]) && !isBold(bi.at(-1)) && !isItalic(bi[0]);
        };
        if (b.rows.length <= 2 && lc <= 3 && !leadPlus &&
            (HEAD_LEAD.test(b.lead) || b.leadBold || b.h > dominant * 1.15)) {
          skipBlockExcept(b, "blk-heading", (r) => r === b.rows.at(-1) && opening(r.items));
          continue;
        }
        // Figure label / displayed equation: almost no prose, with a non-body
        // face, an off-body size, just a few glyphs, or symbol-dense text (a
        // displayed formula like "(regReq/authReq)·(¬(deregReq/deregAcpt))*"
        // is set in a body-sized text face — no font/size signal — but its
        // punctuation density is far above prose; processing it erases the
        // formula's box frame with masks). A short trailing prose line that is
        // an in-text reference ("…in Algorithm 1 in Appendix A.") has few
        // lowercase words but IS body — spare it (REF_PROSE).
        const blockText = b.items.map((p) => p.item.str).join("");
        const nonSpace = blockText.replace(/\s/g, "");
        const punct = nonSpace.length ? (nonSpace.match(/[^A-Za-z0-9À-ɏ]/g) || []).length / nonSpace.length : 0;
        if (isDisplayEquation(b)) { skipBlockSparing(b, "blk-eqn"); continue; }
        // A displayed equation set to the full measure (fleqn, or a wide
        // fraction) presents no centring signal, but its NUMBER does: a
        // trailing "(1)" in an item of its own, set apart from what precedes
        // it and hard against the region's right edge — the convention's own
        // statement — on a block of a few rows with scarcely a sentence's
        // words (R55, a physics paper's R_AA ratio: "(Yield per A + A
        // collision)" over "(Yield per p + p collision)", both emphasised).
        const taggedEq = b.rows.length <= 4 && lc <= b.rows.length * 2 && b.rows.some((r) => {
          const its = r.items.filter((p) => p.item.str.trim()).sort((p, q) => p.item.transform[4] - q.item.transform[4]);
          const last = its.at(-1);
          if (!last || !/^\(\s*(?:[A-Z][.-])?\d+(?:\.\d+)*[a-z]?\s*\)$/.test(last.item.str.trim())) return false;
          const prev = its.at(-2);
          const h = last.item.height || b.h || 8;
          const apart = !prev || last.item.transform[4] - (prev.item.transform[4] + (prev.item.width ?? 0)) >= h * 0.3;
          return apart && regX1 - (last.item.transform[4] + (last.item.width ?? 0)) <= Math.max(regW * 0.03, h);
        });
        if (taggedEq) { skipBlockSparing(b, "blk-eqn"); continue; }
        // ...unless the block is a word or two cut from a prose line and
        // sitting inline with the rest of it: a theorem statement's "Under"
        // split from "the KLPT … assumption" by a face change, a sentence's
        // "dix B." — each item has a prose row of another block on its
        // baseline within a line and a half (R63, a private paper). A
        // figure's label has no prose beside it.
        // ...or continues a word broken at the end of the prose row above
        // ("Appen-" / "dix B."), or is followed, at the pitch, by a prose
        // row opening lowercase (a theorem's "Under" at a line's end, "the
        // … assumption" under it).
        // Judged item by item: the block that holds the word may hold the
        // scripts of the formula beside it too, or the theorem's label that
        // the word follows, and those stay kept while the word goes to the
        // body.
        // Read from the page's LINE GROUPS, not this region's blocks: the
        // prose beside the word lies in another stream when its line also
        // carries the other column's text.
        const inlineItem = (p) => {
          const h = p.item.height || b.h || 8;
          const x0 = p.item.transform[4], x1 = x0 + (p.item.width ?? 0), y = p.item.transform[5];
          const t = p.item.str.trim();
          const own = new Set(b.items);
          return lines.some((ln) => {
            const its = ln.items.filter((z) => !own.has(z) && (!twoColumn || (z.item.transform[4] < centerX) === (x0 < centerX)));
            if (!its.length) return false;
            const dy = Math.max(...its.map((z) => z.item.transform[5])) - y; // + = that line above this item
            const rt = its.map((z) => z.item.str).join(" ").trim();
            const rx0 = Math.min(...its.map((z) => z.item.transform[4]));
            const rx1 = Math.max(...its.map((z) => z.item.transform[4] + (z.item.width ?? 0)));
            if (Math.abs(dy) <= h * 0.3) {
              if (lowerWords(its) < 3) return false;
              const gap = rx0 >= x1 ? rx0 - x1 : x0 - rx1;
              return gap <= h * 1.5;
            }
            // Two heights: a leading of 1.75 is common, and the broken
            // word's tail sat 1.77 heights under its head.
            if (dy > 0 && dy <= h * 2.0) return BROKEN.test(rt) && /^[a-zà-ÿ]/.test(t);
            if (dy < 0 && -dy <= h * 2.0) return /^[a-zà-ÿ]/.test(rt) && lowerWords(its) >= 3 && !/[.!?:]$/.test(t);
            return false;
          });
        };
        const inlineItems = b.items.length <= 3 ? b.items.filter((p) => /[A-Za-zÀ-ɏ]{2}/.test(p.item.str) && inlineItem(p)) : [];
        if (globalThis.__fxDebug && b.items.length <= 3 && lc < 2) (globalThis.__fxFigLabel ??= []).push({ page: pageNumber, lead: b.lead.slice(0, 30), n: b.items.length, inline: inlineItems.length, y: Math.round(b.items[0].item.transform[5]), x: Math.round(b.items[0].item.transform[4]) });
        if (lc < 2 && (spc >= 0.3 || offSize || b.items.length <= 3 || punct >= 0.15) && !REF_PROSE.test(b.lead)) {
          if (inlineItems.length < b.items.length) {
            for (const p of b.items) { if (!inlineItems.includes(p)) { skip.add(p.div); dbg(p.div, "blk-figlabel"); } }
            continue;
          }
          // every item is a prose line's: the block is body text
        }
        // Off-size block with little prose (footnotes, sub/superscript rows).
        if (offSize && lc < 4) { skipBlock(b, "blk-offsize"); continue; }

        // Body text → process. Strip a leading run-in heading if present.
        if (b.leadBold || HEAD_LEAD.test(b.lead)) skipLeadRun(b);
      }

      // A DISPLAYED EQUATION THE FONT TEST CANNOT SEE.
      //
      // `isDisplayEquation` and `isDisplayMathRow` both decide from the math
      // FACE, and on a great many papers the face is not there to read: PDF.js
      // resolves an equation's symbols to no font at all (the text layer draws
      // them in a generic substitute), so the math ratio of a row full of
      // mathematics reads as ZERO and the row is handed to the body filter.
      //
      // Each symbol is then rejected individually — "special-or-short", under
      // two characters or carrying no Latin letter — and the row looks handled.
      // The exception is the one kind of token LaTeX deliberately sets in
      // upright ROMAN: \exp, \cos, \min, \max, \log, \mod and the other
      // operator names are body-face text by construction, indistinguishable
      // from prose by any font test. So the operator name alone is processed,
      // and emphasis is painted inside a displayed equation — on one equation
      // and not the next, which is exactly what made the defect look arbitrary
      // when it was found by eye (R43).
      //
      // Classify the ROW by what it is made of instead. A row qualifies only
      // when all three hold: it carries a relation/operator glyph, it runs no
      // prose, and it is overwhelmingly built from items the body filter would
      // reject anyway. A prose line with inline math fails the prose test, so
      // "we apply exp(2πiac/q) here" is untouched; an equation row keeps its
      // operator names with the symbols they belong to.
      // Words no named quantity carries and every sentence does.
      const FUNCTION_WORD = /\b(?:the|of|and|or|to|in|is|are|be|for|with|by|as|that|we|an?|between|from|on|at|gives?|yields?|becomes?|holds?|implies|obtain|get|have|has|where|then|thus|hence|so|which|if|when|let|since|setting|using)\b/i;
      // A NAMED quantity's span: up to three words in the text face and no
      // function word among them (a two-word name, a three-word one); a
      // row of an equation whose words are all such names is built of
      // names, not of a sentence.
      // A name is a NOUN phrase: it carries no adverb on a verb. A word
      // made from an adjective with -ly (-ely, -tly, -lly, -sly: "closely",
      // "exactly", "locally", "previously") with another word after it in
      // the span is a verb phrase — "<adverb> <verb>" between a definition's
      // set-notation left side and its predicate, on a line that wrapped to
      // open on the formula, was read as an operand between math (R65, a
      // private paper). The -ly words a quantity's name does carry
      // ("weekly", "anomaly", "supply", "assembly") end otherwise.
      const ADVERB_LED = /\b[A-Za-z]{3,}[elst]ly\s+[a-z]/;
      // ...no MODAL or auxiliary verb ("<name> will <verb> …" after a
      // small-caps name, a row that wrapped to open on an inline set
      // formula), lowercase only — a capitalised one may be a name — and no
      // SENTENCE BREAK: a lowercase word, a full stop and a capital is one
      // sentence ending and the next one's subject (R66, a private paper).
      const AUXILIARY = /\b(?:can|cannot|could|may|might|must|shall|should|will|would|was|were|been|does|did)\b/;
      const SENTENCE_BREAK = /\b[a-z]{4,}[.;!?]\s+[A-Z]/;
      // ...and a name takes no OBJECT: one lowercase word in the third
      // person (-s, not -ss, -is, -us) whose next item opens a parenthesis
      // is a verb with its object — "<math subject> <verb>s (<operands>)",
      // an item of a condition list or a game's step (R66, two private
      // papers). A function applied in an equation is named by its stem or
      // a capitalised name, never a verb's -s form: across both corpora a
      // lowercase word before "(" otherwise belongs to two dozen equation
      // rows, a lone -s word otherwise to a score of them (plurals, an
      // -ous adjective naming a quantity), and this shape to the two prose
      // rows alone.
      // (The letter before the -s excludes i, s and u: R66 wrote "t-z",
      // which let -us through, and an -ous adjective naming a quantity
      // beside its index is just the word the next rule must not take.)
      const VERB_S = /^[a-z]{2,}[a-hj-rtv-z]s$/;
      const takesObject = (p, row) => {
        if (!row || !VERB_S.test(p.item.str.trim())) return false;
        const i = row.indexOf(p);
        return i >= 0 && /^\(/.test(row[i + 1]?.item.str.trim() ?? "");
      };
      // ...nor is it a PREDICATE: the same -s word standing between a
      // symbol, its subject, and the clause it governs — a function word
      // ("<symbol> <verb>s if <function>(…) = <constant>", a numbered
      // step of a proof) or a math-face symbol, its object ("<symbol>
      // <verb>s <symbol> =", a protocol step). Both shapes carry "=", so the
      // glyph operated them, and the R66 test above needs "(" right after
      // the verb (R67, two private papers). The symbol before it is what
      // makes it a verb: a count before a plural ("<n> <noun>s ×") has a
      // numeral there, but a numeral reads as a subscript too, so the
      // AFTER side decides — an operator glyph, a word or the row's end
      // follow a plural, and those stay names. Measured over both
      // corpora's traced rows: these three rows and one prose row
      // already released by its own function word, nothing else.
      const wordish = (p) => !isMath(p) && /[a-zà-ÿ]{3,}/.test(p.item.str);
      const predicate = (p, row) => {
        if (!row || !VERB_S.test(p.item.str.trim())) return false;
        const its = row.filter((q) => q.item.str.trim());
        const i = its.indexOf(p);
        const prev = its[i - 1], next = its[i + 1];
        if (i <= 0 || !next || wordish(prev)) return false;
        const nt = next.item.str.trim();
        return (/^[A-Za-z]+$/.test(nt) && FUNCTION_WORD.test(nt)) || (isMath(next) && /\p{L}/u.test(nt));
      };
      // ...and no POSSESSIVE determiner: a name carries no article, and
      // "their <noun phrase>" is the same determiner — an imperative step
      // line "<verb> <symbol> their <three-word noun> <symbol> =" read as
      // names around a glyph (R67, a private paper; the one traced row of
      // both corpora with such a word in a name span).
      const DETERMINER = /\b(?:their|its|our|his|her|my|your)\b/;
      const nameSpan = (p, row = null) => {
        const t = p.item.str.trim();
        return t.split(/\s+/).length <= 3 && !FUNCTION_WORD.test(t) && !ADVERB_LED.test(t) &&
          !AUXILIARY.test(t) && !SENTENCE_BREAK.test(t) && !DETERMINER.test(t) &&
          !takesObject(p, row) && !predicate(p, row);
      };
      for (const b of blocks) {
        for (const r of b.rows) {
          if (r.items.length < 3) continue;
          const rowText = r.items.map((p) => p.item.str).join("");
          // Space-joined for the WORD analysis below. Items carry no trailing
          // space, so joining them bare runs neighbouring symbols together —
          // "exp" and "brc", two separate items of equation (6.6), become the
          // six-letter "expbrc" and read as prose.
          const rowTrim = r.items.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
          // A trailing equation NUMBER — "(5.6)", "(12)", "(A.3)" — is the
          // typesetting convention's own statement that the row is a displayed
          // equation, and the strongest tell there is.
          // ...or a sub-equation's, "(7a)", "(7b)": the lettered tags of a
          // multi-line optimisation problem were no number to this test, so
          // its "max" and "s.t." rows read as prose and the operator words
          // were emphasised inside the equation (R62, a private paper).
          const numbered = /\((?:[A-Z][.-])?\d+(?:\.\d+)*[a-z]?\)\s*$/.test(rowTrim);
          // A numbered row must still look like mathematics rather than a
          // sentence that happens to end in a parenthesised number: nothing
          // long enough to be a word, and at most a couple of short ones.
          //
          // This is what lets a variable PRODUCT through. Equation (6.6) reads
          // "exp brc + kc + bd − c ( p − 1) . (6.6)" — `brc`, `kc` and `bd`
          // are variables written side by side, not words, but `proseWords`
          // counts `brc` as prose and disqualified the whole row, which is how
          // this equation kept its emphasis after (5.6) was fixed.
          const words = (rowTrim.match(/[a-zà-ÿ]{3,}/g) ?? []).filter((w) => !MATH_OP.test(w));
          const mathSignal = MATH_SIGNAL.test(rowText);
          // Cheap rejection BEFORE the per-item work below: a row running prose
          // that carries no equation number cannot qualify however it is built,
          // and that is nearly every row of nearly every page. The symbol tally
          // resolves a font per item, so hoisting it above this test would run
          // it over a whole document's body text to answer a question already
          // settled.
          const prose = proseWords(r);
          const eqBase = numbered && words.length <= 2;
          // An equation NUMBER, operators and several math-face items: a
          // displayed equation whatever words it carries — its named
          // quantities (\text{penalty\_factor}) are set in the text face,
          // their underscores drawn as rules, and read as prose.
          // Named quantities carry no FUNCTION words; a sentence that merely
          // ends in an equation reference ("… the absolute magnitude of the
          // integral (5.10)") always does.
          const numberedDisplay = numbered && /[=<>≤≥·×∑∏−+]/.test(rowText) &&
            !FUNCTION_WORD.test(rowTrim) &&
            r.items.filter((p) => isMath(p)).length >= 3;
          // An UNNUMBERED row of named quantities around an operator — the
          // parenthesised complement times a two-word name under an
          // objective's max, in a fraction set beyond its tag row's reach —
          // has prose words only
          // in name spans (nameSpan) and an operator glyph; with half its
          // items symbols it is an equation's row (R63, a private paper).
          // ...and the row OPENS on mathematics — a math item, a glyph, an
          // operator's name — not on a text span: "requires only O(…)" and
          // "(e.g., G := …" are a sentence's fragments beside their
          // formulas (R63's first gate, two private papers).
          // ...after a LABEL, when the row has one: a constraint written
          // "<label>: <name> = <math>" opens on its label, whose words may
          // well include a function word. The label is the first word-bearing
          // item and ends with a colon; only that one item is set aside, and
          // the row must still open on mathematics right after it (R64, a
          // private paper).
          // A label is shaped like one: it opens on a CAPITAL and is a
          // single clause. A body line that runs into a colon before an
          // inline formula — a sentence's tail opening lowercase ("… the
          // following:"), or one that holds a sentence break before the
          // colon — is no label, and five such lines were kept as equation
          // rows (R64's gate, four private papers and a public one).
          // ...and it is SHORT, and no one's sentence: at most five words
          // from its first lettered one to the colon, and no "we". A row's
          // label names a thing in a word or a few: the longest label the
          // two corpora hold runs five words, the longest on a kept
          // equation row four. The capitalised one-clause sentences that end
          // in a colon before a formula ran six to nine (a first-person
          // clause, a figure reference resumed by its verb), and a short
          // one says who acts ("Hence we get:") (R65).
          const wordy = (p) => !isMath(p) && /[a-zà-ÿ]{3,}/.test(p.item.str);
          const li = r.items.findIndex(wordy);
          const labelText = li >= 0 ? r.items[li].item.str.trim() : "";
          const labelWords = labelText.replace(/^[^A-Za-zÀ-ɏ]*/, "").split(/\s+/).filter(Boolean);
          const labelled = li >= 0 && li < r.items.length - 1 && labelText.endsWith(":") &&
            /^[^A-Za-zÀ-ɏ]*[A-ZÀ-Þ]/.test(labelText) && !/[.;!?]\s/.test(labelText) &&
            labelWords.length <= 5 && !/\bwe\b/i.test(labelText);
          const lead0 = r.items[labelled ? li + 1 : 0];
          // ...or, after a label only, on the constraint's NAME — "<label>:
          // <name> ≥ <math>" — when an operator or relation glyph follows the
          // name in the row: a label, a name and a relation are a
          // constraint's parts, not a sentence's (R64, a private paper).
          const namedLead = labelled && !!lead0 && wordy(lead0) && nameSpan(lead0, r.items) &&
            /[+=×·∑∫√∂−/≤≥≈]/.test(r.items.slice(li + 2).map((p) => p.item.str).join(""));
          const opensMath = !!lead0 && (isMath(lead0) || isSpecial(lead0) || !/[A-Za-zÀ-ɏ]/.test(lead0.item.str) || MATH_OP.test(lead0.item.str.trim()) || namedLead);
          // ...and the operator may be one the text layer cannot spell: TeX's
          // extension face draws a DISPLAYED sum under the code of a letter,
          // so a fraction's numerator row — a double sum over a named operand
          // alone — reads as two one-letter math items and a name, with no
          // glyph to find. Math-face items outnumbering the row's names stand
          // for the operator there (R64, a private paper).
          const names = r.items.filter((p, i) => wordy(p) && !(labelled && i === li));
          const operated = /[+=×·∑∫√∂−/≤≥≈]/.test(rowText) || r.items.filter((p) => isMath(p)).length > names.length;
          // (A SENTENCE's row is neither: its words carry the sentence's own
          // punctuation — a comma between two words, a period before the next
          // capital — or there are more than three of them. On a text layer
          // set an item a word, "<N> <noun> × <N> <noun> × <N> <noun> …" in
          // running text and "…, <noun>), H ∈ … . After <noun>" read as rows
          // of named quantities: two paragraph lines kept, a private paper.)
          const sentencey = names.length > 3 || names.some((p) => /[a-zà-ÿ],\s+[a-zà-ÿ]|^[.,;]\s+\S|[.;]\s+[A-ZÀ-Ý]|[a-zà-ÿ]{2}-$/.test(p.item.str.trim()));
          const allNamed = prose > 0 && opensMath && operated && !sentencey && names.every((p) => nameSpan(p, r.items));
          // ...or the row opens on a NAME and compares it: a constraint
          // "<Name>(N) ≤ <target name>" under an objective (a public paper,
          // ICML layout — two such rows emphasised inside equation (2)). An
          // inequality or membership glyph, which no sentence carries, a few
          // name spans and not one function word.
          // (Not a paragraph's own justified line: one flush with the prose
          // rows right above and below it at both edges is running text that
          // holds an inline set definition — two words and "T = { … ≤ … },"
          // were kept mid-paragraph. A display is indented, centred or short.)
          const flushInProse = (() => {
            const i = b.rows.indexOf(r), up = b.rows[i - 1], dn = b.rows[i + 1];
            if (!up || !dn) return false;
            const ext = (row) => {
              const xs = row.items.filter((p) => p.item.str.trim());
              return [Math.min(...xs.map((p) => p.item.transform[4])), Math.max(...xs.map((p) => p.item.transform[4] + (p.item.width ?? 0)))];
            };
            const [u0, u1] = ext(up), [c0, c1] = ext(r), [d0] = ext(dn), h = r.items[0].item.height || 8;
            return proseWords(up) >= 4 && proseWords(dn) >= 3 && Math.abs(u0 - c0) < 2 && Math.abs(d0 - c0) < 2 && Math.abs(u1 - c1) < h;
          })();
          const relNamed = prose > 0 && !sentencey && !flushInProse && /[≤≥≈∈≠]/.test(rowText) && names.length > 0 && names.length <= 3 &&
            names.every((p) => nameSpan(p, r.items)) && !FUNCTION_WORD.test(rowTrim);
          // (A row with a SENTENCE BOUNDARY in it — a closing bracket, a period,
          // then a bracketed or capitalised word — is text whatever its "="
          // says, unless a math-face item stands on it.)
          if (/[a-zà-ÿ0-9)\]]\.\s+(?:\(\d+\)\s*)?[\[(A-ZÀ-Ý][A-Za-zÀ-ÿ]{2}/.test(rowTrim) && !r.items.some((p) => isMath(p) && /[A-Za-zÀ-ɏ=<>≤≥∈∑∫]/.test(p.item.str))) continue; // (a bullet is set in a symbol face)
          if (prose > 0 && !eqBase && !numberedDisplay && !allNamed && !relNamed) continue;
          // (A row that ends on a word broken at the line's end is a sentence's, whatever stands in it: a lead, two words, a symbol set equal to a number, and the first half of a word.)
          if (/[a-zà-ÿ]{2}-$/.test(rowTrim) || r.items.some((p) => !isMath(p) && /[a-zà-ÿ]{2}-$/.test(p.item.str.trim()) && p.item.transform[4] + (p.item.width ?? 0) >= Math.max(...r.items.map((q) => q.item.transform[4] + (q.item.width ?? 0))) - 1)) continue;
          let symbolish = 0;
          for (const p of r.items) {
            const t = p.item.str.trim();
            if (!t || t.length < 2 || !/[A-Za-zÀ-ɏ]/.test(t) || isMath(p) || isSpecial(p)) symbolish++;
          }
          // (Nor is a line that goes on in six words or more after an inline
          // formula, "q(z|x). Examples: <Name>, <Name>, …": capitalised, they
          // are no prose words, and eight glyphs outnumbered their one item.)
          if (r.items.some((p) => !isMath(p) && !isSpecial(p) && (p.item.str.match(/[A-Za-zÀ-ɏ]{4,}/g) ?? []).length >= 6)) continue;
          const ratio = symbolish / r.items.length;
          // The word-length veto exists to keep a SENTENCE that merely ends in
          // a parenthesised number from reading as an equation, and it does
          // that by assuming nothing five letters long belongs in one. Papers
          // disagree. A displayed equation may bound an operator by a ROMAN
          // multi-word identifier — `\max` or `\min` applied to a `\mathrm`
          // name of two or three words — which is ordinary notation, not
          // prose; when any one of those words reaches five letters the whole
          // row was disqualified and kept its emphasis. Found on a private
          // paper, and only once eqkeep stopped splicing two columns into one
          // row (R45).
          //
          // So a long word is forgiven when the row carries a relation glyph
          // AND is still mostly symbols. Both are needed: a relation such as
          // `≤`/`∈`/`∀` is what no English sentence has, and the ratio is what
          // keeps a prose line with one inline relation from qualifying.
          // ...or when the words are the equation's own NAMED quantities: a
          // normalised score defined as a fraction of score differences reads
          // "<name> <subscript> = . (5)" on its tag row — two of five items are
          // words, one of them five letters long, and all three rows of the
          // fraction kept their emphasis (a public paper, AAAI layout). Name
          // spans only (nameSpan: no function word, no verb), a relation, and
          // still half symbols.
          const eqNumbered = eqBase &&
            (!words.some((w) => w.length >= 5) || (mathSignal && ratio >= 0.7) ||
              (mathSignal && ratio >= 0.5 && names.length > 0 && names.every((p) => nameSpan(p, r.items))));
          const namedRow = (allNamed || relNamed) && ratio >= 0.5;
          if (prose > 0 && !eqNumbered && !numberedDisplay && !namedRow) continue;
          // For an UNNUMBERED row MATH_SIGNAL is the clearest tell, but it
          // lists relations and carries neither the `+` nor the `∣` that
          // equation (5.6) is built from — so a row with no signal at all has
          // to be almost entirely symbols before it qualifies.
          // Named quantities in an equation are set in the TEXT face (\text{},
          // \mathrm{}): "U_BS ← NRCell_ID || Expiry_Timestamp" is two-thirds
          // symbols by item count and was emphasized as prose. A relation, a
          // math-face item and not one prose word is an equation at any ratio
          // above a half.
          const namedEquation = mathSignal && prose === 0 && ratio >= 0.5 && r.items.some((p) => isMath(p));
          if (!(eqNumbered || numberedDisplay || namedEquation || namedRow || ratio >= 0.85 || ((mathSignal || numbered) && ratio >= 0.7))) continue;
          for (const p of r.items) {
            if (skip.has(p.div)) continue;
            skip.add(p.div);
            dbg(p.div, "row-eqn");
          }
          // A fraction straddles its tag's row: the numerator and denominator
          // sit a half-pitch above and below the "R_AA(p_T) = … (1)" row,
          // unnumbered themselves, and read as prose when they carry text
          // ("(Yield per A + A collision)", R55, a physics paper). A row
          // directly beside a NUMBERED equation row belongs to the equation
          // when it is built like one — an operator, a relation or a
          // math-face item — with at most two words and no sentence's shape
          // (the paragraph's "where x is the …" above an equation opens with
          // a lowercase word in the text face, and keeps its emphasis).
          if (eqNumbered || numberedDisplay) {
            // Every LINE of the page within a pitch and a third, over the
            // tag row's own x-span: a fraction's limits and subscripts make
            // rows of their own between the tag's row and the numerator, and
            // a wide equation's parts fall to different regions' blocks.
            const [rx0, rx1] = rowSpan(r);
            const rh = Math.max(r.h || 0, 8);
            const near = lines.filter((n) => n.items !== r.items && Math.abs(n.y - r.y) <= Math.max(rh, n.h || 0) * 1.3);
            for (const n of near) {
              const nItems = n.items.filter((p) => p.item.str.trim() && p.item.transform[4] >= rx0 - rh * 2 && p.item.transform[4] <= rx1 + rh * 2);
              if (!nItems.length) continue;
              const nText = nItems.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
              // Words: whole lowercase words of body-size text-face items —
              // not the "ield" of "Yield", not a subscript's "coll".
              const nBody = nItems.filter((p) => (p.item.height || rh) >= rh * 0.8 && !isMath(p)).map((p) => p.item.str).join(" ");
              const nWords = (nBody.match(/(?:^|[^A-Za-zÀ-ÿ])([a-zà-ÿ]{3,})(?![A-Za-zÀ-ÿ])/g) ?? []).map((w) => w.replace(/^[^a-zà-ÿ]/, "")).filter((w) => !MATH_OP.test(w));
              const built = nItems.some((p) => isMath(p)) || MATH_SIGNAL.test(nText) || /[+=×·∑∫√∂−/]/.test(nText);
              // ...or its words are all NAMED quantities' (a parenthesised
              // complement times a two-word name under an objective's max,
              // R62's visual step on a private paper): three words, none a
              // function word.
              const named = nItems.filter((p) => !isMath(p) && /[a-zà-ÿ]{3,}/.test(p.item.str)).every((p) => nameSpan(p, nItems));
              if (!built || (nWords.length > 2 && !named) || /[.;:!?]\s+[a-zà-ÿ]/.test(nText)) continue;
              // ...and an equation's row never ENDS on a sentence's phrase: a
              // body line carrying an inline "d(H, H)" and then ", which is
              // written as" — the lead-in to this very display — counted two
              // words of three letters and passed (R64, a public paper). The
              // last word-bearing text-face item running three lowercase
              // words, a function word among them, is prose. Whole LOWERCASE
              // words of two letters or more only: a capital "A" is a
              // variable, not the article FUNCTION_WORD (case-blind) takes.
              const tail = nItems.findLast((p) => !isMath(p) && /[A-Za-zÀ-ÿ]{2}/.test(p.item.str));
              const tailWords = tail ? tail.item.str.match(/(?<![A-Za-zÀ-ÿ])[a-zà-ÿ]{2,}(?![A-Za-zÀ-ÿ])/g) ?? [] : [];
              if (tailWords.length >= 3 && tailWords.some((w) => FUNCTION_WORD.test(w))) continue;
              // A row opening lowercase is a sentence's ("where x is …") —
              // unless the word is an operator's name (a "max" over its
              // objective).
              // ...or a named quantity's, in a row of nothing but names
              // around an operator: the fraction's numerator, "<name> − <name>".
              const namesOnly = named && /[+=×·∑∫√∂−/]/.test(nText);
              if (/^[a-zà-ÿ]/.test(nText) && nItems[0] && !isMath(nItems[0]) && !MATH_OP.test(nItems[0].item.str.trim()) && !namesOnly) continue;
              for (const p of nItems) { if (!skip.has(p.div)) { skip.add(p.div); dbg(p.div, "row-eqn"); } }
            }
          }
        }
      }
    }

    // Confirmed table rows (skipped via cells / aligned starts) — collected for
    // the region pass, which fills each table's bounding box so interior rows
    // and multi-line-cell tails that defeat every per-row test still stay on
    // the canvas. Declared here so both aligned passes and the line pass below
    // can contribute.
    const tableLines = [];
    const bandExtent = (band, ln) => ({
      y: ln.y, h: ln.h,
      x0: Math.min(...band.map((p) => p.item.transform[4])),
      x1: Math.max(...band.map((p) => p.item.transform[4] + (p.item.width ?? 0))),
    });

    // Ruled-GRID tables (Proteus Tables 5/6): columns are separated by RULES,
    // not wide whitespace — no inter-item gap reaches the 1.4×h the gap passes
    // need, and wordy description cells veto blk-table (proseDense). Their
    // unmistakable signature: interior items (cells) START at the same x on
    // row after row. Justified prose is typically ONE item per line, and when
    // PDF.js does split a line the split x wanders — 4+ nearby rows sharing an
    // interior start-x do not happen in prose. Bibliographies and numbered
    // lists have exactly ONE interior column (marker + text), so a SEED row
    // must offer ≥2 interior starts; a run dominated by long-prose rows is
    // rejected outright.
    const skipAlignedStarts = (rows) => {
      if (rows.length < 4) return;
      const sorted = rows.slice().sort((a, b) => b.y - a.y); // top → bottom
      const startsOf = (r) => {
        // A multi-line derivation aligns its relation symbol at one x on row
        // after row — an aligned interior start that is math, not a column.
        if (isDisplayMathRow(r)) return [];
        // A SEQUENCE written inline — "x1 x2 x3 x4 x5", "y y y y y" — is set
        // as one one-character item per letter and subscript at an even
        // pitch, so its starts coincide from line to line of a paragraph by
        // the pitch alone. A one-character item flanked on BOTH sides by
        // one-character items is such a sequence's interior, not a cell: its
        // start is not offered. A row's outermost one-character cells are
        // never flanked on both sides, so a table of ●/○ or digit cells keeps
        // its edge columns (R64, a public USENIX paper).
        const one = (k) => r.items[k]?.item.str.trim().length === 1;
        const xs = [];
        for (let k = 1; k < r.items.length; k++) {
          const prev = r.items[k - 1].item;
          const x = r.items[k].item.transform[4];
          if (one(k) && one(k - 1) && one(k + 1)) continue;
          if (x - (prev.transform[4] + (prev.width ?? 0)) >= 1) xs.push(x);
        }
        return xs;
      };
      const all = sorted.map(startsOf);
      // A row of SUB/SUPERSCRIPTS — under four fifths of the rows beside it —
      // is its neighbours' mathematics, not a table's row: the script rows
      // of three prose lines' inline equations, whose "=" fell at one x,
      // padded the run to a table's length and the paragraph was kept
      // (R63, a public USENIX paper). Relative to the neighbours, so a
      // small-set table keeps all its rows.
      for (let i = 0; i < sorted.length; i++) {
        const nb = Math.max(sorted[i - 1]?.h || 0, sorted[i + 1]?.h || 0);
        if (nb > 0 && sorted[i].h < nb * 0.8) all[i] = [];
      }
      // A bullet/numbered LIST also aligns its text column: veto runs whose
      // rows mostly open with a bare marker item ("•", "1.", "[13]", "(a)").
      const MARKER = /^(?:[•‣▪◦*–—-]|\(?\[?\d{1,3}\]?[.):]?|\(?[a-z]\))$/;
      for (let i = 0; i < sorted.length; i++) {
        if (!all[i].length) continue; // seed: at least one interior cell start
        const seedLead = sorted[i].items[0]?.item.str.trim() || "";
        if (HEAD_LEAD.test(seedLead) || MARKER.test(seedLead) || isCaptionLead(seedLead) || REF_PROSE.test(seedLead)) continue;
        // 2-column tables offer a single interior start, so the seed accepts
        // one — but then the run must be LONGER (5 rows) to compensate.
        const need = all[i].length >= 2 ? 4 : 5;
        let last = i;
        const matched = [i];
        for (let j = i + 1; j < sorted.length; j++) {
          if (sorted[j - 1].y - sorted[j].y > Math.max(sorted[j].h, sorted[j - 1].h, 8) * 2.5) break; // vertical gap — table ended
          if (j - last > 2) break; // two non-matching rows in a row — run over
          const rowLead = sorted[j].items[0]?.item.str.trim() || "";
          if (HEAD_LEAD.test(rowLead) || MARKER.test(rowLead) || isCaptionLead(rowLead) || REF_PROSE.test(rowLead)) break;
          if (all[j].some((x) => all[i].some((x0) => Math.abs(x - x0) <= 1.2))) {
            matched.push(j);
            last = j;
          }
        }
        if (matched.length < need) continue;
        // Long-prose rows must not dominate: aligned interior starts across a
        // paragraph would mean 4+ lines split at one x — not seen in prose,
        // but this guard keeps a pathological case from erasing a paragraph.
        // ...a row of four lowercase words with a math-face item or a
        // relation in it is a prose line with an inline equation, whose "="
        // fell at one x on three lines of one paragraph (R63, a public
        // USENIX paper); a table's cell carries no relation.
        const proseRows = matched.filter((k) => {
          const lw = lowerWords(sorted[k].items);
          const rel = MATH_SIGNAL.test(sorted[k].items.map((p) => p.item.str).join(""));
          return lw >= 6 || (lw >= 3 && (rel || sorted[k].items.some((p) => isMath(p)))) || (lw >= 2 && rel);
        }).length;
        if (proseRows > matched.length * 0.34) continue;
        const markerRows = matched.filter((k) => MARKER.test(sorted[k].items[0].item.str.trim())).length;
        if (markerRows >= matched.length * 0.5) continue;
        if (globalThis.__fxDebug) (globalThis.__fxStarts ??= []).push({ seed: sorted[i].items.map((p) => p.item.str).join(" ").slice(0, 48), starts: all[i].map((x) => Math.round(x)), n: matched.length, rows: matched.map((k) => sorted[k].items.map((p) => p.item.str).join("").slice(0, 40)) });
        for (const k of matched) {
          for (const p of sorted[k].items) { skip.add(p.div); dbg(p.div, "table-starts"); }
          tableLines.push(bandExtent(sorted[k].items, sorted[k]));
        }
        i = last;
      }
    };

    // Prose-cell tables (see skipAlignedTable): detected per stream, across
    // block boundaries. ALSO run over the unsplit lines — a table row whose
    // cell protrudes past the page centre is assigned to the full stream while
    // its neighbours go to left/right, hiding the table from every stream; the
    // whole-line pass sees them adjacent again (the gutter is excluded from
    // band candidates and the skip is segment-bounded, so merged two-column
    // body baselines are never swept).
    for (const region of regions) {
      skipAlignedTable(region, null, gutterX);
      skipAlignedStarts(region);
    }
    if (twoColumn) skipAlignedTable(lines, centerX);

    // Figure-body sweep (F26). The figure sits ABOVE its caption, and its
    // interior can hold BODY-SIZED, plain-faced labels with no row structure
    // ("Context Encoder", "all traffic") that no other rule touches. The
    // block-level absorption can't cross streams (a full-width figure's
    // caption lives in the full stream, its labels in the column streams),
    // so sweep by GEOMETRY: everything between a caption line and the
    // nearest running-prose (or caption) line above it, in the caption's
    // column, is figure content. A paragraph's short tail lines directly
    // under the prose bound are absorbed into the paragraph first, so they
    // keep their processing.
    // The page's BODY face: the font carrying the most characters. The
    // figure sweep's prose bound and the run-in heading's end both read it.
    const faceChars = new Map();
    for (const ln of lines) for (const p of ln.items) faceChars.set(p.item.fontName, (faceChars.get(p.item.fontName) || 0) + p.item.str.length);
    const bodyFace = [...faceChars].sort((a, b) => b[1] - a[1])[0]?.[0];
    {
      const lineX = (its) => {
        let x0 = Infinity;
        let x1 = -Infinity;
        for (const p of its) {
          const x = p.item.transform[4];
          x0 = Math.min(x0, x);
          x1 = Math.max(x1, x + (p.item.width ?? 0));
        }
        return [x0, x1];
      };
      const ordered = lines.slice().sort((a, b) => b.y - a.y); // top → bottom
      for (let ci = 0; ci < ordered.length; ci++) {
        const cap = ordered[ci];
        // A line group can merge the caption with the OTHER column's text on
        // the same baseline — test each column start's segment, like the
        // caption pass does.
        const capIts = cap.items;
        const starts2 = [0];
        if (twoColumn) {
          const r = capIts.findIndex((p) => p.item.transform[4] >= centerX);
          if (r > 0) starts2.push(r);
        }
        // BOTH column segments can be captions (a left-column "Figure N:" and
        // a right-column "Figure M:" on the same merged baseline) — anchor
        // each, or the second figure never gets a region.
        const segs = [];
        for (const a of starts2) {
          const end = a === 0 && starts2.length > 1 ? starts2[1] : capIts.length;
          const s2 = capIts.slice(a, end);
          const t2 = s2.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
          if (/^(?:Fig(?:ure)?\.?|FIG\.?|FIGURE)\s*(?:\d|[A-Z]\.?\d)/.test(t2) && isCaptionLead(t2)) segs.push(s2);
        }
        for (const seg of segs) {
        const [cx0, cx1] = lineX(seg);
        const crosses = !twoColumn || (cx0 < centerX - 10 && cx1 > centerX + 10);
        const colX0 = crosses ? vx0 : cx0 < centerX ? vx0 : centerX;
        const colX1 = crosses ? vx0 + pageW : cx0 < centerX ? centerX : vx0 + pageW;
        const colW = colX1 - colX0;
        const inColOf = (ln) =>
          ln.items.filter((p) => {
            const x = p.item.transform[4];
            return x + (p.item.width ?? 0) > colX0 + 2 && x < colX1 - 2;
          });
        // The column's MEASURE, from its own lines: a running-prose line
        // fills it. Against the column's width it was blind on a
        // single-column page — the measure is 65% of a letter page on the
        // NeurIPS/ICLR templates, under the 72% a prose line had to reach —
        // so no prose bound was ever found there and the sweeps ran to the
        // page's edge (R55: a submission's body swept whole as a figure).
        let measureW = 0;
        for (const ln of ordered) {
          const ic = inColOf(ln);
          if (!ic.length) continue;
          const [a0, a1] = lineX(ic);
          if (a1 - a0 > measureW) measureW = a1 - a0;
        }
        const proseWidth = Math.min(colW, measureW || colW) * 0.72;
        // ...and its left edge, from the lines that fill it: a paragraph's
        // lines start there (its first line an indent in). A line that starts
        // well inside — a chart's title set over its plot, centred or near
        // it — is figure text however many words it holds: taken for the
        // prose bound, it stayed the bound and was emphasised over its figure
        // (R58). Two ems is past any paragraph indent.
        // The edge is the most common start of those lines, and only of lines
        // that start inside the column: an item crossing the gutter from the
        // other column put the right column's edge a column too far left, no
        // paragraph line reached it, and whole columns were swept as figures.
        const starts = new Map();
        for (const ln of ordered) {
          const ic = inColOf(ln);
          if (!ic.length) continue;
          const [a0, a1] = lineX(ic);
          if (a1 - a0 < proseWidth || a0 < colX0 - 2) continue;
          const k = Math.round(a0);
          starts.set(k, (starts.get(k) || 0) + 1);
        }
        let measureX0 = Infinity, startN = 0;
        for (const [k, n] of starts) if (n > startN || (n === startN && k < measureX0)) { startN = n; measureX0 = k; }
        const startsAtMargin = (lx0) => measureX0 === Infinity || lx0 - measureX0 <= dominant * 2;
        // ...unless the line is in a PARAGRAPH: an indented abstract on a title
        // page starts two or three ems in on every line, and taking its lines
        // for figure text swept the title block as a figure (the first version
        // of this). A paragraph line has a prose line beside it, within the
        // leading; a chart's title has its plot above and the caption below,
        // and the caption does not count.
        const proseLike = (k) => {
          if (k < 0 || k >= ordered.length || k === ci) return false;
          const ic = inColOf(ordered[k]);
          if (!ic.length) return null; // the other column: look further
          const [b0, b1] = lineX(ic);
          const tt = ic.map((p) => p.item.str).join(" ").trim();
          if (isCaptionLead(tt)) return false;
          return lowerWords(ic) >= 4 && b1 - b0 >= proseWidth * 0.6;
        };
        const inParagraph = (j) => {
          const h = Math.max(ordered[j].h || 0, 8);
          for (const dir of [-1, 1]) {
            for (let k = j + dir, n = 0; n < 4 && k >= 0 && k < ordered.length; k += dir, n++) {
              const r = proseLike(k);
              if (r === null) continue;
              if (Math.abs(ordered[k].y - ordered[j].y) > h * 1.7) break;
              if (r) return true;
              break;
            }
          }
          return false;
        };
        // Nearest prose/caption line above the caption in this column. A
        // SUBFIGURE caption block — "(a) …" leads plus their WRAP rows
        // (side-by-side subcaptions join into wide, wordy lines) — is figure
        // content, NOT a prose bound: accepting it cut the region short and
        // left subcaptions and the axis titles above them processed. A row
        // belongs to such a block when a tight chain of rows above it leads
        // to a "(a) "-marker row that is either narrower than the region or
        // gap-split (side-by-side segments) — an in-prose "(a)" enumeration
        // line fills the column solid and never qualifies.
        const SUBCAP = /^\((?:[a-z]{1,2}|[ivx]{1,4})\)\s/;
        const inSubcapBlock = (j) => {
          for (let k = j; k >= 0; k--) {
            const inC = inColOf(ordered[k]);
            if (!inC.length) return false;
            const tt = inC.map((p) => p.item.str).join(" ").trim();
            if (SUBCAP.test(tt)) {
              const [sx0v, sx1v] = lineX(inC);
              let gapMax = 0;
              for (let m = 1; m < inC.length; m++) {
                const prev = inC[m - 1].item;
                gapMax = Math.max(gapMax, inC[m].item.transform[4] - (prev.transform[4] + (prev.width ?? 0)));
              }
              const h2 = Math.max(ordered[k].h || 0, 8);
              return sx1v - sx0v < colW * 0.9 || gapMax >= h2 * 3;
            }
            if (k > 0) {
              const h2 = Math.max(ordered[k].h || 0, 8);
              if (ordered[k - 1].y - ordered[k].y > h2 * 1.7) return false;
            }
          }
          return false;
        };
        let boundIdx = -1;
        for (let j = ci - 1; j >= 0; j--) {
          const inCol = inColOf(ordered[j]);
          if (!inCol.length) continue;
          const [lx0, lx1] = lineX(inCol);
          const t = inCol.map((p) => p.item.str).join(" ").trim();
          if (inSubcapBlock(j)) continue; // subcaption lead or its wrap rows
          const capAbove = /^(?:Fig(?:ure)?\.?|FIG\.?|FIGURE|Tab(?:le)?\.?|TAB\.?|TABLE)\s*(?:\d|[IVXLCDM]+\b|[A-Z]\.?\d)/.test(t) && isCaptionLead(t);
          // ...set at the body's size, or in its face: a framed prompt
          // listing's closing note, three wordy lines in a serif face at
          // 0.84 of the sans body, bounded the sweep a line over its
          // caption, and the listing above the note was emphasised while
          // the twin listing in the other column, with no prose over it,
          // was kept whole (R62, a private paper). Body prose is set in the
          // body's face; a figure's text is not, and smaller.
          const hIn = Math.max(...inCol.map((p) => p.item.height || 0));
          const bodyText = hIn >= dominant * 0.92 || inCol.some((p) => p.item.fontName === bodyFace);
          const prose = lowerWords(inCol) >= 4 && lx1 - lx0 >= proseWidth && (startsAtMargin(lx0) || inParagraph(j)) && bodyText;
          if (capAbove || prose) { boundIdx = j; break; }
        }
        // Absorb the bound paragraph's short continuation lines downward.
        let topY = boundIdx >= 0 ? ordered[boundIdx].y : Infinity;
        if (boundIdx >= 0) {
          let prevCol = inColOf(ordered[boundIdx]);
          const hBound = Math.max(ordered[boundIdx].h || 0, 8);
          for (let j = boundIdx + 1; j < ci; j++) {
            const inCol = inColOf(ordered[j]);
            if (!inCol.length) continue;
            // A sub-height row between the paragraph's lines — the
            // subscripts of an inline equation — neither ends the flow nor
            // moves the pitch (R63, a public USENIX paper's last line).
            if ((ordered[j].h || 0) < hBound * 0.75) continue;
            const h = Math.max(ordered[j].h || 0, 8);
            // (...but not where a list opens a gap below its lead-in: "(i)" and
            // its item's first line, in the body's face and size and out to
            // the measure, stood over a figure and was swept as its label — R73.)
            const listLine = topY - ordered[j].y <= h * 2.4 && /^\(?(?:[ivx]{1,4}|[a-z]|\d{1,2})[.)]$/.test(inCol[0].item.str.trim()) &&
              lowerWords(inCol) >= 4 && lineX(inCol)[1] >= lineX(inColOf(ordered[boundIdx]))[0] + Math.min(colW, measureW || colW) * 0.9 && (ordered[j].h || 0) >= dominant * 0.95;
            if (topY - ordered[j].y > h * 1.7 && !listLine) break; // leading gap — figure begins
            if (lowerWords(inCol) < 2) {
              // A paragraph's one-word last line under the bound, at its
              // pitch: the paragraph's when it opens lowercase or the line
              // over it runs on. It ended the flow before it was taken in,
              // and was swept as the figure's body (R62, a private paper).
              // ...and carries a lowercase word of its own: a parameter
              // list's first item under a paragraph that ran on (a date, a
              // place name) is the figure's (R62's visual step).
              const tt = inCol.map((p) => p.item.str).join(" ").trim();
              if ((/^[a-zà-ÿ]/.test(tt) || (runsOn(prevCol) && lowerWords(inCol) >= 1)) && !isCaptionLead(tt)) topY = ordered[j].y;
              break; // not prose flow
            }
            topY = ordered[j].y;
            prevCol = inCol;
          }
        }
        // A wrapped in-text reference at a line's head — "… is shown in ⏎
        // Fig.4(a). The …", the label set bold by the paper's own
        // markup, so the running-prose guard sees no lowercase word after it
        // — is not a caption when the prose line directly above it, at the
        // body's pitch, runs on (ends dangling or on a broken word): no
        // caption opens under an unfinished sentence (R55), as the caption
        // pass's own lead guard holds. Without this the one short line under
        // such a lead was swept as the figure's body (R61, a private paper).
        let ka = ci - 1;
        while (ka >= 0 && !inColOf(ordered[ka]).length) ka--;
        // ...and, as the caption pass's guard has it, under a prose line of
        // the lead's own face and size at the body's pitch, however that
        // line ends: "… does not succeed (see" ran on by no word the guard
        // knew, the pass took "Figure 5(b)). This signifies …" under it for
        // a caption with no room above, and swept the paragraph's last line
        // below as the figure (R62, ACM acmart (full) p9). The two passes
        // now agree on what is not a caption.
        if (ka >= 0) {
          const aboveCol = inColOf(ordered[ka]);
          const pitchAbove = ordered[ka].y - cap.y;
          const aboveH = Math.max(...aboveCol.map((p) => p.item.height || 0)) || ordered[ka].h || 0;
          const capH = Math.max(...seg.map((p) => p.item.height || 0)) || cap.h || 0;
          // A wrapped reference is BODY text: its line is body-sized, and
          // the line above it is not a sub-caption. A figure's "(a) …"
          // sub-captions at the caption's own small size, a pitch over the
          // caption in its face, are figure content, and read as prose
          // over a wrapped reference they cost the figure its region and
          // the sub-captions their keep (a private paper, found by the
          // R62 gate's skip-reason diff).
          const sameFaceAbove = aboveCol.some((p) => p.item.fontName === seg[0].item.fontName) && Math.abs(aboveH - capH) <= capH * 0.2 &&
            capH >= dominant * 0.92 && aboveH >= dominant * 0.92 && !SUBCAP.test(lineText(aboveCol));
          const proseAbove = lowerWords(aboveCol) >= 3 || /,\s*$/.test(lineText(aboveCol)) || runsOn(aboveCol);
          if (pitchAbove > 0 && pitchAbove <= Math.max(aboveH, capH, dominant) * 1.5 &&
              proseAbove && (sameFaceAbove || runsOn(aboveCol))) {
            if (globalThis.__fxDebug) (globalThis.__fxFig ??= []).push({ page: globalThis.__fxCurPage, cap: (seg[0]?.item.str || "").slice(0, 28), capY: Math.round(cap.y), wrapped: true });
            continue;
          }
        }
        if (globalThis.__fxDebug) {
          (globalThis.__fxFig ??= []).push({
            page: globalThis.__fxCurPage,
            cap: (seg[0]?.item.str || "").slice(0, 28),
            capY: Math.round(cap.y),
            topY: topY === Infinity ? "inf" : Math.round(topY),
            col: [Math.round(colX0), Math.round(colX1)],
          });
        }
        if (topY !== Infinity && topY - cap.y > pageH * 0.65) continue; // implausible — abort
        // ...or heads its column, nothing over it but the running head: the
        // same convention, at the top of a page.
        const headsColumn = topY === Infinity &&
          !ordered.slice(0, ci).some((ln) => inColOf(ln).length && ln.y - cap.y > dominant * 2.5 && ln.y < vy0 + pageH * 0.92);
        if ((topY !== Infinity && topY - cap.y < dominant * 2) || headsColumn) {
          // No room for a figure above: prose sits right over the caption,
          // so the figure, if any, is BELOW it — captions over figures are
          // the convention of economics working papers (NBER), and the
          // legend ("Sun-Abraham", "Borusyak et al.") and axis titles ("Chat
          // Date") under such a caption were emphasised as body (R55). Sweep
          // down from the caption over lines that are not running prose,
          // and stop at the first prose line (the figure's "Notes: …", the
          // body), caption or heading. A caption with prose right under it
          // sweeps nothing.
          let lastY = cap.y;
          const swept = [];
          for (let j = ci + 1; j < ordered.length; j++) {
            const ln = ordered[j];
            const inCol = inColOf(ln);
            if (!inCol.length) continue;
            const t = inCol.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
            const [lx0, lx1] = lineX(inCol);
            // A label-led line here is a PANEL title ("A. Resolutions Per
            // Hour"), figure content; a section heading under a caption has
            // the body's prose right after it, which ends the sweep.
            if (isCaptionLead(t)) break;
            if (lowerWords(inCol) >= 4 && lx1 - lx0 >= proseWidth) break;
            if (lastY - ln.y > pageH * 0.3 || cap.y - ln.y > pageH * 0.65) break; // a gap no one figure spans
            swept.push(...inCol);
            lastY = ln.y;
          }
          for (const p of swept) { skip.add(p.div); dbg(p.div, "fig-body"); }
          continue;
        }
        for (let j = 0; j < ci; j++) {
          const ln = ordered[j];
          if (ln.y >= topY) continue; // the paragraph or above
          for (const p of inColOf(ln)) {
            skip.add(p.div);
            dbg(p.div, "fig-body");
          }
        }
        // A float that BROKE ACROSS THE GUTTER: a figure whose region fills
        // its right column from the top began at the foot of the left
        // column, below that column's last prose or caption — a parameter
        // list's label and first items, kept with their siblings in the
        // right column but emphasised here (R63, a private paper). Two or
        // more lines that are no running prose, trailing the left column
        // under a caption or a paragraph, are the float's.
        if (twoColumn && topY === Infinity && colX0 >= centerX - 2) {
          const leftOf = (ln) => ln.items.filter((p) => p.item.transform[4] < centerX - 2 && p.item.transform[4] + (p.item.width ?? 0) > vx0 + 2);
          const trailing = [];
          let stopper = null;
          for (let j = ordered.length - 1; j >= 0; j--) {
            const lc = leftOf(ordered[j]);
            if (!lc.length) continue;
            const t = lc.map((p) => p.item.str).join(" ").trim();
            const [tx0, tx1] = lineX(lc);
            if (lowerWords(lc) >= 4 && tx1 - tx0 >= proseWidth) { stopper = "prose"; break; }
            if (isCaptionLead(t)) { stopper = "caption"; break; }
            if (lowerWords(lc) >= 2 && tx1 - tx0 >= proseWidth * 0.6) { stopper = "text"; break; }
            trailing.push(lc);
          }
          if (stopper && stopper !== "text" && trailing.length >= 2) {
            for (const lc of trailing) for (const p of lc) { if (!skip.has(p.div)) { skip.add(p.div); dbg(p.div, "fig-body"); } }
          }
        }
        }
      }
    }

    // Line-level heading pass (independent of block grouping, which can merge a
    // heading line into the paragraph below it). At each column's start: a short
    // label-led line that is not a sentence ("I. INTRODUCTION", "C. Automated
    // Frequency …", "9.2.3 Mishandling …") is skipped whole — in ANY font, so
    // regular-weight / italic IEEE section titles are caught; a sentence-shaped
    // bold lead ("A1: … reuse. To address …") skips only its leading bold run.
    const skipHeadingRun = (its, a) => {
      for (let j = a; j < its.length; j++) {
        const t = its[j].item.str.trim();
        const glyphBit = t.length < 2 || !/[A-Za-zÀ-ÿ]/.test(t);
        if (!isSpecial(its[j]) && !glyphBit) break; // first body word
        skip.add(its[j].div);
        dbg(its[j].div, "runin");
      }
    };
    // The measure of a column band: the right edge its full lines reach. Taken
    // as the widest line end in the band (justified text makes them all equal),
    // so a line ending at the measure is a FULL line and a short line is not.
    // Cached by the band's LEFT edge only, so a band spanning the page gets
    // the measure of the column it starts in when that was asked for first —
    // a known accident: it is what lets a centred title over a spanning
    // float run on into the float's description below it (keyed by both
    // edges, that title is a short line and ends the caption). Changing it
    // is a change to every spanning caption, not made here.
    const measureCache = new Map();
    const bandMeasure = (bx0, bx1) => {
      if (measureCache.has(bx0)) return measureCache.get(bx0);
      // The end each line reaches inside the band, and whether the line is
      // prose (four lowercase words).
      const ends = [];
      for (const ln of lines) {
        let e = 0;
        const inBandItems = [];
        for (const p of ln.items) {
          const x = p.item.transform[4];
          const end = x + (p.item.width ?? 0);
          // Wholly inside the band: an item that STARTS in this column and runs
          // across the gutter (a full-width figure label, a spanning table row)
          // would otherwise set the measure to the far edge of the page, and no
          // line in the column would ever look full.
          if (x < bx0 || end > bx1 + 2) continue;
          e = Math.max(e, end);
          inBandItems.push(p);
        }
        if (e > 0) ends.push({ e, prose: lowerWords(inBandItems) >= 4 });
      }
      ends.sort((a, b) => b.e - a.e);
      // Justified text makes the full lines' ends equal; ONE line reaching
      // past them all — a plot's tick label, a running head — is not the
      // measure: under a REVTeX figure every caption and body line ended 63
      // units short of it, so the caption's first line read as its last
      // (R55). The widest end another line shares — but a PROSE line's end
      // is trusted on its own: on a page of prompt listings, two short box
      // lines paired at 312 while the page's one full paragraph line ended
      // at 504, and its box title then looked as wide as the column. The
      // widest end alone only when no line pairs and none is prose.
      let m = ends[0]?.e ?? 0;
      if (!globalThis.__fxOldMeasure) { // test introspection: the widest end alone, as before R55
        let shared = 0;
        for (let i = 0; i + 1 < ends.length; i++) if (ends[i].e - ends[i + 1].e <= 1) { shared = ends[i].e; break; }
        const prose = ends.find((x) => x.prose)?.e ?? 0;
        if (shared || prose) m = Math.max(shared, prose);
      }
      measureCache.set(bx0, m);
      return m;
    };
    // ...and the left edge its FULL lines start from: a tick label or any
    // other item further left, on a line that does not reach the measure, is
    // not the column's edge.
    const leftCache = new Map();
    const bandLeft = (bx0, bx1) => {
      const key = bx0 + "," + bx1;
      if (leftCache.has(key)) return leftCache.get(key);
      const measure = bandMeasure(bx0, bx1);
      let m = Infinity;
      for (const ln of lines) {
        let l = Infinity, r = -Infinity;
        for (const p of ln.items) {
          const x = p.item.transform[4], end = x + (p.item.width ?? 0);
          if (x < bx0 || end > bx1 + 2) continue;
          l = Math.min(l, x);
          r = Math.max(r, end);
        }
        if (r >= measure - 2) m = Math.min(m, l);
      }
      leftCache.set(key, m);
      return m;
    };
    /**
     * The heading part of a NUMBERED RUN-IN heading line, or null when the line
     * is an ordinary standalone heading (the caller then skips the whole band).
     *
     * A run-in heading is followed by body prose ON ITS OWN LINE, so the line
     * runs to the column's measure; the split point is the heading's terminal
     * period. The tail must read as prose (2+ lowercase words) — otherwise this
     * is a heading that merely happens to end in a period.
     */
    // A run-in heading ends where the body resumes, and the body is set in
    // the page's body face (bodyFace, above the figure sweep) — unlike a
    // title that merely changes face mid-way ("Attack 2: Fast Path.").
    const resumesBody = (p, prev) => p && p.item.fontName !== prev.item.fontName && p.item.fontName === bodyFace &&
      /[A-Za-zÀ-ɏ]{2}/.test(p.item.str);
    const runinHeadRun = (band, bx0, bx1) => {
      if (band.length < 2) return null;
      const lineEnd = Math.max(
        ...band.map((p) => p.item.transform[4] + (p.item.width ?? 0)),
      );
      const measure = bandMeasure(bx0, bx1);
      // (A height and a bit short still fills the line: one that ends on a
      // math letter and its mark stops a few units before the measure, and the
      // whole line — the sentence after the run-in title too — was the heading.)
      if (!measure || lineEnd < measure - (band[0].item.height || 8) * 1.2) return null;
      for (let j = 0; j < band.length - 1; j++) {
        const t = band[j].item.str.trim();
        // The title ends in a period or colon, attached to letters or as a standalone punctuation item.
        const isTerminator =
          (/[.:]$/.test(t) && /[A-Za-zÀ-ɏ]/.test(t)) ||
          ((t === ":" || t === ".") && j > 0 && /[A-Za-zÀ-ɏ]/.test(band[j - 1].item.str.trim())) ||
          // (...or after the title's last SYMBOL, a math letter, when its lead closed on a colon too: "1) <Title>: <K> & <K>" + ":")
          (t === ":" && j > 1 && /\p{L}/u.test(band[j - 1].item.str) && /:$/.test(band[0].item.str.trim()));
        // An abbreviation inside the title ends in a period without ending the
        // title — "Comparison with Dr. Smith's protocol." must not be cut at
        // "Dr.". This scan runs BEFORE the anchored one and returns first, so
        // guarding only the anchored site left the common path unguarded.
        if (!isTerminator || ABBREVIATION.test(t)) continue;
        // The heading's own label ("C.", "IV.") ends in a period without being
        // a title: a lettered heading that fills its first line and wraps kept
        // its letter and had its two title lines processed (as a numbered
        // label, which carries no letter, never was).
        if (j === 0 && /^(?:[A-Z]|[IVX]{1,5})[.:]$/.test(t)) continue;
        const tail = band.slice(j + 1);
        const tailText = tail.map((p) => p.item.str).join(" ").trim();
        // ...or the face changes after it: an italic run-in title and its
        // roman body ("c) Remote Attacker without Device Access: Our anal-")
        // need no count of the body's words, which a hyphenated line cuts short.
        // (A colon set as an item of its own after the title's symbols is in
        // the body's face already — "1) <Title>: <symbol> & <symbol>" + ":" +
        // <two words of the sentence>: the face that changes is the title's last word's.)
        const titleEnd = t === ":" || t === "." ? band.slice(0, j).reverse().find((p) => /\p{L}/u.test(p.item.str)) ?? band[j] : band[j];
        const after = titleEnd === band[j] ? tail[0] : tail.filter((p) => p.item.transform[4] > band[j].item.transform[4] && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str)).sort((p, q) => p.item.transform[4] - q.item.transform[4])[0] ?? tail[0];
        const faceChange = resumesBody(after, titleEnd);
        if (lowerWords(tail) >= 2 || REF_PROSE.test(tailText) || faceChange) return band.slice(0, j + 1);
      }
      return null;
    };
    // A Title-Case line in the body's own face and weight: every word
    // capitalised but the small connectives, two to eight words, no sentence
    // punctuation, alone on its row and well short of the measure, under a
    // line that ended a sentence (or a short one, or none), and not continued
    // by a lowercase line. A framed box's title ("Prompt for Hint Retrieval
    // in ALFWorld", an ICLR submission's prompt listings, R55) and a plain
    // unnumbered heading are set so; a paragraph's last line ends in a
    // period, and a sentence broken before a lowercase word fails the last
    // test. Unlike the numbered and anchored headings, it has no label to
    // vouch for it, so every test must hold.
    const TITLE_STOP = /^(?:a|an|the|of|for|in|on|at|to|and|or|with|by|from|as|vs\.?|via|into|over|under|per|without|within|using|versus)$/i;
    const titleCaseHead = (ln, band, bx0, bx1) => {
      const text = band.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
      // Test introspection: which test a candidate line failed.
      const no = (why) => { if (globalThis.__fxDebug) (globalThis.__fxTitleTrace ??= []).push({ text: text.slice(0, 40), why }); return false; };
      if (globalThis.__fxDebug) (globalThis.__fxTitleTrace ??= []).push({ text: text.slice(0, 40), why: "enter" });
      const words = text.split(" ");
      if (words.length < 2 || words.length > 8 || /[.,;:!?]$/.test(text) || /[.;:!?]\s/.test(text)) return false;
      let caps = 0;
      for (const w of words) {
        const bare = w.replace(/^[("'“‘]+|[)"'”’]+$/g, "");
        if (!bare) return false;
        if (/^[A-Z][A-Za-z0-9-]*$/.test(bare)) { if (bare.length >= 2) caps++; continue; }
        if (/^\d+[A-Za-z]*$/.test(bare) || TITLE_STOP.test(bare)) continue;
        return false;
      }
      if (caps < 2) return false;
      // (All of it in italics is a heading's face too — the subheads of a two-column
      // paper, R73 — if the text under it is not in italics as well.)
      const italicT = band.every((p) => isItalic(p) || !/[A-Za-z]/.test(p.item.str));
      if (band.some((p) => isBold(p) || (isItalic(p) && !italicT) || isSpecial(p))) return no("face");
      // A row of capitalised cells is a table's (the line-cells rules below).
      if (maxCells([{ items: band }]) >= 2) return no("cells");
      const measureT = bandMeasure(bx0, bx1);
      const lineEndT = Math.max(...band.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
      if (!(measureT > 0) || lineEndT > measureT - (measureT - bandLeft(bx0, bx1)) * 0.25) return no(`measure ${Math.round(lineEndT)} vs ${Math.round(measureT)} left ${Math.round(bandLeft(bx0, bx1))}`);
      const inCol = (m) => (lines[m]?.items ?? []).filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
      const i = lines.indexOf(ln);
      if (inCol(i).length !== band.length) return no("row"); // its row is its own
      const prevT = inCol(i - 1).map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
      // ...unless the line above is more than a line and a half away: a
      // box's bottom edge and the blank between boxes stand there (the
      // second prompt listing's title, under the first listing's last
      // line, which ends in no period, R55).
      const hT = Math.max(...band.map((p) => p.item.height || 0)) || 10;
      const prevY = inCol(i - 1).length ? Math.max(...inCol(i - 1).map((p) => p.item.transform[5])) : null;
      const gapAbove = prevY == null ? Infinity : prevY - Math.max(...band.map((p) => p.item.transform[5]));
      if (prevT && !/[.:!?]$/.test(prevT) && prevT.split(" ").length > 3 && gapAbove < hT * 1.6) return no("prev");
      const nextT = inCol(i + 1).map((p) => p.item.str).join(" ").trim();
      if (italicT && (!nextT || inCol(i + 1).some((p) => isItalic(p)) || inCol(i - 1).some((p) => isItalic(p)))) return no("italic text");
      return /^[a-z]/.test(nextT) ? no("next") : true;
    };
    // Styled (often UNDERLINED) italic run-in lead: "Establishing
    // privacy-preserving mutual authentication …:" / "P1: Preventing identity
    // exposure:" opening a paragraph. Processing it would erase the underline
    // (canvas art hugging the glyphs) with the mask, so keep the italic run on
    // the canvas — same policy as bold run-ins. Only runs that OPEN the line
    // and terminate at a COLON qualify (possibly wrapping onto the next 1-2
    // lines); ordinary inline italic emphasis stays processed. Short UPRIGHT
    // entity names inside the italics ("… between UE and gNB under MA+:") may
    // interleave; a longer roman word ends the run (ordinary body follows).
    const VERB_BE = /\s(?:is|are|was|were|has|have|had|can|cannot|may|must|will|would|should|does|do|we|there)\s/; // a sentence's, not a heading's
    const skipItalicLead = (ln, its, a, bx0, bx1) => {
      const runDivs = [];
      let ended = false;
      let colonNext = false; // the colon opens the next (roman) item: "Unlinkability (UL)" + ": Given …"
      let rows = 0;
      for (let m = lines.indexOf(ln); m < lines.length && rows < 3 && !ended; m++, rows++) {
        const bandM = (rows === 0 ? its.slice(a) : lines[m].items).filter(
          (p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1,
        );
        if (!bandM.length) break;
        let any = false;
        for (const p of bandM) {
          const t = p.item.str.trim();
          const glyphBit = t.length < 2 || !/[A-Za-zÀ-ÿ]/.test(t);
          const shortRoman = t.length <= 5;
          if (!isItalic(p) && !glyphBit && !shortRoman) { ended = true; colonNext = /^:/.test(t); break; }
          runDivs.push(p);
          any = true;
          if (/:\s*$/.test(t)) { ended = true; break; }
        }
        if (!any) break;
      }
      // Qualify only when the run terminates at a colon (a lead-in), not for a
      // full italic sentence or block (quotes, definitions, theorem bodies).
      // ...or at a PERIOD, in the shape the bold and roman run-ins have:
      // elsarticle's \paragraph is an italic Title-Case run opening the line
      // ("Gradient Loss. The gradient …", "Benchmarks. We …"), a few words,
      // the roman body resuming on the same line (R55). An italic phrase
      // ending a sentence at a line start ("in situ. The …") opens lowercase,
      // and a sentence ("Note that this holds.") is mostly lowercase.
      // The italic run PROPER: the short roman words tolerated inside it
      // are let go from its end — a seven-word "Remark: …" heading took the
      // body's "The" along, three letters, and the run no longer ended in
      // a period (R62, a private paper). And a run in SENTENCE case (a
      // seven-word heading with five lowercase words, beside its Title-Case
      // sibling of four) is the heading of the paragraph it opens:
      // indented, under a gap or a short line, or under a sentence's end,
      // up to eight words. An italic sentence set so loses its emphasis, a
      // few words, where a heading emphasised is the fault the eye finds.
      let ital = runDivs.length;
      while (ital > 0 && !isItalic(runDivs[ital - 1])) ital--;
      const italDivs = runDivs.slice(0, ital);
      const italText = italDivs.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
      const italWords = italText ? italText.split(" ") : [];
      const last = italDivs.at(-1);
      const romanFollows = !!last && its.includes(last) &&
        its.slice(its.indexOf(last) + 1).some((p) => !isItalic(p) && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str));
      const lowerHalf = italWords.filter((w) => /^[a-zà-ÿ]/.test(w)).length <= Math.floor(italWords.length / 2);
      const periodHead = italDivs.length > 0 && romanFollows && /\.$/.test(italText) &&
        /^[A-ZÀ-Ý]/.test(italText) && !ABBREVIATION.test(italText) &&
        italDivs.every((p) => its.includes(p)) &&
        ((italWords.length <= 6 && lowerHalf) || (italWords.length <= 8 && opensParagraph(ln, its[a], bx0, bx1)));
      // ...or with no period at all, where the paper left it out: one of
      // six sibling leads, "<Three Title-Case Words>" then "While …" (a
      // public paper, ICML layout). Every word capitalised, two to six of
      // them, opening a paragraph, and the roman text after it opens a
      // sentence — an italic term at a paragraph's start is followed by a
      // lowercase verb.
      const afterItal = last && its.includes(last) ? its.slice(its.indexOf(last) + 1).find((p) => !isItalic(p) && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str)) : null;
      if (globalThis.__fxDebug && globalThis.__fxTitleProbe && italText.includes(globalThis.__fxTitleProbe)) (globalThis.__fxTitleTrace ??= []).push({ text: italText.slice(0, 40), why: "ital-lead", page: pageNumber, ended, run: runDivs.map((p) => p.item.str.slice(0, 14)), romanFollows, lowerHalf, periodHead, abbr: ABBREVIATION.test(italText), skipped: skip.has(its[a].div) });
      const titleRun = italDivs.length > 0 && italWords.length >= 2 && italWords.length <= 6 &&
        italWords.every((w) => /^[A-ZÀ-Ý0-9]/.test(w)) && !/[.,;:]$/.test(italText) &&
        italDivs.every((p) => its.includes(p)) && !!afterItal && /^[A-ZÀ-Ý][a-zà-ÿ]/.test(afterItal.item.str.trim()) &&
        opensParagraph(ln, its[a], bx0, bx1);
      const wholeLineHead = () => {
        if (isSpecial(its[a]) || !/^[A-ZÀ-Ý]/.test(its[a].item.str.trim())) return false;
        // An italic heading that takes its whole line, the paragraph's roman
        // text starting under it — or wraps, its last words and period
        // opening the next line before the roman text (R73, two private
        // papers). It opens a paragraph by its indent, a gap or a short line
        // above, never by a sentence's end alone, and nothing italic runs on
        // above it: a theorem's statement and a quotation do.
        const bandOf = (l) => l.items.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1 && p.item.str.trim())
          .sort((p, q) => p.item.transform[4] - q.item.transform[4]);
        const at = lines.indexOf(ln);
        const h = its[a].item.height || 8;
        const row = bandOf(ln);
        let under = null, over = null;
        for (let m = at + 1; m < lines.length && !under; m++) { if (ln.y - lines[m].y > h * 1.7) break; const b2 = bandOf(lines[m]); if (b2.length) under = b2; }
        for (let m = at - 1; m >= 0 && !over; m--) { if (lines[m].y - ln.y > h * 1.7) break; const b2 = bandOf(lines[m]); if (b2.length) over = b2; }
        const words = (d) => d.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
        const roman = (p) => !isItalic(p) && !isBold(p) && !isSpecial(p) && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str);
        const indented = its[a].item.transform[4] > Math.max(bx0, bandLeft(bx0, bx1)) + h * 0.6;
        if (row[0] === its[a] && row.every((p) => isItalic(p) || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)) && under &&
            !(over && over.some((p) => isItalic(p) && !skip.has(p.div))) && (indented || !over)) {
          const wrap = [];
          if (!/\.$/.test(words(row))) for (const p of under) { if (!isItalic(p)) break; wrap.push(p); if (/\.$/.test(p.item.str.trim())) break; }
          const all = [...row, ...wrap], text = words(all);
          const next = under.slice(wrap.length);
          if (/[A-Za-zà-ÿ)]\.$/.test(text) && !/[.?!]\s+[A-Z]/.test(text) && text.split(" ").length <= 16 && !ABBREVIATION.test(text) &&
              !VERB_BE.test(text) && next.length && roman(next[0]) && /^[A-ZÀ-Ý]/.test(next[0].item.str.trim())) {
            for (const p of all) { skip.add(p.div); protect.add(p.div); dbg(p.div, "runin-ital"); }
            return true;
          }
        }
        return false;
      };
      // A colon-ended run that OPENS LOWERCASE is a sentence's end, not a
      // lead-in: an italic lemma statement's last lines ("… there exists a
      // PPT reduction B satisfying:", "… are incompat- / ible:") before
      // their display were kept as a run-in on three papers (R63). A lead
      // in opens with a capital or a label.
      if (ended && runDivs.length && (colonNext || /:\s*$/.test(runDivs.at(-1).item.str.trim())) && !/^[a-zà-ÿ](?!\)\s*[A-ZÀ-Ý])/.test(runDivs[0].item.str.trim())) { // ("a) <Capital>…:" is IEEE's \paragraph)
        for (const p of runDivs) { skip.add(p.div); protect.add(p.div); dbg(p.div, "runin-ital"); }
      } else if (periodHead || titleRun) {
        for (const p of italDivs) { skip.add(p.div); protect.add(p.div); dbg(p.div, "runin-ital"); }
      } else if (wholeLineHead()) {
        /* kept there */
      } else {
        // A theorem environment's lead — "Proof.", "Remark.", "Proof of the
        // claim." — by its WORD, where the shapes above miss it: the run
        // proper ran on through an italic math letter ("Proof. If h …" lost
        // its period), stood alone on its line above a display, or was mostly
        // lowercase (a mathematics paper: nine leads emphasised beside thirty
        // kept). Italic items up to the first that ends in a period, six
        // words at most, opening on the environment's name.
        const dot = runDivs.findIndex((p) => /\.$/.test(p.item.str.trim()));
        const env = dot >= 0 ? runDivs.slice(0, dot + 1) : [];
        const envText = env.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
        if (env.length && env.every((p) => isItalic(p) && its.includes(p)) && envText.split(" ").length <= 6 &&
            /^(?:Proof|Remarks?|Note|Examples?|Definition|Claim|Lemma|Theorem|Corollary|Proposition|Sketch)\b/.test(envText)) {
          for (const p of env) { skip.add(p.div); protect.add(p.div); dbg(p.div, "runin-ital"); }
        }
      }
    };
    // Does this line open a paragraph? Indented from the column's text edge,
    // or under nothing, a gap, a line that stopped short of the measure, or
    // a line that ended a sentence. The line above is the nearest with items
    // in this band: line groups run across the page, and the group above is
    // often the other column's.
    const opensParagraph = (ln, lead, bx0, bx1) => {
      const h = lead.item.height || 8;
      if (lead.item.transform[4] > Math.max(bx0, bandLeft(bx0, bx1)) + h * 0.6) return true;
      for (let m = lines.indexOf(ln) - 1; m >= 0; m--) {
        const bandPrev = lines[m].items.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
        if (!bandPrev.length) continue;
        if (lines[m].y - ln.y > h * 1.7) return true;
        const measure = bandMeasure(bx0, bx1);
        const prevEnd = Math.max(...bandPrev.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
        if (measure > 0 && prevEnd < measure - h * 1.5) return true;
        return /[.!?:]\s*$/.test(lineText(bandPrev));
      }
      return true;
    };
    // Is this line the rest of the paragraph above it? The line above, in
    // this column and at the line pitch, is prose in this line's own face,
    // runs to the column's measure and does not end its sentence there: it
    // can only go on here. A paragraph's short last line under such a line —
    // "example).", a citation's closing "2013) (Sec. 9.4)." read as a list
    // label, an italic closing sentence above the next heading — was kept as
    // a heading on a journal layout whose headings are set at body size and
    // whose outline anchors sit a skip above them (six lines of one public
    // paper, IEEE Computer Society layout; more on CVPR and ICML ones).
    // No heading opens under an unfinished full line.
    const continuesAbove = (ln, lead, bx0, bx1) => {
      const h = lead.item.height || 8;
      // The column's measure — or, where the text layer is one item a WORD
      // (no item holds the four words the measure is read from), the
      // furthest any line of this size reaches in the band.
      let measure = bandMeasure(bx0, bx1);
      if (!(measure > 0)) {
        for (const l of lines) for (const p of l.items) {
          const x = p.item.transform[4];
          if (x >= bx0 && x < bx1 && Math.abs((p.item.height || 0) - h) <= h * 0.05) measure = Math.max(measure || 0, Math.min(bx1, x + (p.item.width ?? 0)));
        }
      }
      if (!(measure > 0)) return false;
      for (let m = lines.indexOf(ln) - 1; m >= 0; m--) {
        const bandPrev = lines[m].items.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
        if (!bandPrev.length) continue;
        // Not a row of scripts (the line above's superscripts, grouped as a
        // row of their own).
        if (Math.max(...bandPrev.map((p) => p.item.height || 0)) < h * 0.75) continue;
        // ...nor a row of symbols alone (a displayed operator riding above an inline formula).
        if (!bandPrev.some((p) => /[A-Za-zÀ-ɏ]{2}/.test(p.item.str))) continue;
        if (lines[m].y - ln.y > h * 2.0 || lines[m].y - ln.y <= 0) return false;
        // (two heights, not the 1.7 of a line pitch: a line group's y moves
        // with what else sits on its row, and a last line read 1.705 away.)
        const prevEnd = Math.max(...bandPrev.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
        if (prevEnd < measure - h * 1.5) return false;
        // A paragraph's last line starts where the line above did (the
        // column's edge, or a list item's indent); a centred heading under a
        // full line starts well inside it.
        // (Its first WORD: a list item's bullet stands left of its text.)
        if (lead.item.transform[4] > Math.min(...bandPrev.filter((p) => /[A-Za-zÀ-ɏ]{2}/.test(p.item.str)).map((p) => p.item.transform[4])) + h * 1.5) return false; // a bullet set in the line's own item is a height and a bit
        // ...and not far LEFT of it either: on a page read as one column (a
        // full-width table over two columns whose baselines do not pair), the
        // "line above" a left-column heading was the right column's line
        // beside it, and a lettered italic heading was given back as that
        // line's continuation (two private papers). A paragraph's first line
        // is indented by two ems at most.
        if (Math.min(...bandPrev.map((p) => p.item.transform[4])) > lead.item.transform[4] + h * 3) return false;
        // ...and it is TEXT, not a heading: a heading that wraps fills its
        // first line and does not end there either, and its second line was
        // given back as "the paragraph's" (three headings on the original
        // papers, found by the read of the final tree, not by the probes).
        if (bandPrev.some((p) => skip.has(p.div) && /^(?:line-head|head-wrap|blk-heading|runin)/.test(blockWhy.get(p.div) || ""))) return false;
        const prevText = lineText(bandPrev);
        // (An abbreviation's period ends no sentence: a line closing on "w.r.t.")
        if (/[.!?:][”’"')\]]*\s*$/.test(prevText) && !/(?:^|\s)(?:w\.r\.t|e\.g|i\.e|cf|vs|etc|et al|resp)\.\s*$/.test(prevText)) return false;
        // Prose by its words — or, where names and years leave it few ("…
        // (2005); … and … (2009);"), by ending on a comma, a semicolon or a
        // broken word.
        // (A word with its comma is a word: "… trusted sources, e.g., <Four
        // Capitalised Words>" has two bare lowercase words and three with
        // "sources," — its paragraph's last line was kept as a heading.)
        if (lowerWords(bandPrev) < 3 && !/[,;]\s*$|[A-Za-zÀ-ɏ]-\s*$/.test(prevText) &&
            prevText.split(/\s+/).filter((w) => /^[a-zà-ÿ]{2,}[.,;:]?$/.test(w)).length < 3) return false;
        const widest = bandPrev.reduce((a, b) => ((b.item.width || 0) > (a.item.width || 0) ? b : a));
        return !isBold(widest) && !isSpecial(widest) && Math.abs((widest.item.height || h) - h) <= h * 0.05;
      }
      return false;
    };
    // A heading HYPHENATED across two lines ("D. A2: No Channel Availability
    // Attack Using a Foreign Lo- / cation"): its tail opens the next line, in
    // the heading's own face, and was emphasized as body. Follow it while the
    // next line stays in that face.
    // A heading that simply WRAPS (IEEE "A. Regional Utility Fixed Service
    // Link Townsville, ST to / Riverton, ST") is followed the same way when its
    // first line runs to the column's measure and the next line, wholly in the
    // heading's face, stops short of it — a paragraph's first line would fill
    // the measure.
    const skipHeadingWrap = (ln, head, bx0, bx1) => {
      const last = head.at(-1);
      if (!last) return;
      // The next line of THIS column: the rows between belong to the other one
      // (a displayed equation beside the heading put three there, and the
      // heading's second line was emphasised — R73, a public paper).
      let next = null, nextBand = [];
      for (let m = lines.indexOf(ln) + 1; m < lines.length && !nextBand.length; m++) {
        if (ln.y - lines[m].y > (last.item.height || 8) * 1.7) break;
        next = lines[m];
        nextBand = next.items.filter((q) => q.item.transform[4] >= bx0 && q.item.transform[4] < bx1 && q.item.str.trim());
      }
      if (!nextBand.length) return;
      // Both shapes: the heading must be the WHOLE line (a run-in heading
      // shares its line with body text, whose hyphen says nothing about the
      // heading), and the next line must be short, in the heading's face and
      // at the line pitch — a body line after a run-in lead fills the measure.
      if (head.length !== ln.items.filter((q) => q.item.transform[4] >= bx0 && q.item.transform[4] < bx1).length) return;
      const measure = bandMeasure(bx0, bx1);
      const right = (its) => Math.max(...its.map((p) => p.item.transform[4] + (p.item.width || 0)));
      const h = last.item.height || 8;
      if (!measure) return;
      // The heading WRAPPED if the next line's first word would not have fitted
      // after it. Not "it reaches the measure": a long next word wraps early —
      // "… A Rather Long Section / Title" stopped six ems short, and
      // the second line was emphasized as body.
      const nextStr = nextBand[0].item.str;
      const firstWord = nextStr.trim().split(/\s+/)[0] || "";
      const firstW = nextStr.length ? (nextBand[0].item.width || 0) * (firstWord.length / nextStr.length) : 0;
      if (!/[A-Za-zÀ-ɏ]-$/.test(last.item.str.trim()) && right(head) + firstW + h * 0.3 < measure) return; // the heading did not wrap
      // A RUN-IN heading that wraps: its last words open the next line, in
      // the heading's face, close on the heading's period, and the paragraph
      // starts after them in the body's face ("5.2.1 Integration of … Protocol"
      // / "with 5G AKA. This section shows …" — a public paper; the second
      // line's three words were emphasised). The leading items in the
      // heading's face, six words at most, ending the heading.
      if (nextBand.some((p) => p.item.fontName !== last.item.fontName)) {
        const lead = [];
        for (const p of nextBand.slice().sort((a, b) => a.item.transform[4] - b.item.transform[4])) { if (p.item.fontName !== last.item.fontName) break; lead.push(p); }
        const leadText = lead.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
        if (lead.length && Math.abs(next.y - ln.y) <= h * 1.6 && /[.:]$/.test(leadText) && leadText.split(" ").length <= 6 && !/[.:]\s+\S/.test(leadText)) {
          for (const p of lead) { skip.add(p.div); dbg(p.div, "head-wrap"); if (isItalic(p)) protect.add(p.div); }
        }
        return;
      }
      if (right(nextBand) > measure - h * 3) return; // a full line: the paragraph
      if (Math.abs(next.y - ln.y) > h * 1.6) return; // a gap: not the same heading
      for (const p of nextBand) {
        if (p.item.fontName !== last.item.fontName) break;
        skip.add(p.div);
        dbg(p.div, "head-wrap");
        if (isItalic(p)) protect.add(p.div);
      }
    };
    for (const ln of lines) {
      const its = ln.items;
      const starts = [0];
      if (twoColumn) {
        const r = its.findIndex((p) => p.item.transform[4] >= centerX);
        // ...across a gutter: a line set over both columns (an abstract
        // above them) has no start at the centre, and the number that
        // happened to stand there ("… strain of 1.0 × 10⁻²¹. It matches …")
        // read as a heading's label with three words after it.
        const gutter = r > 0 ? its[r].item.transform[4] - (its[r - 1].item.transform[4] + (its[r - 1].item.width ?? 0)) : 0;
        if (r > 0 && gutter > (its[r].item.height || 8) * 0.8) starts.push(r);
      }
      for (const a of starts) {
        const lead = its[a];
        if (!lead) continue;
        const leadStr = lead.item.str.trim();
        const ax = lead.item.transform[4];
        const bx0 = twoColumn && ax >= centerX ? centerX : vx0;
        const bx1 = twoColumn && ax < centerX ? centerX : vx0 + pageW;
        const band = its.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
        const tol = Math.max((lead.item.height || 8) * 1.2, 12);
        // Scoped to THIS line's column: without it the other column's anchor
        // shadows this one whenever their baselines pair up, and the x-check
        // below then rejects it, so a genuinely anchored heading reads as
        // unanchored (R45 round 2).
        const hAnchor = pageNumber && this.#hints?.headings
          ? anchorNear(this.#hints.headings, pageNumber, lead.item.transform[5], tol, [bx0, bx1])
          : null;
        // A line that opens mid-sentence (lowercase) is never a heading: the
        // anchor of an INDENTED heading ("c) Active Attacker ...", IEEE
        // \paragraph) lies at the column margin, where the line above it
        // starts, and that line — a paragraph's last — took the heading's place.
        // Only an ALL-lowercase first word: "iOS", "eBPF", "mmWave" do open headings.
        const atHeadingAnchor = hAnchor && Math.abs(hAnchor.x - ax) <= tol && !/^[a-zà-ÿ]+(?:[\s.,;:]|$)/.test(leadStr);
        const contAbove = continuesAbove(ln, lead, bx0, bx1); // whatever the lead's face
        const paraTail = contAbove && !isBold(lead) && !isSpecial(lead);
        const listSibling = (() => {
          const m = /^(\d+)[.)](?:\s|$)/.exec(leadStr);
          if (!m) return false;
          const n = Number(m[1]), h = lead.item.height || 8, li = lines.indexOf(ln);
          // A list's items are in the body's weight and size; a numbered heading two lines from the next is not.
          if (band.filter((p) => /[A-Za-zÀ-ɏ]{2}/.test(p.item.str)).every((p) => isBold(p)) || (bodyH > 0 && h > bodyH * 1.05)) return false;
          // ...nor is a line in Title Case: IEEE's numbered italic subsubsections
          // ("1) <Two Capitalised Words>", "2) <Word> on") stand two to a page as
          // list items do. An item is a sentence: most of its words are lowercase.
          const sig = band.flatMap((p) => p.item.str.match(/[A-Za-zÀ-ɏ][A-Za-zÀ-ɏ-]{2,}/g) ?? []).filter((w) => !/^(?:and|the|for|with|from|into|over|under|via)$/i.test(w));
          if (!sig.length || sig.filter((w) => /^[A-ZÀ-Ý]/.test(w)).length >= sig.length * 0.7) return false;
          for (let k = Math.max(0, li - 20); k <= Math.min(lines.length - 1, li + 20); k++) {
            if (k === li || Math.abs(lines[k].y - ln.y) > h * 26) continue;
            const first = lines[k].items.filter((p) => p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1)
              .reduce((a, b) => (!a || b.item.transform[4] < a.item.transform[4] ? b : a), null);
            const mm = first ? /^(\d+)[.)](?:\s|$)/.exec(first.item.str.trim()) : null;
            if (mm && Math.abs(Number(mm[1]) - n) === 1 && Math.abs(first.item.transform[4] - ax) <= 1.5 && Math.abs((first.item.height || h) - h) <= h * 0.05) return true;
          }
          // ...or across the column break: item 1 at the foot of one column,
          // item 2 at the head of the other, each as far in from its own
          // column's edge.
          if (twoColumn) {
            const [ox0, ox1] = ax < centerX ? [centerX, vx0 + pageW] : [vx0, centerX];
            const inset = ax - Math.max(bx0, bandLeft(bx0, bx1)), oLeft = Math.max(ox0, bandLeft(ox0, ox1));
            for (const l of lines) {
              const first = l.items.filter((p) => p.item.str.trim() && p.item.transform[4] >= ox0 && p.item.transform[4] < ox1)
                .reduce((a, b) => (!a || b.item.transform[4] < a.item.transform[4] ? b : a), null);
              const mm = first ? /^(\d+)[.)](?:\s|$)/.exec(first.item.str.trim()) : null;
              if (mm && Math.abs(Number(mm[1]) - n) === 1 && Math.abs(first.item.transform[4] - oLeft - inset) <= h * 0.8 && Math.abs((first.item.height || h) - h) <= h * 0.05 && !isBold(first)) return true;
            }
          }
          return false;
        })();
        if (globalThis.__fxDebug && globalThis.__fxTitleProbe && leadStr.includes(globalThis.__fxTitleProbe)) {
          (globalThis.__fxTitleTrace ??= []).push({ text: leadStr.slice(0, 40), why: "chain", special: isSpecial(lead), italic: isItalic(lead), bold: isBold(lead), anchor: !!atHeadingAnchor, algo: isAlgoLead(leadStr), head: HEAD_LEAD.test(leadStr), band: band.length, its: its.length, paraTail: !isSpecial(lead) && !isBold(lead) && continuesAbove(ln, lead, bx0, bx1), above: (() => { const h = lead.item.height || 8, out = []; for (let m = lines.indexOf(ln) - 1; m >= 0 && out.length < 3; m--) { const bp = lines[m].items.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1); if (bp.length) out.push({ dy: +(lines[m].y - ln.y).toFixed(1), n: bp.length, end: Math.round(Math.max(...bp.map((p) => p.item.transform[4] + (p.item.width ?? 0)))), t: lineText(bp).slice(-30), hmax: Math.max(...bp.map((p) => p.item.height || 0)) }); } return { h, measure: Math.round(bandMeasure(bx0, bx1)), out }; })(), title: titleCaseHead(ln, band, bx0, bx1) });
        }
        // An italic lead after a bare section number: "1.3" kept, its
        // "Remark." in italic after it — the lead of the same paragraph.
        // Before the chain below, and no part of it.
        // ("2)" too: a list's number in a bracket.)
        const afterNum = /^\d+(?:\.\d+)*[.)]?$/.test(leadStr) ? its.slice(a + 1).find((p) => p.item.str.trim()) : null;
        // In a list the italic lead is kept when body text follows it on its
        // line: "2) <Three Words>: prose …", "3) <Three words>. prose …" — the
        // item numbered between two others lost its lead to the list rule
        // while the first and last kept theirs (two private papers). An item
        // that IS one italic sentence has nothing roman after it.
        const romanAfterItalic = (() => {
          if (!afterNum || !isItalic(afterNum)) return false;
          let seenEnd = false;
          for (const p of its.slice(its.indexOf(afterNum))) {
            if (!p.item.str.trim() || p.item.transform[4] >= bx1) continue;
            if (isItalic(p)) { if (seenEnd) return false; continue; }
            if (/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)) return true;
            seenEnd = true;
          }
          return false;
        })();
        // (not in a list: there the italic sentence is the item, and its one-line siblings were kept while the ones that wrap were processed.)
        // After a MULTI-LEVEL number the italic run is the subsubsection's
        // run-in title whatever its shape — sentence case, with or without
        // its period ("x.y.2 <Two Words>" and then the paragraph, beside x.y.1 and
        // x.y.3 kept; "x.y.2 <Three Words>." on another paper): the italic
        // items up to the first roman one, eight words at most.
        if (afterNum && isItalic(afterNum) && afterNum.item.transform[4] < bx1 && /^\d+(?:\.\d+)+\.?$/.test(leadStr)) {
          const run = [];
          for (const p of its.slice(its.indexOf(afterNum))) {
            if (!p.item.str.trim()) continue;
            if (!isItalic(p) || p.item.transform[4] >= bx1) break;
            run.push(p);
          }
          if (run.length && run.map((p) => p.item.str).join(" ").trim().split(/\s+/).length <= 8) {
            for (const p of run) { skip.add(p.div); protect.add(p.div); dbg(p.div, "runin-ital"); }
          }
        }
        // ...unless a sibling item's italic sentence fills its line and wraps:
        // then the list sets each item's first SENTENCE in italics, and the
        // ones short enough to end on their first line are no titles either
        // (a numbered list of six pieces of advice — two one-line leads kept
        // beside four that wrap and were processed; a public paper).
        const italicSentenceSibling = () => {
          const m = bandMeasure(bx0, bx1), h = lead.item.height || 8;
          return m > 0 && lines.some((l2) => {
            if (l2 === ln) return false;
            const xs = l2.items.filter((p) => p.item.str.trim()).sort((p, q) => p.item.transform[4] - q.item.transform[4]);
            const i0 = xs.findIndex((p) => Math.abs(p.item.transform[4] - lead.item.transform[4]) < 2 && /^\d+[.)]$/.test(p.item.str.trim()));
            if (i0 < 0) return false;
            const rest = xs.slice(i0 + 1).filter((p) => p.item.transform[4] < bx1 && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str));
            return rest.length > 0 && rest.every((p) => isItalic(p)) && Math.max(...rest.map((p) => p.item.transform[4] + (p.item.width ?? 0))) >= m - h * 1.5;
          });
        };
        if (afterNum && isItalic(afterNum) && afterNum.item.transform[4] < bx1 && (!listSibling || (romanAfterItalic && !italicSentenceSibling()) || /^[^.:]{1,60}:/.test(its.slice(its.indexOf(afterNum), its.indexOf(afterNum) + 4).map((p) => p.item.str).join("")))) skipItalicLead(ln, its, its.indexOf(afterNum), bx0, bx1);
        // A run-in title after a multi-level section number, set in a face of
        // its own and closed by a period before the paragraph: "4.3.2 <Two
        // Words>. Empirically, …", "A.1.2 <Three Words>. Currently, …". The
        // number was kept and the title emphasised (two public papers; its
        // siblings that stand alone on their lines are kept as headings).
        if (/^(?:[A-Z]\.)?\d+(?:\.\d+){1,3}\.?$/.test(leadStr) && band.length >= 3) {
          const row = band.slice().sort((p, q) => p.item.transform[4] - q.item.transform[4]);
          // The body's face is the row's LAST wordy item's — the paragraph the
          // title runs into. (The widest item was taken first: a five-word
          // title is wider than the few words of body the line has room
          // for, the title's own face read as the body's, and x.y.2 was
          // emphasised between x.y.1 and x.y.3 kept — two private papers.)
          const bodyFace = (row.filter((p) => /[A-Za-zÀ-ɏ]{2}/.test(p.item.str)).at(-1) ?? row.at(-1)).item.fontName;
          const run = [];
          let n = 0, shut = false;
          for (const p of row.slice(row.indexOf(lead) + 1)) {
            const s = p.item.str.trim();
            if (s === ".") { run.push(p); shut = true; break; }
            if (p.item.fontName === bodyFace) break;
            n += s.split(/\s+/).length;
            if (n > 8) break;
            run.push(p);
            if (/\.$/.test(s)) { shut = true; break; }
          }
          if (shut && run.length && run.at(-1) !== row.at(-1)) for (const p of run) { skip.add(p.div); protect.add(p.div); dbg(p.div, "runin"); }
        }
        // (Not a SENTENCE about the algorithm: a bold "Algorithm N" opening a
        // paragraph, then a verb and the rest of the sentence in the body's face. A
        // listing's title is followed by its name or a colon, not a verb.)
        const algoSentence = /^Algorithm\s+\d+\s*$/.test(leadStr) && (() => {
          const nx = its.slice(a + 1).find((p) => p.item.str.trim());
          return !!nx && !isBold(nx) && /^[a-zà-ÿ]{3,}\s/.test(nx.item.str.trim()) && lowerWords(band) >= 3;
        })();
        // (Nor a sentence that OPENS on the reference at a line's start, in the
        // body's face and one item with its words — "Algorithm N. <Four words of
        // the sentence>" — under a full line of its paragraph: a private paper's proof.)
        const algoInText = contAbove && !isBold(lead) && /^Algorithm\s+\d+[.,]?\s+[A-Za-zà-ÿ]+\s+[a-zà-ÿ]+\s+[a-zà-ÿ]+/.test(leadStr);
        if (isAlgoLead(leadStr) && !algoSentence && !algoInText) {
          // Pseudocode line ("10: while learning not terminate do"): the whole
          // line is a listing, even though its regular-font operands read as
          // prose between bold keywords.
          for (const p of band) { skip.add(p.div); dbg(p.div, "line-algo"); }
          // A listing line that WRAPS continues on a hanging indent, with no
          // number or keyword of its own ("Input: Messages parsed …, / normalised
          // block m, …"): those lines are the listing too. Follow them while they
          // start right of the lead, at the line pitch.
          const leadX = ax;
          const h = lead.item.height || 8;
          let prevY = ln.y;
          for (let m = lines.indexOf(ln) + 1; m < lines.length; m++) {
            const bandM = lines[m].items.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
            if (!bandM.length) continue;
            if (prevY - lines[m].y > h * 1.6) break; // a gap
            const x0 = Math.min(...bandM.map((p) => p.item.transform[4]));
            if (x0 <= leadX + h * 0.5) break; // back at the margin: the next line of its own
            if (isAlgoLead(bandM[0].item.str.trim())) break; // the next numbered line
            // A wrapped continuation carries on mid-sentence (lowercase or a
            // symbol); an indented paragraph after the listing opens with a
            // capital (agy review).
            if (/^[A-ZÀ-Ý][a-zà-ÿ]/.test(bandM[0].item.str.trim())) break;
            for (const p of bandM) { skip.add(p.div); dbg(p.div, "line-algo"); }
            prevY = lines[m].y;
          }
        } else if (atHeadingAnchor) {
          let head = runinHeadRun(band, bx0, bx1);
          if (!head) {
            for (let j = 0; j < band.length - 1; j++) {
              const t = band[j].item.str.trim();
              const isTerminator =
                (/[.:]$/.test(t) && /[A-Za-zÀ-ɏ]/.test(t)) ||
                ((t === ":" || t === ".") && j > 0 && /[A-Za-zÀ-ɏ]/.test(band[j - 1].item.str.trim()));
              // A deep anchor says the line IS a run-in heading, so a
              // terminator can cut it without the trailing-prose evidence a
              // guessed heading needs. It must still be a plausible END: an
              // abbreviation inside the title ("Model vs. user interaction:",
              // "Dr. Smith's approach.") ends in "." too, and cutting there
              // left the rest of the title to be emphasized as body prose.
              // Something has to follow it, and a one-word tail is a title's
              // remainder rather than a sentence.
              // The abbreviation test gates the WHOLE decision, not just the
              // depth branch: written as `deepCut || lowerWords(...) >= 2` the
              // guard was bypassed by any title with two lowercase words after
              // the abbreviation ("Evaluation of Model vs. dynamic user
              // interaction:"), which is most of them.
              const tailFace = resumesBody(band[j + 1], band[j]);
              if (isTerminator && !ABBREVIATION.test(t) &&
                  (hAnchor.depth >= 3 || lowerWords(band.slice(j + 1)) >= 2 || tailFace)) {
                head = band.slice(0, j + 1);
                break;
              }
            }
          }
          // No terminator inside: the whole line is the heading — unless it
          // reads as prose in the body's own face, a sentence's worth of
          // lowercase words: the outline anchor sits a skip above its
          // heading, and lands on the paragraph's last line ("ET-SDE yields
          // more robust results with …", skipped whole on an elsarticle
          // paper, R55). A heading in the body face carries a label or a
          // few lowercase words ("Limitations and future work").
          if (!head) {
            // (an italic line too, when it is a sentence to its period: a
            // paragraph's closing remark set in italic above the next heading.)
            const proseA = lowerWords(band) >= 4 && !isSpecial(lead) && !isBold(lead) && (!isItalic(lead) || /[a-zà-ÿ0-9][.!?]\s*$/.test(lineText(band)));
            // ...or a paragraph's short LAST line: two words, an acronym and
            // a noun, in the body face under a line that ended on "the", at
            // the body's pitch, with the heading's anchor a skip above the
            // heading landing on it (R62, a private paper). No heading opens
            // under an unfinished sentence.
            const tailA = !isSpecial(lead) && !isBold(lead) && !isItalic(lead) && (() => {
              const h = lead.item.height || 8;
              for (let m = lines.indexOf(ln) - 1; m >= 0; m--) {
                const bandPrev = lines[m].items.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
                if (!bandPrev.length) continue;
                return lines[m].y - ln.y <= h * 1.7 && lowerWords(bandPrev) >= 3 && runsOn(bandPrev);
              }
              return false;
            })();
            if (globalThis.__fxDebug && globalThis.__fxTitleProbe && lineText(band).includes(globalThis.__fxTitleProbe)) (globalThis.__fxTitleTrace ??= []).push({ text: lineText(band).slice(0, 40), why: "anchor-head", proseA, tailA, paraTail, listSibling, leadStr });
            // ...or a short SENTENCE of its own in the body's face, to its
            // period: "<Table N> <verb> the <noun>." closing a paragraph on a
            // line of its own, with the next heading's anchor landing on it
            // (three lowercase words: under the prose bar above). A heading in
            // the body face carries a label or no period.
            const sentA = !isSpecial(lead) && !isBold(lead) && !isItalic(lead) && !HEAD_LEAD.test(leadStr) &&
              /[a-zà-ÿ]\.\s*$/.test(lineText(band)) && lowerWords(band) >= 2 && lineText(band).trim().split(/\s+/).length >= 4;
            if (!proseA && !tailA && !paraTail && !listSibling && !sentA) head = band; // (an enumerated item carries an anchor too)
          }
          if (head) {
            for (const p of head) {
              skip.add(p.div);
              dbg(p.div, "line-head");
              if (isItalic(lead)) protect.add(p.div);
            }
            skipHeadingWrap(ln, head, bx0, bx1);
          }
        } else if (HEAD_LEAD.test(leadStr) && !(/^\d+$/.test(leadStr) && (() => {
          // A bare number with a SCRIPT riding on it ("2" and its "−λ") is
          // a quantity opening the line, not a label: the paragraph line it
          // opened ("2^-λ error likelihood. According to …") read as a
          // numbered heading with two lowercase words (R63, a private paper).
          const nx = its[a + 1];
          if (!nx?.item?.transform) return false;
          const h = lead.item.height || 8;
          return (nx.item.height || h) < h * 0.8 && nx.item.transform[4] - (lead.item.transform[4] + (lead.item.width ?? 0)) < h * 0.3;
        })())) {
          // An IEEE subsection heading is a lettered italic line ("C. A
          // tailored test case (on a home …)"), as wordy as prose: the
          // lowercase-word cap below missed every long one. Italic throughout,
          // after its label, is the heading's own tell.
          // ...and so is a NUMBERED italic one — elsarticle's "2.1. Diffusion
          // models for image restoration", four lowercase words (R55).
          const lettered = /^[A-Z]\.$/.test(leadStr) || /^[A-Z]\.\s/.test(leadStr) || /^\d+(?:\.\d+)*\.?(?:\s|$)/.test(leadStr);
          const italicHead = lettered && lowerWords(band) >= 1 &&
            band.every((p, i) => isItalic(p) || (i === 0 && /^(?:[A-Z]|\d+(?:\.\d+)*)\.?$/.test(p.item.str.trim())) ||
              !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str));
          // A numbered heading as wordy as prose in the body's own face
          // ("2.1 Diffusion models for image restoration"): a heading stops
          // short of the column's measure, and carries no sentence inside —
          // a paragraph's last line starting "2.1 times faster …" fails the
          // lead (lowercase after the number), a numbered run-in heading
          // fills its line (R55).
          const measureH = bandMeasure(bx0, bx1);
          const bandText = band.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
          const lineEndH = Math.max(...band.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
          const shortNumbered = /^\d+(?:\.\d+)*\.?\s/.test(leadStr) && lowerWords(band) <= 8 && measureH > 0 &&
            lineEndH < measureH - (measureH - bandLeft(bx0, bx1)) * 0.15 && !/[.;:!?]\s+[a-zà-ÿ]/.test(bandText);
          // A numbered LIST ITEM in the body's own face and weight fills its
          // line and runs on into the next (a word broken at the line's end,
          // the short remainder under it), where a heading stops short of
          // the measure and breaks no word. With two lowercase words to its
          // name — the rest wore commas or the hyphen — it read as a heading,
          // its wrap as the heading's second line, and the first of three
          // contribution items was kept while the other two were emphasised
          // (R62, a private paper).
          // ...or by its NEIGHBOUR: "2. Fit a density estimator …", "2)
          // Iterate over … until convergence." are one line each, short of
          // the measure, with few lowercase words — headings by every test
          // above, and the second of five steps was kept while the other four
          // were emphasised (three public papers). The item numbered one less
          // or one more starts at the same x within a few lines.
          const listItem = /^\d+[.)]$/.test(leadStr.split(/\s+/)[0] || "") && measureH > 0 &&
            lineEndH >= measureH - (measureH - bandLeft(bx0, bx1)) * 0.15 &&
            (runsOn(band) || /[,;]\s*$/.test(bandText)) &&
            !band.some((p) => isBold(p) || isItalic(p) || isSpecial(p));
          if (globalThis.__fxDebug && globalThis.__fxTitleProbe && leadStr.includes(globalThis.__fxTitleProbe)) {
            (globalThis.__fxTitleTrace ??= []).push({ text: leadStr.slice(0, 40), why: "head-lead", lower: lowerWords(band), listItem, italicHead, shortNumbered, paraTail, band: band.map((p) => p.item.str.slice(0, 20)) });
          }
          // The labelled run itself, where a column's width of space parts it
          // from the rest of the row: on a page not read as two-column (a
          // figure across most of it) a centred "II. <TITLE>" shares its row
          // with the other column's line, whose words made it prose — the
          // heading was processed (a public paper, Physical Review layout).
          const sorted = band.slice().sort((p, q) => p.item.transform[4] - q.item.transform[4]);
          let cut = sorted.indexOf(lead) + 1;
          while (cut < sorted.length && sorted[cut].item.transform[4] - (sorted[cut - 1].item.transform[4] + (sorted[cut - 1].item.width ?? 0)) <= (lead.item.height || 8) * 3) cut++;
          const labelRun = sorted.slice(sorted.indexOf(lead), cut);
          if (labelRun.length < band.length && lowerWords(labelRun) <= 3 && lowerWords(band) > 3 && !listItem && !paraTail && sorted.indexOf(lead) === 0) {
            for (const p of labelRun) { skip.add(p.div); dbg(p.div, "line-head"); }
          } else
          // (An italic line under a one- or two-digit label is IEEE's numbered subsubsection whatever stands above it: "3) <Title Case Words>:" at the foot of a column was given back as a paragraph's line — found by the read of the final tree.)
          if (paraTail && !/^(?:[A-Z]|[IVX]{1,5})\.(?:\s|$)/.test(leadStr) && !(isItalic(lead) && /^\d{1,2}[.)]\s/.test(leadStr))) { /* the paragraph's own last line (continuesAbove) */ }
          else if (((lowerWords(band) <= 3 && !listItem) || italicHead || shortNumbered) && !listSibling) {
            // A NUMBERED RUN-IN heading shares its line with the paragraph it
            // opens ("2.3.1. Latency overhead.  Table 5 shows the measured …").
            // HEAD_LEAD fires on the line's lead, and skipping the
            // whole band took the sentence after the heading's period with it —
            // an in-text reference at a line start left unemphasized (the
            // capProse criterion). Skip only the heading run in that case:
            // qualify by the LINE FILLING ITS COLUMN'S MEASURE (a standalone
            // heading stops well short of it) and cut after the first
            // period-terminated item that carries letters, provided real prose
            // follows on the same line.
            const head = runinHeadRun(band, bx0, bx1) ?? band;
            for (const p of head) {
              skip.add(p.div);
              dbg(p.div, "line-head");
              // An italic-led heading line is often UNDERLINED ("P1:
              // Preventing identity exposure:"); protect it so the next
              // line's mask padding clamps a margin below the underline
              // instead of exactly at the em box (which erases the line).
              if (isItalic(lead)) protect.add(p.div);
            }
            skipHeadingWrap(ln, head, bx0, bx1);
          }
          else if (isSpecial(lead)) skipHeadingRun(its, a);
          // A label-led sentence whose label + lead-in is styled italic
          // ("P1: Preventing identity exposure: During both …") — skip the
          // underlined italic lead run, process the rest as body.
          else if (isItalic(lead)) skipItalicLead(ln, its, a, bx0, bx1);
        } else if (!paraTail && titleCaseHead(ln, band, bx0, bx1)) {
          // A Title-Case line with no label to vouch for it (titleCaseHead).
          for (const p of band) { skip.add(p.div); dbg(p.div, "line-head"); }
        } else if (justifiedBullet(band) || justifiedLine(band, bandLeft(bx0, bx1), bandMeasure(bx0, bx1))) {
          /* a justified line: prose, left to the candidate filter */
        } else if (maxCells([{ items: band }]) >= 4 && lowerWords(band) < 4) {
          // A table row that block grouping merged into a text block: several
          // wide column gaps on one baseline. Running prose is spared (a
          // justified line shows wide gaps but has ≥4 lowercase words).
          for (const p of band) { skip.add(p.div); dbg(p.div, "line-cells"); }
          if (band.length) tableLines.push(bandExtent(band, ln));
        } else if (maxCells([{ items: band }], 2.2) >= 4) {
          // A table row whose cell holds a full phrase (so it has ≥4 lowercase
          // words and escapes the rule above): if it ALSO has ≥4 wide gaps
          // (>2.2× line height — true column boundaries that justification never
          // produces, as its stretched spaces stay well under that), it is still
          // a table row. Skip it so its mask doesn't white out the table's rules
          // and make the table unreadable (F3).
          for (const p of band) { skip.add(p.div); dbg(p.div, "line-cells-wide"); }
          if (band.length) tableLines.push(bandExtent(band, ln));
        } else if (band.length >= 3 && lowerWords(band) === 0 &&
                   // ...and no two capitalised dictionary-length words: a
                   // justified line of acronym expansions set a span a word
                   // ("(e.g., X, Subscription Concealed Identifier (Y), …")
                   // has no lowercase word either, and was kept as a formula
                   // mid-sentence (R63, a private paper). A formula's names
                   // are camelCase or short.
                   // (Four letters count, and a bracket may stand before or after
                   // the word: a name of capitalised words with a parenthesised
                   // "key=N" tag and a bracketed label after it is words, not a
                   // formula — a private paper's list of cases.)
                   (band.map((p) => p.item.str).join(" ").match(/(?:^|[\s(\[])[A-Z][a-z]{3,}(?=[\s,.;:)(\]]|$)/g) || []).length < 2 &&
                   // (Nor a sentence's list of quantities set an item each,
                   // "<n><unit>, <n><unit>, …": its only marks are the commas.)
                   !band.every((p) => /^\d[\d.,]*\s?[A-Za-zµ%]{0,6}[,;.]?$/.test(p.item.str.trim())) &&
                   (() => { const t = band.map((p) => p.item.str).join("").replace(/\s/g, ""); return t.length >= 8 && ((t.match(/[^A-Za-z0-9À-ɏ]/g) || []).length / t.length) >= 0.15; })()) {
          // Displayed formula in a body-sized TEXT face ("(regReq/authReq) ·
          // (¬(deregReq/deregAcpt))* · (authRsp/SMCmd)"): no font/size signal,
          // and its camelCase identifiers pass the per-span word check — but a
          // formula line has NO lowercase dictionary words and far more
          // punctuation than prose. Processing it erases its box frame /
          // operators with masks; keep the whole line on the canvas.
          for (const p of band) { skip.add(p.div); protect.add(p.div); dbg(p.div, "line-formula"); }
        } else if (isBold(lead)) {
          // A bold phrase a sentence happens to break before is no heading:
          // the line above it is full and unfinished (contAbove).
          if (!contAbove) skipHeadingRun(its, a);
        } else if (isItalic(lead) && !skip.has(lead.div) && /^(?:[A-Z]|[IVX]{1,5})\.\s+\S/.test(leadStr) &&
                   band.every((p) => isItalic(p) || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)) &&
                   lineText(band).trim().split(/\s+/).length <= 9 && !contAbove && (() => {
                     const m = bandMeasure(bx0, bx1), l0 = bandLeft(bx0, bx1);
                     const end = Math.max(...band.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
                     return m > 0 && end < l0 + (m - l0) * 0.75;
                   })()) {
          // A lettered subsection heading in italics whose title is a number
          // and an acronym ("A. <digit+letter> <ACRONYM>"): no capitalised
          // word after the label for the heading pattern, no period for the
          // italic-lead rule. Alone on its line, italic throughout, short of
          // the measure: a heading (a private paper; kept at v1.4.8).
          for (const p of band) { skip.add(p.div); protect.add(p.div); dbg(p.div, "line-head"); }
        } else if (isItalic(lead) && !skip.has(lead.div)) {
          skipItalicLead(ln, its, a, bx0, bx1);
        } else if (!skip.has(lead.div) && /^[A-Z]/.test(leadStr) &&
                   // A PARAGRAPH START: indented from the column's text edge
                   // (not the band's — the right column's band starts at the
                   // page centre, so every right-column line read as
                   // indented and a mid-sentence "Sun-centered frame [4, 15,
                   // 19]. Cartesian …" was kept as a run-in heading, R55), or
                   // under a line that stops short of the measure, a gap, or
                   // nothing — an ACM paragraph's run-in head ("NAS security
                   // activation. However, …") starts at the margin, and only
                   // the line above it tells it from a sentence's tail.
                   (ax > Math.max(bx0, bandLeft(bx0, bx1)) + (lead.item.height || 8) * 0.6 || (() => {
                     const h = lead.item.height || 8;
                     const li = lines.indexOf(ln);
                     const prevLn = li > 0 ? lines[li - 1] : null;
                     const bandPrev = prevLn ? prevLn.items.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1) : [];
                     if (!bandPrev.length) return true;
                     if (prevLn.y - ln.y > h * 1.7) return true;
                     const measure = bandMeasure(bx0, bx1);
                     const prevEnd = Math.max(...bandPrev.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
                     return measure > 0 && prevEnd < measure - h * 1.5;
                   })())) {
          // Regular-weight run-in heading, usually UNDERLINED ("Effectiveness
          // of ConnSentinel. On our dataset …"): an INDENTED paragraph start
          // opening with a short sentence — ≤5 words ending in a period,
          // followed by more prose. There is no font signal (not bold, not
          // italic), but processing it erases the underline with the mask.
          // Skip + protect just the short lead run; the paragraph body after
          // it is processed normally. A paragraph whose first sentence is
          // genuinely short loses emphasis on ≤5 words — harmless — and
          // non-indented (justified) lines never enter this branch.
          // ...nor is one with a finite verb or a pronoun in it a heading at
          // all: "<Name> supports <three words>." under a heading is the
          // paragraph's own first sentence, and stood plain before the rest (R73).
          // (A question is a heading's shape, verb or not: "How it works.")
          const VERBAL = /\s(?:is|are|was|were|has|have|had|can|cannot|could|may|might|must|will|would|should|does|do|did|we|it|they|there|supports?|uses?|provides?|requires?|allows?|contains?|includes?|consists?|relies|offers?|follows?|depends?|enables?|remains?|implements?)\s/;
          // (Nor is a sentence about a float, whatever its verb: "Figure 4
          // compares the two.", "Table 2 lists them.")
          const FLOAT_SAYS = /^\s*(?:Figures?|Figs?\.|Tables?|Algorithms?|Listings?|Sections?|Appendix)\s+[A-Z]?[\d.]+(?:\([a-z]\))?\s+[a-zà-ÿ]{3}/;
          const isSentence = (t) => FLOAT_SAYS.test(t) || VERBAL.test(t) && !/^\s*(?:How|Why|What|When|Where|Whether|Which|Who)\b/.test(t);
          const runDivs = [];
          let words = 0;
          let closed = false;
          for (let j = a; j < its.length && !closed; j++) {
            const t = its[j].item.str.trim();
            // The lead's period may open the NEXT item ("Effectiveness of" |
            // <a product's name in another face> | ". On our dataset …"): the
            // lead ends before it (three leads of one public paper emphasised
            // beside two kept).
            // (Words only: a citation closing a sentence at a line's start, "… et al., 2019)" before its period, is no lead.)
            if (runDivs.length && /^\.(?:\s|$)/.test(t) && /^[A-Z][A-Za-zÀ-ɏ\s-]+$/.test(runDivs.map((p) => p.item.str).join(" ").trim())) { closed = true; break; }
            words += t ? t.split(/\s+/).length : 0;
            // (Eight, where it runs around a name in another face: "Effectiveness
            // of <NAME> across Attacker Setups." beside its shorter siblings.)
            if (words > (runDivs.length === 2 && /^[A-Z][a-z]+ (?:of|for|with|on)$/.test(runDivs[0].item.str.trim()) && runDivs[1].item.fontName !== runDivs[0].item.fontName ? 8
              // (...or behind its label, "Q3" before six words of a title in italics.)
              : runDivs.length >= 1 && /^[A-Z]\d{1,2}$/.test(runDivs[0].item.str.trim()) && isItalic(its[j]) ? 10 : 5)) break;
            if (t) runDivs.push(its[j]);
            // ...a sentence's period, not an abbreviation's: "Similarly, Le
            // et al." opened three paragraphs and was kept as their heading.
            if (/[.]\s*$/.test(t) && !/(?:^|\s)(?:al|etc|cf|vs|e\.g|i\.e|Fig|Eq|Sec|No|Dr|St)\.$/i.test(t)) closed = true;
          }
          // Followed by more prose IN ITS COLUMN (the row holds the other
          // column's line too), and not the paragraph above's own last line:
          // a list item's two-word second line was kept as a heading.
          // (A lead holds no comma and does not close on a lone letter's
          // period: "<Three words>, i" + "." is the "i." of an abbreviation
          // set a letter an item, three plain words of a paragraph kept.)
          if (closed && (/,/.test(runDivs.map((p) => p.item.str).join(" ")) || /(?:^|[\s,])[a-z]\s*\.?\s*$/.test(runDivs.map((p) => p.item.str).join(" ").trim().replace(/\s*\.$/, "")))) closed = false;
          if (closed && isSentence(runDivs.map((p) => p.item.str).join(" "))) closed = false;
          // (Nor is a reference closing the sentence of the line above: "Section 4.4.2.")
          if (closed && /^(?:Figures?|Figs?\.|Tables?|Algorithms?|Listings?|Sections?|Sec\.|Appendix|Equations?|Eqs?\.)\s+[A-Z]?[\d.]+$/.test(runDivs.map((p) => p.item.str).join(" ").trim())) closed = false;
          // (More PROSE: a proof's short last sentence before its end mark,
          // "<Two words> (N). □", is followed by no word.)
          const proseAfter = runDivs.length > 0 && band.some((p) => p.item.transform[4] > runDivs.at(-1).item.transform[4] && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str));
          if (closed && runDivs.length && runDivs.at(-1) !== band.at(-1) && proseAfter && !contAbove) {
            for (const p of runDivs) { skip.add(p.div); protect.add(p.div); dbg(p.div, "runin-short"); }
          }
          // The same lead in ONE text item with its sentence ("<Short Phrase>.
          // To further …", a single item): the span is processed whole, so
          // the lead cannot be kept — its words are left without emphasis
          // instead, like its siblings that are items of their own.
          if (!closed && !runDivs.length && !contAbove) {
            const m = /^(\s*[A-Z][^\s.]*(?:\s+[^\s.]+){0,4}\.)\s+[A-Z(]/.exec(lead.item.str);
            if (m && !isSentence(m[1]) && !/(?:^|\s)(?:al|etc|cf|vs|e\.g|i\.e|Fig|Eq|Sec|No|Dr|St)\.$/i.test(m[1])) leadIn.set(lead.div, m[1].length);
          }
        }
      }
    }

    // Table-region pass (F3). A table row whose cell holds a full phrase (≥4
    // lowercase words), or a tall cell's wrapped continuation lines (only that
    // cell's words, no column gaps), escape the per-row table tests above and
    // would be processed — the resulting white masks then cover the table's
    // rules and make it unreadable. Group the CONFIRMED table rows (skipped via
    // cells, ≥4 wide gaps & few lowercase words — justified prose never qualifies)
    // into table regions and skip every span inside each region's bounding box,
    // so the whole table stays on the canvas. Body above/below the table is
    // outside the box; justified prose forms no region.
    if (tableLines.length >= 2) {
      // Regions are built PER COLUMN. A table spanning the gutter (a full-width
      // "list of tested devices" table above two columns of text) used to give
      // one page-wide box, and the box then chained downward through whatever
      // table rows either column offered — the other column's prose was inside
      // it and got swept. On USENIX (code + algorithms) p19 that was the whole
      // page below Table 8: the right column's Table 9 rows and the left
      // column's Algorithm 2 lines kept one region growing from y710 to y76,
      // and six lines of appendix prose between them ("…extracted by the
      // Wp-method as TCEs (line 19)…") were skipped as table-region. Clipping
      // each row to its own column band keeps a full-width table covered (both
      // bands see its rows) while a single column's rows can only ever extend
      // that column's own region.
      const bands = twoColumn
        ? [[vx0, centerX], [centerX, vx0 + pageW]]
        : [[vx0, vx0 + pageW]];
      const regions = [];
      for (const [b0, b1] of bands) {
        const rowsT = tableLines
          // Clip to the band; a row barely brushing it (a cell's last glyph
          // crossing the gutter) contributes nothing and must not seed a region.
          .map((t) => ({ ...t, x0: Math.max(t.x0, b0), x1: Math.min(t.x1, b1) }))
          .filter((t) => t.x1 - t.x0 >= Math.min(12, (b1 - b0) * 0.1))
          .sort((a, b) => b.y - a.y); // top → bottom
        for (const t of rowsT) {
          const reg = regions.find((r) =>
            r.band === b0 &&
            r.yBot - t.y >= -1 && r.yBot - t.y < Math.max(t.h, r.h) * 4 && t.x0 < r.x1 + 2 && t.x1 > r.x0 - 2);
          if (reg) { reg.yBot = Math.min(reg.yBot, t.y); reg.x0 = Math.min(reg.x0, t.x0); reg.x1 = Math.max(reg.x1, t.x1); reg.h = Math.max(reg.h, t.h); reg.n++; }
          else regions.push({ yTop: t.y, yBot: t.y, x0: t.x0, x1: t.x1, h: t.h, n: 1, band: b0 });
        }
      }
      // Absorb the table's TAIL: rows of multi-line bottom cells sit below the
      // last CONFIRMED (gap-qualified) row — their sub-lines carry only one
      // cell's words, so no row test fires and they'd be processed ("Replay
      // protected messages" under a "Send plaintext messages" cell). Chain the
      // region bottom downward through rows whose in-region slice is not
      // running prose (<4 lowercase words); the first prose row ends the chain.
      for (const reg of regions) reg.yConf = reg.yBot; // the last CONFIRMED row: the note pass below starts there
      for (const reg of regions) {
        if (reg.n < 2) continue;
        let extended = true;
        while (extended) {
          extended = false;
          for (const ln of lines) {
            const inReg = ln.items.filter((p) => {
              const x = p.item.transform[4];
              return x >= reg.x0 - 2 && x + (p.item.width ?? 0) / 2 <= reg.x1 + 2;
            });
            if (!inReg.length) continue;
            const y = inReg[0].item.transform[5];
            const h = Math.max(reg.h, inReg[0].item.height || 0);
            if (y >= reg.yBot - 0.5 || reg.yBot - y > h * 2.4) continue;
            const inRegLead = inReg[0]?.item.str.trim() || "";
            if (HEAD_LEAD.test(inRegLead) || isCaptionLead(inRegLead) || REF_PROSE.test(inRegLead)) continue;
            // A wordy row is running prose when it starts at the region's
            // left edge OR spans most of the region's width (an INDENTED
            // paragraph-opening line under the table still fills the column).
            // A tall cell's wordy continuation line ("Generate a string with
            // the same length") starts at its CELL column and spans only that
            // column — absorb it.
            if (lowerWords(inReg) >= 4) {
              const rx0 = Math.min(...inReg.map((p) => p.item.transform[4]));
              const rx1 = Math.max(...inReg.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
              if (rx0 <= reg.x0 + 3 || rx1 - rx0 >= (reg.x1 - reg.x0) * 0.75) continue;
            }
            reg.yBot = y;
            extended = true;
          }
        }
      }
      if (globalThis.__fxDebug) {
        (globalThis.__fxRegions ??= []).push({
          page: globalThis.__fxCurPage,
          lines: tableLines.map((t) => ({ y: Math.round(t.y), x0: Math.round(t.x0), x1: Math.round(t.x1), h: Math.round(t.h * 10) / 10 })),
          regions,
        });
      }
      // Is a line running prose? By the page-wide line, as it always was: a
      // line with three lowercase words or five words. Except where the line
      // JOINS CELLS OF TWO REGIONS: a full-width table is split at the gutter
      // into one region per column, and the page-wide line joined a cell of
      // the left region with a cell of the right — a one-word label with a
      // three-word cell made four words and three lowercase ones, prose by
      // the count, and the lone second line of a two-line cell was
      // emphasised in its table (R58). When everything of the line outside
      // this region lies inside other regions, the line is judged on its
      // slice inside this one, which is that region's cells. A line whose
      // rest is free text keeps the page-wide verdict: judging every line on
      // its slice took short prose lines beside an equation block — four
      // words, one of them hyphenated — for cells.
      const lineOfDiv = new Map();
      for (const ln of lines) for (const p of ln.items) lineOfDiv.set(p.div, ln);
      const inRegX = (reg, q) => {
        const x = q.item.transform[4];
        return x >= reg.x0 - 2 && x + (q.item.width ?? 0) / 2 <= reg.x1 + 2;
      };
      const proseItems = (its) => {
        const text = its.map((q) => q.item.str).join(" ").trim();
        const wCount = text.split(/\s+/).filter((w) => /[a-zA-Z]/.test(w)).length;
        return lowerWords(its) >= 3 || wCount >= 5 || REF_PROSE.test(text) || HEAD_LEAD.test(text);
      };
      const proseIn = (reg, p) => {
        const ln = lineOfDiv.get(p.div);
        if (!ln) return false;
        const slice = ln.items.filter((q) => inRegX(reg, q));
        const rest = ln.items.filter((q) => !inRegX(reg, q));
        const inRegY = (r2, q) => {
          const y = q.item.transform[5];
          return y <= r2.yTop + r2.h * 0.5 && y >= r2.yBot - Math.min(3, r2.h * 0.3);
        };
        const joinsCells = rest.length > 0 && rest.every((q) => regions.some((r2) => r2 !== reg && r2.n >= 2 && inRegX(r2, q) && inRegY(r2, q)));
        return proseItems(joinsCells ? slice : ln.items);
      };
      for (const reg of regions) {
        if (reg.n < 2) continue; // a single stray multi-gap row isn't a table
        for (const p of items) {
          if (skip.has(p.div)) continue;
          // A WORDY cell on a row strictly between the region's confirmed rows,
          // with a column gap on its own row beside it (a symbol cell, then a
          // description of five words): the table's interior, however it
          // reads. The prose tests below spare a paragraph that stands beside
          // or under a table; nothing but the table lies between two of its
          // rows across a cell gap.
          const interior = (() => {
            const y = p.item.transform[5], x = p.item.transform[4];
            if (!(y < reg.yTop - reg.h * 0.8 && y > reg.yConf + reg.h * 0.8)) return false;
            // (its START inside the region: a cell that runs through the gutter has its centre past a half-region's edge)
            if (!(x >= reg.x0 - 2 && x <= reg.x1 + 2)) return false;
            const ln = lineOfDiv.get(p.div);
            if (!ln) return false;
            const row = ln.items.filter((q) => q.item.str.trim() && q.item.transform[4] >= reg.x0 - 2 && q.item.transform[4] <= reg.x1 + 2).sort((a, b) => a.item.transform[4] - b.item.transform[4]);
            // (A row of cells is a few items. A proof's line of words between
            // inline formulas is a dozen, with a gap wherever a tall operator
            // stands: two such lines between two aligned rows were kept whole,
            // a public paper.)
            if (row.length > 4) return false;
            for (let k = 1; k < row.length; k++) {
              const gap = row[k].item.transform[4] - (row[k - 1].item.transform[4] + (row[k - 1].item.width ?? 0));
              if (gap > (p.item.height || 8) * 1.4 && !(twoColumn && row[k - 1].item.transform[4] + (row[k - 1].item.width ?? 0) < centerX + 2 && row[k].item.transform[4] > centerX - 2)) return true;
            }
            return false;
          })();
          if (interior) { skip.add(p.div); dbg(p.div, "table-region"); continue; }
          if (proseIn(reg, p)) continue;
          const pStr = p.item.str.trim();
          if (REF_PROSE.test(pStr) || HEAD_LEAD.test(pStr) || lowerWords([p]) >= 4) continue;
          const y = p.item.transform[5];
          const x = p.item.transform[4];
          // The span's horizontal CENTER must sit inside the region, not just
          // its start: the neighbouring column's prose can begin at the
          // region's right edge + the 2-unit slack (Table 1's rotated
          // Pre-/Post-conn. labels reach x=313; §3.2's wrapped lines start at
          // x=315 and run 243 units right — clearly not cell content).
          if (
            y <= reg.yTop + reg.h * 0.5 &&
            y >= reg.yBot - Math.min(3, reg.h * 0.3) &&
            x >= reg.x0 - 2 &&
            x + (p.item.width ?? 0) / 2 <= reg.x1 + 2
          ) {
            skip.add(p.div);
            dbg(p.div, "table-region");
            if (globalThis.__fxDebug) (reg.hits ??= []).push(p.item.str.slice(0, 28));
          }
        }
      }
      // The table's NOTE: prose set at the table's own size, smaller than
      // the body, chained right under its last row. A walkthrough of the
      // table's columns and a key to its cell symbols, at three quarters of
      // the body under a table set so, were emphasised (R62, a private
      // paper). The fill above spares prose by design, and a full-width
      // table is split at the gutter into two regions whose x-filters each
      // miss a line crossing the centre, so the note is read by overlap
      // with the region and kept by name. Body-sized prose, a caption or a
      // heading ends the chain.
      // A note's line is several GROUPS: its message names in another face
      // sit a hair off the prose's baseline, so a group within half a
      // height of the last absorbed one is the same line, and a sub-height
      // group (a superscript's row) is passed over.
      // ...and the TABLE is the regions that share its rows: the half whose
      // last confirmed row sits higher saw a gap where the other half's
      // last row was, and ended the chain before the note. From the last
      // CONFIRMED row, not the chained bottom: the tail chain walks down
      // through the note's rows by their slice (a half-line of message
      // names is not prose), and from there the note's first lines were
      // the table's own.
      for (const reg of regions) {
        if (reg.n < 2) continue;
        const table = regions.filter((r) => r.n >= 2 && r.yBot <= reg.yTop + reg.h && r.yTop >= reg.yBot - reg.h);
        const tx0 = Math.min(...table.map((r) => r.x0)), tx1 = Math.max(...table.map((r) => r.x1));
        const tBot = Math.min(...table.map((r) => r.yConf)), tH = Math.max(...table.map((r) => r.h));
        let bot = tBot;
        for (const ln of lines) {
          const over = ln.items.filter((p) => {
            const x = p.item.transform[4];
            return x < tx1 + 2 && x + (p.item.width ?? 0) > tx0 - 2;
          });
          if (!over.length) continue;
          const y = over[0].item.transform[5];
          const rowH = Math.max(...over.map((p) => p.item.height || 0));
          if (y >= bot + Math.max(rowH, tH) * 0.5 || y >= tBot - 0.5) continue; // the table's own rows, or above
          if (bot - y > Math.max(rowH, tH) * 2.4) break; // a gap: the note, if any, has ended
          if (rowH < tH * 0.75) continue; // a sub-height row between the note's lines
          const lead = over[0].item.str.trim();
          if (HEAD_LEAD.test(lead) || isCaptionLead(lead)) break;
          if (!(rowH < dominant * 0.92 && Math.abs(rowH - tH) <= tH * 0.12)) break;
          for (const p of over) { if (!skip.has(p.div)) { skip.add(p.div); dbg(p.div, "table-note"); } }
          bot = Math.min(bot, y);
        }
      }
      // A table's legend, set in brackets right under its last row (a
      // bracketed key naming what each cell symbol means), belongs to the
      // table. The fill above does not reach it: it lies under rows the
      // cell and rule passes kept, past the region's foot, and centred under
      // a full-width table its centre is in neither half-region; its symbols
      // split it into several spans, so it is read as a line, as the slice
      // beside the other column's prose on the same baseline. A bracketed
      // line whose nearest line above, within a line and a half and
      // overlapping it, is kept whole is absorbed (R58).
      const byY = lines.slice().sort((a, b) => b.y - a.y); // top first
      for (let i = 0; i < byY.length; i++) {
        const ln = byY[i];
        // The bracketed run of the line, from the item opening "[" to the item
        // closing "]": the other column's prose shares the baseline.
        const row = ln.items.filter((p) => !skip.has(p.div)).sort((a, b) => a.item.transform[4] - b.item.transform[4]);
        const a = row.findIndex((p) => p.item.str.trim().startsWith("["));
        if (a < 0) continue;
        let b = -1;
        for (let k = a; k < row.length; k++) if (row[k].item.str.trim().endsWith("]")) { b = k; break; }
        if (b < 0) continue;
        const its = row.slice(a, b + 1);
        const t = its.map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
        if (!/^\[.*\]$/.test(t) || t.length < 8 || its.length === row.length && lowerWords(its) >= 6) continue;
        const x0 = Math.min(...its.map((p) => p.item.transform[4]));
        const x1 = Math.max(...its.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
        const h = Math.max(ln.h || 0, its[0].item.height || 0, 8);
        let above = null;
        for (let k = i - 1; k >= 0; k--) {
          const o = byY[k].items.filter((q) => q.item.transform[4] + (q.item.width ?? 0) > x0 && q.item.transform[4] < x1);
          if (!o.length) continue;
          if (byY[k].y - ln.y > h * 1.6) break;
          above = o;
          break;
        }
        if (!above || !above.every((q) => skip.has(q.div))) continue;
        for (const p of its) { skip.add(p.div); dbg(p.div, "table-region"); }
      }
    }

    // A row BETWEEN two rows of a table, one of its cells starting where a
    // cell of each starts — a column of the table that is not its first: the
    // table's row, however its cells read. One row of a list of symbols had
    // words and symbols in both cells ("<name> <word> <symbol>" | "<Three
    // words> <symbol> and <symbol>"), passed every cell test and was
    // emphasised between rows kept above and below (a private paper). A
    // paragraph's line starts at the margin, where a table's first column
    // does; nothing but a row starts at an inner column on both sides.
    {
      const TABLE_WHY = /^(?:table-|line-cells|blk-table)/;
      const rowOf = (L) => L.items.filter((q) => skip.has(q.div) && TABLE_WHY.test(blockWhy.get(q.div) || "")).sort((a, b) => a.item.transform[4] - b.item.transform[4]);
      const byY = lines.slice().sort((a, b) => b.y - a.y); // top first
      for (let i = 1; i + 1 < byY.length; i++) {
        const ln = byY[i];
        for (const p of ln.items) {
          if (skip.has(p.div) || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)) continue;
          const x = p.item.transform[4], h = p.item.height || 8;
          const near = (step) => {
            for (let k = i + step, n = 0; k >= 0 && k < byY.length && n < 3; k += step, n++) {
              if (Math.abs(byY[k].y - ln.y) > h * 1.7) return null;
              const row = rowOf(byY[k]);
              if (row.length < 2) continue; // a row of scripts between two rows
              return row.findIndex((q) => Math.abs(q.item.transform[4] - x) <= 1.5) > 0 ? row : null;
            }
            return null;
          };
          const A = near(-1), B = A && near(1);
          if (!A || !B) continue;
          const x0 = Math.min(A[0].item.transform[4], B[0].item.transform[4]) - h;
          const x1 = Math.max(...[...A, ...B].map((q) => q.item.transform[4] + (q.item.width ?? 0))) + h;
          for (const q of ln.items) {
            // (reaching into the rows' extent: a centred first cell wider than its neighbours' starts left of them)
            if (!skip.has(q.div) && q.item.transform[4] + (q.item.width ?? 0) > x0 + h && q.item.transform[4] <= x1) { skip.add(q.div); dbg(q.div, "table-region"); }
          }
        }
      }
    }

    // Caption pass (independent of block grouping). A "Figure N" / "Table N" /
    // "Algorithm N" leader at a column start marks a caption; skip its column
    // band on that baseline and the following tightly-spaced same-size lines
    // (multi-line captions and legends), so the whole caption stays on the
    // canvas as part of its figure/table. The caption's band is full-width when
    // its own line carries text across the gutter (a spanning legend).
    //
    // The page's own leading, for the caption-lead guard below: the median
    // baseline pitch between consecutive prose rows of like height (three
    // lowercase words each, within a fifth in height, a pitch under 2.6
    // heights). Null on a page with too few such pairs.
    const bodyPitch = (() => {
      const base = (ln) => Math.max(...ln.items.filter((p) => (p.item.height || 0) >= (ln.h || 0) * 0.75).map((p) => p.item.transform[5]));
      const gaps = [];
      for (let i = 1; i < lines.length; i++) {
        const a = lines[i - 1], b = lines[i];
        if (!(a.h > 0) || Math.abs(a.h - b.h) > a.h * 0.2 || lowerWords(a.items) < 3 || lowerWords(b.items) < 3) continue;
        const g = base(a) - base(b);
        if (g >= a.h * 0.8 && g <= a.h * 2.6) gaps.push(g);
      }
      if (gaps.length < 3) return null;
      gaps.sort((x, y) => x - y);
      return gaps[Math.floor(gaps.length / 2)];
    })();
    for (let k = 0; k < lines.length; k++) {
      const its = lines[k].items;
      const starts = [0];
      if (twoColumn) {
        const r = its.findIndex((p) => p.item.transform[4] >= centerX);
        if (r > 0) starts.push(r);
      }
      for (const a of starts) {
        const lead = its[a];
        if (!lead) continue;
        // The label may be split over items — "Fig." | " " | "2" | " " | the
        // text, in another face (BMC/PLOS) — so the lead is the first few
        // items joined, as the figure-body sweep joins them; tested on the
        // first item alone, "Fig." matched nothing and every caption of such
        // a paper was emphasised (R55).
        // The lead's own column only: a line group holds both columns' items
        // on one baseline, and a left-column "TABLE I" alone on its row took
        // the right column's lowercase text after it and read as an in-text
        // reference (R55 review). On a single-column page centerX is unset
        // and every item passes.
        const leadLeft = lead.item.transform[4] < centerX;
        const leadText = its.slice(a, a + 5).filter((p) => (p.item.transform[4] < centerX) === leadLeft).map((p) => p.item.str).join(" ").replace(/\s+/g, " ").trim();
        if (globalThis.__fxDebug && globalThis.__fxTitleProbe && leadText.includes(globalThis.__fxTitleProbe)) {
          (globalThis.__fxCapTrace ??= []).push({ why: "cap-lead", page: pageNumber, leadText: leadText.slice(0, 60), isLead: isCaptionLead(leadText), a, n: its.length, x: Math.round(lead.item.transform[4]), centerX: Math.round(centerX || 0) });
        }
        if (!isCaptionLead(leadText)) continue;
        const ax = lead.item.transform[4];
        // Full-width (spanning legend) only when an item actually crosses the
        // centre; a column caption merely reaching the gutter stays in-column,
        // so the opposite column's body on that baseline isn't swept up.
        // ...crosses it, not touches it: a caption whose line ends a point
        // past the page's centre line (306.6 against 306 on a two-column
        // ICML page) is still its column's, and read as page-wide it took
        // the OTHER column's caption line for "the prose above" and was
        // emphasised whole as a paragraph's continuation (a public paper).
        // ...or its WORDS do: the caption's items either side of the centre
        // stand a word's space apart, where two columns' lines stand a
        // gutter apart ("… Focal Loss (FL)." ending 6 units left of the
        // centre and "All models are trained on" opening 4 left of it: no
        // item crossed by the slack, and the caption's right half was
        // emphasised).
        const capRow = lines[k].items.filter((p) => p.item.str.trim()).sort((p, q) => p.item.transform[4] - q.item.transform[4]);
        const capCrosses = capRow.some((p, n) => {
          const x0 = p.item.transform[4], x1 = x0 + (p.item.width ?? 0);
          const slack = Math.max(4, (p.item.height || 8) * 0.5);
          if (x0 < centerX - slack && x1 > centerX + slack) return true;
          const nx = capRow[n + 1];
          return !!nx && x1 <= centerX + slack && nx.item.transform[4] + (nx.item.width ?? 0) > centerX + slack &&
            nx.item.transform[4] - x1 < (p.item.height || 8) * 0.8 && x0 >= lead.item.transform[4] - 1;
        });
        const wide = !twoColumn || capCrosses;
        const bx1 = wide ? vx0 + pageW : ax < centerX ? centerX : vx0 + pageW;
        // A caption set BESIDE its table — a narrow block in the right third
        // of the column, the table's rows on its baselines — is followed in
        // its own strip: read across the column, its second line opened on
        // the table's bold row label and ended the caption there (a public
        // paper, NeurIPS layout: lines three and four emphasised).
        const col0 = wide ? vx0 : ax < centerX ? vx0 : centerX;
        // (Something stands LEFT of it on its own lines — the table. A centred
        // caption starts as far in with nothing beside it, and its second line
        // starts further left.)
        const leftBusy = [lines[k], lines[k + 1], lines[k + 2]].filter(Boolean).filter((l) => l.items.some((p) => p.item.str.trim() && p.item.transform[4] >= col0 && p.item.transform[4] + (p.item.width ?? 0) < ax - (lead.item.height || 8))).length >= 2;
        const sideCap = leftBusy && ax > Math.max(col0, bandLeft(col0, bx1)) + (bx1 - col0) * 0.3;
        const bx0 = sideCap ? ax - Math.max(lead.item.height || 8, 8) : col0;
        const inBand = (p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1;
        // The caption's own height — the tallest item of its row IN THIS
        // COLUMN, not the row's over both columns (the other column's
        // heading on the same baseline set it) — and never shortened by a
        // plot's labels fallen onto the row (foreign, below). The row's own
        // height is already the maximum over all its items, so a max with
        // the lead's height alone changed nothing (R55 review).
        const leadH = Math.max(...lines[k].items.filter(inBand).map((p) => p.item.height || 0)) || lines[k].h || 0;
        // A body paragraph can WRAP so that "Figure 4." lands at a line start
        // ("… as shown in ⏎ Figure 4. To resolve ψ1 …" — B p10 §7.3). That
        // line is a mid-paragraph continuation, not a caption: the line
        // directly above it in the same band is running prose at normal
        // leading and the same size. A real caption's upstairs neighbour is
        // figure/table content (sparse or off-size) or a whitespace gap.
        // The line above IN THIS COLUMN: line groups run across the page, and
        // on a two-column page the group just above is often the other
        // column's, with nothing in this band, so the test never ran (R55,
        // the USENIX paragraph below a wrapped "Figure 4.").
        // ...and not a sub-height row (the subscripts of the line above's
        // math, "in out in out", grouped as a row of their own).
        let ka = k - 1;
        while (ka >= 0 && !lines[ka].items.some((p) => inBand(p) && (p.item.height || 0) >= leadH * 0.75)) ka--;
        if (ka >= 0) {
          const above = lines[ka];
          const aboveBand = above.items.filter(inBand);
          // The pitch between BASELINES of full-height items, and the
          // height of the line above in this column: a group's y moves with
          // its superscripts (a math line above read 1.7 pitches away at
          // 1.2), and its height is the row's over both columns (R55).
          const baseOf = (its) => Math.max(...its.filter((p) => (p.item.height || 0) >= leadH * 0.75).map((p) => p.item.transform[5]));
          const pitch = baseOf(aboveBand) - baseOf(lines[k].items.filter(inBand));
          const aboveH = Math.max(...aboveBand.map((p) => p.item.height || 0)) || above.h;
          // ...and the wrapped "Figure 4." is set in the paragraph's own
          // face. A caption's label is not: "Table 2:" in bold, one normal
          // pitch under a paragraph (a table float between paragraphs), was
          // read as a continuation and the caption was emphasized.
          const sameFace = aboveBand.some((p) => p.item.fontName === lead.item.fontName);
          // ...at normal leading — or at the wider leading of a double-spaced
          // manuscript (1.73 on a working paper) when the line above ends
          // dangling ("… as shown in Panel C of" / "Figure 8. Thus, …"): no
          // caption opens under an unfinished sentence (R55) — unless the
          // gap is wider than the PAGE's own leading by a third: that is a
          // float's gap, however the line above ends. A table set
          // mid-paragraph in a column, under a line ending "into", opened
          // under an unfinished sentence, and its caption and notes were
          // emphasised once the line above was found in its own column
          // (a private paper, R55). The manuscript's 1.73 is its own leading,
          // and passes.
          const ceil = bodyPitch ? bodyPitch * 1.3 : Infinity;
          const nearPitch = pitch <= Math.max(leadH, aboveH) * 1.45 && pitch <= ceil;
          const openAbove = pitch <= Math.max(leadH, aboveH) * 2.0 && pitch <= ceil && runsOn(aboveBand);
          // The line above is prose by its lowercase words — or, when math
          // leaves it too few ("using (S¹, γ¹) and (S¹, γ²),"), by ending in
          // a comma or a dangling word: no caption opens under either (R55,
          // a USENIX paper's "… Figure 4. To resolve ψ₁, we …" kept whole
          // as a caption, four body lines unemphasised).
          const proseAbove = lowerWords(aboveBand) >= 3 || /,\s*$/.test(lineText(aboveBand)) || runsOn(aboveBand);
          if (globalThis.__fxDebug && globalThis.__fxTitleProbe && lead.item.str.includes(globalThis.__fxTitleProbe)) {
            (globalThis.__fxCapTrace ??= []).push({ why: "lead-guard", page: pageNumber, lead: lead.item.str.slice(0, 30), above: lineText(aboveBand).slice(0, 60), pitch, leadH, aboveH, bodyPitch, sameFace, nearPitch, openAbove, proseAbove, lower: lowerWords(aboveBand), n: aboveBand.length });
          }
          // ...or the line above RUNS ON, whatever the lead's face: "… is
          // shown in ⏎ Fig.4(a). The …", the reference set bold by
          // the paper's own markup (R61's visual step, a private paper:
          // five lines of the paragraph kept as a caption). No caption opens
          // under an unfinished sentence; the bold label a float sets under
          // a paragraph follows a finished one.
          if (aboveBand.length && pitch > 0 && (sameFace || runsOn(aboveBand)) &&
              (nearPitch || openAbove) &&
              Math.abs(aboveH - leadH) <= leadH * 0.2 &&
              proseAbove) continue;
        }
        // Scoped to THIS line's column. Unlike the heading site there is no
        // x-check after this one, so an unscoped match let a line in one
        // column adopt the OTHER column's caption anchor and open the absorb
        // loop on the wrong side of the gutter — the same cross-column
        // confusion that made eqkeep report body prose as an equation.
        const capTol = Math.max(leadH, 8) * 1.8;
        const capAnchor = this.#hints && pageNumber
          ? (anchorNear(this.#hints.captions, pageNumber, lines[k].y, capTol, [bx0, bx1]) ||
             anchorNear(this.#hints.captions, pageNumber, lead.item.transform[5], capTol, [bx0, bx1]))
          : null;
        for (const p of lines[k].items.filter(inBand)) { skip.add(p.div); dbg(p.div, "caption"); }
        // A caption is a paragraph: its lines run to the column's right edge
        // except the LAST. A line falling short ends it — the next line is the
        // body. That is what lets a long caption be followed past a line cap
        // (ACL's nine-line table captions lost emphasis-free status after four)
        // without the sweep running on into the paragraph below.
        const rightOf = (its) => Math.max(...its.map((p) => p.item.transform[4] + (p.item.width || 0)));
        const leftOf = (its) => Math.min(...its.map((p) => p.item.transform[4]));
        let capL = leftOf(lines[k].items.filter(inBand)), capR = rightOf(lines[k].items.filter(inBand));
        // A short item in another face set well inside the caption's measure
        // is FOREIGN to it: a plot's axis label or tick fallen onto the
        // caption's row or between its lines (R55, a REVTeX figure's
        // "P_T (GeV/c)" over "pp collisions"). It is left out of the tests
        // that read a line's text and shape — whether it ran on, fell
        // short, opens a caption — but still marked with the line it lies
        // on. A caption's own short last line starts at its left edge, in
        // its face; a centred one keeps the face.
        // The caption's TEXT face as well as its label's: a bold "Fig. 2"
        // in a face of its own leads a caption whose text is roman, and
        // every token of its short last line met the position test and
        // read as foreign (R55 review). The widest item of the first row is
        // the text, or the label on a label-only line — either face is the
        // caption's own.
        const capFirst = lines[k].items.filter(inBand);
        const textFace = capFirst.length ? capFirst.reduce((a, b) => ((b.item.width || 0) > (a.item.width || 0) ? b : a)).item.fontName : lead.item.fontName;
        const foreign = (p) =>
          p.item.fontName !== lead.item.fontName && p.item.fontName !== textFace && (p.item.width || 0) < (capR - capL) * 0.4 &&
          p.item.transform[4] > capL + leadH * 2 && p.item.transform[4] + (p.item.width || 0) < capR - leadH;
        // The FIRST line decides whether there is a second: a one-line
        // caption stops short of the column's measure, and without this test
        // the justified body paragraph under it, at the caption's leading, read
        // as a caption running on (agy review). 8%, not a hair: a ragged
        // caption's lines vary.
        const measure = bandMeasure(bx0, bx1);
        const fullTo = (its) => Math.max(capR, measure || 0);
        const short = (its) => rightOf(its) < fullTo(its) - (fullTo(its) - capL) * 0.08;
        // A one-line caption CENTRED in the column and nearly its width passed
        // for a full line, and the paragraph under it was absorbed. LaTeX
        // centres a caption only when it fits one line, so a centred first line
        // — set in from the column's left edge by about what it leaves on the
        // right — ends the caption when the line under it is a paragraph's:
        // run to the right edge from the column's left edge, or from an indent
        // with nothing on the right. A centred line under it (a caption set
        // centred throughout) is set in by about what it leaves on the right,
        // and a caption in a narrower box keeps its inset: both run on.
        const colL = bandLeft(bx0, bx1);
        const colW = (measure || 0) - colL;
        const gaps = (its) => [leftOf(its) - colL, (measure || 0) - rightOf(its)];
        const isCentred = (lg, rg) => Math.abs(lg - rg) <= Math.max(lg, rg) * 0.35 + colW * 0.005;
        const first = lines[k].items.filter(inBand).filter((p) => !foreign(p));
        // Not across both columns of a two-column page: the body there is
        // set in columns, and a line spanning them under the caption is the
        // float's own description (a centred title, then its text).
        const capCentred = colW > 0 && !(twoColumn && capCrosses) && gaps(first)[0] > colW * 0.02 && isCentred(...gaps(first));
        const bodyUnder = (its) => {
          const [lg, rg] = gaps(its);
          return capCentred && rg <= colW * 0.01 && (lg <= colW * 0.005 || !isCentred(lg, rg));
        };
        let lastFull = !short(first) || runsOn(first);
        let ranOn = runsOn(first);
        let lastShort = short(first) ? first : null;
        if (globalThis.__fxDebug && globalThis.__fxTitleProbe && lead.item.str.includes(globalThis.__fxTitleProbe)) {
          (globalThis.__fxCapTrace ??= []).push({ why: "lead", text: lineText(first).slice(0, 60), right: rightOf(first), fullTo: fullTo(first), capL, capR, measure, short: short(first), runs: runsOn(first), items: lines[k].items.filter(inBand).map((p) => [p.item.str.slice(0, 12), p.item.fontName, Math.round(p.item.transform[4]), Math.round(p.item.width || 0), foreign(p)]) });
        }
        let nextToFirst = true;
        // A bold lead INSIDE a caption: the panel labels of a figure
        // ("Left:", "Middle:", "Right:" — a public paper, CVPR layout, whose
        // five-line caption was kept for two lines and emphasised for three).
        // Two tells that the line is still the caption's. The line above
        // broke a word onto it ("Mid-" / "dle:"), whatever the face. Or the
        // caption is set clearly SMALLER than the body and this line is at
        // the caption's size: the paragraph a run-in heading opens under a
        // float is at the body's. A caption at body size keeps the old stop.
        let prevText = lineText(first);
        const captionPart = (its, lineH, above) =>
          /[A-Za-zÀ-ɏ]-\s*$/.test(above) ||
          // ...or the line goes on with the caption's LEGEND: a bold key of a
          // letter or two and "= <meaning>;" after it, as the keys on the line
          // above were ("X = <meaning>; Y = <meaning>;" then "Z = <meaning>").
          (() => {
            const row = its.filter((p) => p.item.str.trim()).sort((p, q) => p.item.transform[4] - q.item.transform[4]);
            return row.length >= 2 && row[0].item.str.trim().length <= 2 && /^=\s*\S/.test(row[1].item.str.trim()) && /=\s*[^=;]+;\s*$/.test(above);
          })() ||
          (bodyH > 0 && leadH <= bodyH * 0.93 && lineH <= bodyH * 0.93);
        // A HANGING caption: its text is set in a block of its own to the
        // right of the label ("Figure 5:" at the margin, every line after
        // the first starting where the first line's text did — a journal's
        // caption style). That left edge is no paragraph's, so a line on it
        // is the caption's whatever the line above looked like: an inline
        // fraction three rows tall opened a gap wider than the leading and
        // ended an eleven-line caption after three, the other eight
        // emphasised (a public paper, JMLR layout). Known from the second
        // line; null when the caption does not hang.
        let hangX;
        const hangs = (its) => hangX != null && Math.abs(leftOf(its) - hangX) <= 1.5;
        const noteHang = (its) => {
          if (hangX === undefined) hangX = leftOf(its) > lead.item.transform[4] + leadH * 2 ? leftOf(its) : null;
        };
        const endsParagraph = (its) => {
          capL = Math.min(capL, leftOf(its));
          capR = Math.max(capR, rightOf(its));
          return short(its);
        };
        if (capAnchor) {
          // Bounded by the hyperref caption anchor. The anchor is why no
          // arbitrary LINE CAP is needed here: it establishes that this really
          // is a caption, so a long one is not truncated at four lines the way
          // a guessed caption must be.
          //
          // It does NOT remove the end conditions. hyperref's anchor marks
          // where a caption STARTS, never where it stops, so everything below
          // still has to decide where the caption ends — and on a paper whose
          // captions are set at body size and body leading, gap and size alone
          // do not separate the caption from the paragraph under it. Dropping
          // the prose and run-in-heading guards here re-opened exactly the
          // body-swallowing case the geometric branch documents as F2, with
          // whole paragraphs marked `caption-absorb` and losing emphasis —
          // invisible to whyskip, because `caption-absorb` is a reason.
          let prevY = lead.item.transform[5];
          for (let m = k + 1; m < lines.length; m++) {
            const bandM = lines[m].items.filter(inBand);
            if (!bandM.length) continue;
            const curY = bandM[0].item.transform[5];
            const lineH = Math.max(...bandM.map((p) => p.item.height || 0)) || lines[m].h;
            // A sub-height row between the caption's lines is not one of
            // them: an axis label the figure let fall onto the caption, a
            // superscript's own row. It neither ends the caption nor moves
            // the pitch (R55: two captions' second lines were emphasised).
            if (lineH < leadH * 0.75) continue;
            // ...and so is a short fragment in another face set well inside
            // the caption's measure: a plot's axis label ("P_T (GeV/c)")
            // fallen between the caption's lines (R55, a REVTeX paper).
            const bandT = bandM.filter((p) => !foreign(p)); // the line less the foreign items, for the text tests
            if (!bandT.length) continue;
            if (globalThis.__fxDebug && globalThis.__fxTitleProbe && lead.item.str.includes(globalThis.__fxTitleProbe)) {
              (globalThis.__fxCapTrace ??= []).push({ text: lineText(bandT).slice(0, 50), prevY, curY, leadH, lineH: Math.max(...bandM.map((p) => p.item.height || 0)) || lines[m].h, ranOn, lastFull, lastShort: !!lastShort, nextToFirst, capLead: isCaptionLead(bandT[0].item.str.trim()), ref: REF_PROSE.test(bandT.map((p) => p.item.str).join(" ")), bold: isBold(bandT[0]), broke: !!(lastShort && brokeOff(lastShort, bandT)), under: bodyUnder(bandT) });
            }
            // A line that ran on ("… at RHIC. The") cannot have ended the
            // caption, so a wider pitch after it is still the caption's own
            // leading (R55, a REVTeX caption set at 1.36).
            const hung = hangs(bandM.filter((p) => (p.item.height || 0) >= leadH * 0.75)) && prevY - curY <= Math.max(leadH, lineH) * 2.6;
            if (prevY - curY <= 0 || (prevY - curY > Math.max(leadH, lineH) * (ranOn ? 1.5 : 1.35) && !hung)) break; // gap
            if (Math.abs(lineH - leadH) > leadH * 0.2) break; // size change
            if (isCaptionLead(bandT[0].item.str.trim()) && !ranOn) break; // next caption
            // A new in-text reference sentence ("Figure 8 shows …") is body
            // prose, not caption continuation.
            if (REF_PROSE.test(bandT.map((p) => p.item.str).join(" ")) && !ranOn) break;
            // A bold run-in heading opens a new body paragraph below the
            // caption — stop before swallowing it (captionPart: unless the
            // bold lead is the caption's own).
            if (isBold(bandT[0]) && !captionPart(bandT, lineH, prevText)) break;
            if (!lastFull && !hung) break; // the previous line ended the caption
            if (lastShort && brokeOff(lastShort, bandT) && !hung) break;
            if (nextToFirst && !ranOn && bodyUnder(bandT)) break; // the paragraph under a centred caption
            nextToFirst = false;
            noteHang(bandT);
            for (const p of bandM) { skip.add(p.div); dbg(p.div, "caption-absorb"); }
            lastShort = endsParagraph(bandT) ? bandT : null;
            lastFull = !lastShort || runsOn(bandT);
            ranOn = runsOn(bandT);
            prevText = lineText(bandT);
            prevY = curY;
          }
        } else {
          // Baselines of the caption's OWN items: a line group can carry other
          // text on nearly the same baseline (a table's small labels just above
          // a caption), and its y then made a normal caption pitch look like a
          // paragraph break.
          let prevY = lead.item.transform[5];
          // Absorb the caption's own continuation lines only. A tighter gap
          // and the short-last-line end (above) stop the sweep before the body
          // paragraph that follows; never past twelve lines.
          for (let m = k + 1, absorbed = 0; m < lines.length && absorbed < (hangX != null ? 20 : 12); m++) {
            const bandM = lines[m].items.filter(inBand);
            if (!bandM.length) continue;
            // A paragraph break (the body paragraph after the caption) shows a
            // slightly larger gap than caption-internal leading; 1.3× catches it
            // while sparing tight multi-line captions (F2: stop eating body).
            const curY = bandM[0].item.transform[5];
            // A sub-height row between the caption's lines (an axis label
            // fallen onto the caption, a superscript's row) is skipped, as
            // in the anchored branch above.
            // The line's height IN THIS COLUMN, as the anchored branch reads
            // it: a group's height is the row's over both columns, and a
            // body line of the other column grouped onto a caption's second
            // line read as a size change — the caption's first line kept,
            // its second and third emphasised (R62, a private paper).
            const lineH = Math.max(...bandM.map((p) => p.item.height || 0)) || lines[m].h;
            if (lineH < leadH * 0.75) continue;
            const bandT = bandM.filter((p) => !foreign(p)); // the line less the foreign items, for the text tests
            if (!bandT.length) continue;
            if (globalThis.__fxDebug && globalThis.__fxTitleProbe && lead.item.str.includes(globalThis.__fxTitleProbe)) {
              (globalThis.__fxCapTrace ??= []).push({ text: lineText(bandT).slice(0, 50), prevY, curY, leadH, lineH, ranOn, lastFull, lastShort: !!lastShort, nextToFirst, capLead: isCaptionLead(bandT[0].item.str.trim()), ref: REF_PROSE.test(bandT.map((p) => p.item.str).join(" ")), bold: isBold(bandT[0]), broke: !!(lastShort && brokeOff(lastShort, bandT)), under: bodyUnder(bandT) });
            }
            // ...wider after a line that ran on, as in the anchored branch.
            const hung = hangs(bandM.filter((p) => (p.item.height || 0) >= leadH * 0.75)) && prevY - curY <= Math.max(leadH, lineH) * 2.6;
            if (prevY - curY > Math.max(leadH, lineH) * (ranOn ? 1.5 : 1.3) && !hung) break; // gap
            if (Math.abs(lineH - leadH) > leadH * 0.2) break; // size change
            if (isCaptionLead(bandT[0].item.str.trim()) && !ranOn) break; // next caption
            // A new in-text reference sentence ("Figure 8 shows …") is body prose,
            // not caption continuation — stop absorbing here.
            if (REF_PROSE.test(bandT.map((p) => p.item.str).join(" ")) && !ranOn) break;
            // A bold run-in heading ("Evaluating collaborative learning.") opens a
            // new body paragraph below the caption — stop before swallowing it
            // (captionPart: unless the bold lead is the caption's own).
            if (isBold(bandT[0]) && !captionPart(bandT, lineH, prevText)) break;
            if (!lastFull && !hung) break; // the previous line ended the caption
            if (lastShort && brokeOff(lastShort, bandT) && !hung) break;
            if (nextToFirst && !ranOn && bodyUnder(bandT)) break; // the paragraph under a centred caption
            nextToFirst = false;
            noteHang(bandT);
            for (const p of bandM) { skip.add(p.div); dbg(p.div, "caption-absorb"); }
            lastShort = endsParagraph(bandT) ? bandT : null;
            lastFull = !lastShort || runsOn(bandT);
            ranOn = runsOn(bandT);
            prevText = lineText(bandT);
            prevY = curY;
            absorbed++;
          }
        }
      }
    }
    // A paragraph's last line, given back. The line a sentence runs on to
    // before its display — "…, we define", "yielding objective", "the
    // following update equations:" — was kept with the display under it by
    // whichever rule took the display (a row of an equation, a table's run,
    // a figure's labels): a dozen lines over three public papers. It is the
    // paragraph's own by the line above it (continuesAbove: full, prose, in
    // this face, its sentence unfinished), starts at the column's edge, holds
    // two lowercase words and no cell's gap. Only its words are given back;
    // the mathematics on it stays where it was.
    // An IDENTIFIER on a listing's assignment line: "<name> := 1", "<name> :=
    // <name> * x (mod n)" with the name in the text italic, a word like any
    // other to the candidate filter. The line carries an assignment sign and
    // no prose beside its names (one lowercase word at most).
    for (const ln of lines) {
      const text = ln.items.map((p) => p.item?.str ?? "").join(" ");
      if (!/:=|←/.test(text)) continue;
      const names = ln.items.filter((p) => p.item?.transform && isItalic(p) && /^[A-Za-z][A-Za-z0-9_]*$/.test(p.item.str.trim()) && !skip.has(p.div));
      if (!names.length) continue;
      const rest = ln.items.filter((p) => p.item?.transform && !names.includes(p));
      if (lowerWords(rest) > 1) continue;
      for (const p of names) { skip.add(p.div); protect.add(p.div); dbg(p.div, "line-formula"); }
    }
    // A caption's NOTE: a line right under a caption, set a size below both
    // the caption and the body ("An overview of … is presented in Section
    // 3.4", left-aligned under a centred "Figure 2: …"). It is no line of
    // the caption by its face or its alignment, and was processed as body
    // above the paragraph that resumes under it. Up to three such lines.
    if (bodyH > 0) {
      const sidesN = twoColumn ? [[vx0, centerX], [centerX, vx0 + pageW]] : [[vx0, vx0 + pageW]];
      const noted = new Map(); // line -> its height: a note runs across the gutter under a table narrower than the page
      for (const [bx0, bx1] of sidesN) {
        const inBand = (l) => l.items.filter((p) => p.item?.transform && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str) && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
        let run = 0; // note lines taken under the current caption
        let above = null; // the nearest line above in the band: { y, cap: caption height or 0 }
        for (const ln of lines) {
          const band = inBand(ln);
          if (!band.length) continue;
          const hh = Math.max(...band.map((p) => p.item.height || 0));
          // (...and a TABLE's note the same way: a line a size below the table's
          // own, right under its last row — kept with the table by the block
          // grouping until the page was read as two columns.)
          const isCap = band.every((p) => blockWhy.get(p.div) === "caption") ||
            band.every((p) => skip.has(p.div) && /^(?:table-|blk-table|line-cells)/.test(blockWhy.get(p.div) || ""));
          if (isCap) { above = { y: ln.y, cap: hh }; run = 0; continue; }
          const note = above && above.cap > 0 && run < 3 && above.y - ln.y > 0 && above.y - ln.y <= hh * 2.2 &&
            hh <= bodyH * 0.95 && hh <= above.cap * 0.95 && hh >= bodyH * 0.75 && !band.some((p) => skip.has(p.div));
          if (note) {
            for (const p of band) { skip.add(p.div); dbg(p.div, "caption"); }
            // (the small capitals and marks riding on it too)
            for (const p of ln.items) if (p.item?.transform && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1 && !skip.has(p.div) && (p.item.height || 0) <= hh) { skip.add(p.div); dbg(p.div, "caption"); }
            above = { y: ln.y, cap: above.cap };
            noted.set(ln, hh);
            run++;
          } else if (above && above.cap > 0 && Math.abs(hh - above.cap) <= above.cap * 0.05 && above.y - ln.y > 0 && above.y - ln.y <= hh * 2.2 && hh < bodyH * 0.95) {
            // a line at the table's own size right under it: a cell's wrapped
            // tail the row tests left to the rule pass — still the table
            above = { y: ln.y, cap: above.cap };
          } else above = null;
        }
      }
      // The rest of a noted line, across the gutter: the same line at the
      // same size is the same note.
      for (const [ln, hh] of noted) {
        for (const p of ln.items) if (p.item?.transform && p.item.str.trim() && !skip.has(p.div) && (p.item.height || 0) <= hh * 1.05) { skip.add(p.div); dbg(p.div, "caption"); }
      }
    }
    // An italic LABEL inside its paragraph — "… <word>. <Two words>: <word> …" —
    // where a sibling label that happens to open a line was kept as an
    // italic run-in: the same label, kept the same. Two of three in one
    // closing paragraph were emphasised beside the third (a private paper).
    // Only beside such a sibling, after a sentence's end and before upright
    // text: an italic phrase before a colon is otherwise a sentence's words.
    {
      const LABEL = /^[A-ZÀ-Ý][A-Za-zÀ-ɏ-]*(?:\s+[A-Za-zÀ-ɏ-]+){0,3}:$/;
      const sibling = lines.some((ln) => ln.items.some((p) => blockWhy.get(p.div) === "runin-ital" && LABEL.test(p.item.str.trim())));
      if (sibling) {
        for (const ln of lines) {
          const row = ln.items.filter((p) => p.item.str.trim()).sort((a, b) => a.item.transform[4] - b.item.transform[4]);
          for (let k = 1; k + 1 < row.length; k++) {
            const p = row[k];
            if (skip.has(p.div) || !isItalic(p) || !LABEL.test(p.item.str.trim())) continue;
            const prev = row[k - 1], next = row[k + 1], h = p.item.height || 8;
            if (!/[.!?]["”’)]?$/.test(prev.item.str.trim()) || isItalic(next)) continue;
            if (p.item.transform[4] - (prev.item.transform[4] + (prev.item.width ?? 0)) > h * 1.5) continue;
            if (next.item.transform[4] - (p.item.transform[4] + (p.item.width ?? 0)) > h * 1.5) continue;
            skip.add(p.div); protect.add(p.div); dbg(p.div, "runin-ital");
          }
        }
      }
    }
    const TAIL_RELEASE = new Set(["row-eqn", "blk-eqn", "blk-figlabel", "table-aligned", "line-formula", "line-cells", "line-cells-wide", "table-region", "blk-heading", "fig-body"]);
    for (const ln of lines) {
      const sides = twoColumn ? [[vx0, centerX], [centerX, vx0 + pageW]] : [[vx0, vx0 + pageW]];
      for (const [bx0, bx1] of sides) {
        const band = ln.items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
        const words = band.filter((p) => !isMath(p) && !isSpecial(p) && !isBold(p) && /[a-zà-ÿ]{2}/.test(p.item.str));
        if (!words.length || !words.some((p) => skip.has(p.div))) continue;
        if (words.some((p) => skip.has(p.div) && !TAIL_RELEASE.has(blockWhy.get(p.div)))) continue;
        // One word of text between two displays ("Therefore:", or "have," as a
        // sentence's end): at the column's edge, in the body's size, alone on
        // its line, mathematics right under it.
        // (But for a tall sign of the display below, grouped onto the line.)
        if (words.length === 1 && band[0] === words[0] && band.every((p) => p === words[0] || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)) &&
            blockWhy.get(band[0].div) === "blk-figlabel" && /^[A-Za-zÀ-ɏ]{4,}[,:]$/.test(band[0].item.str.trim()) && !isItalic(band[0])) {
          const h = band[0].item.height || 8;
          const under = lines.filter((l) => l.y < ln.y - h * 0.3 && ln.y - l.y <= h * 2.6).flatMap((l) => l.items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1));
          if (bodyH > 0 && Math.abs(h - bodyH) < bodyH * 0.03 && Math.abs(band[0].item.transform[4] - Math.max(bx0, bandLeft(bx0, bx1))) < h * 0.3 &&
              under.length >= 3 && !under.some((p) => !isMath(p) && !isSpecial(p) && (p.item.str.match(/[A-Za-zÀ-ɏ]{3,}/g) ?? []).some((w) => !MATH_OP.test(w)))) {
            for (const p of words) { skip.delete(p.div); protect.delete(p.div); blockWhy.delete(p.div); if (globalThis.__fxDebug) delete p.div.dataset.fxWhy; }
            continue;
          }
        }
        const lowers = words.flatMap((p) => p.item.str.trim().split(/\s+/)).filter((w) => /^[a-zà-ÿ]{2,}[.,;:]?$/.test(w)).length; // "as follows:" is two
        const anyWords = words.flatMap((p) => p.item.str.trim().split(/\s+/)).filter((w) => /^[A-Za-zÀ-ɏ][a-zà-ÿ]{2,}[.,;:]?$/.test(w)).length;
        if (lowers < 1 && anyWords < 2) continue;
        // A cell's gap between its words rules the line out — except under a
        // display, where an inline symbol between two runs of words opens one
        // ("Note that L is only applied to …"); there, four heights.
        const cellGaps = maxCells([{ items: words }]) >= 2;
        const sortedW = words.slice().sort((p, q) => p.item.transform[4] - q.item.transform[4]);
        const wideGaps = sortedW.some((p, n) => n > 0 && p.item.transform[4] - (sortedW[n - 1].item.transform[4] + (sortedW[n - 1].item.width ?? 0)) > (p.item.height || 8) * 4);
        if (cellGaps && wideGaps) continue; // one, for "We compute" over its display; two for a paragraph's tail (below) // between its WORDS: a formula on the line spaces its own glyphs
        const widest = words.reduce((a, b) => ((b.item.width || 0) > (a.item.width || 0) ? b : a));
        const left = band.reduce((a, b) => (b.item.transform[4] < a.item.transform[4] ? b : a));
        // ...or it OPENS on the display: a short clause of its own, "Now we
        // compute", "By <name>'s inequality, then", words from the line's
        // start with at most a glyph or two beside them, and under it a row
        // of mathematics with a relation in it (not a table's numbers).
        const belowBand = (() => {
          for (let m = lines.indexOf(ln) + 1; m < lines.length; m++) {
            const b2 = lines[m].items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1 && (p.item.height || 0) >= (widest.item.height || 8) * 0.75);
            if (b2.length) return lines[m].y < ln.y && ln.y - lines[m].y <= (widest.item.height || 8) * 3.2 ? b2 : null;
          }
          return null;
        })();
        // (From the column's edge, or a paragraph's indent in: a fraction's
        // numerator of three names stands centred over its bar, and one was
        // given back as "a clause opening its display" — a private paper.)
        const opensDisplay = !!belowBand && band.length - words.length <= 2 &&
          sortedW[0].item.transform[4] <= Math.max(bx0, bandLeft(bx0, bx1)) + (widest.item.height || 8) * 2.5 &&
          // (no operator of its own: "<name> − <name>" over a fraction bar is the display)
          !band.some((p) => !words.includes(p) && /[=+−×·∑∫≤≥<>/]/.test(p.item.str)) && words.flatMap((p) => p.item.str.trim().split(/\s+/)).length >= 2 &&
          /[=≤≥∑∫∈<>≈]/.test(belowBand.map((p) => p.item.str).join("")) &&
          belowBand.filter((p) => isMath(p) || isSpecial(p) || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)).length >= belowBand.length * 0.6 &&
          !words.some((p) => /^(?:table-|line-cells)/.test(blockWhy.get(p.div) || "") && blockWhy.get(p.div) !== "table-region");
        // ...or it is the END of a paragraph begun on the page or column
        // before: the first line of its column, opening lowercase and closing
        // its sentence ("…jority class." under nothing, kept as a figure's
        // label). Nothing stands above it within three heights.
        const colTop = /^[a-zà-ÿ]/.test(lineText(words)) && /[a-zà-ÿ0-9)][.!?]\s*$/.test(lineText(band)) && lowers >= 1 &&
          !lines.some((l) => l !== ln && l.y > ln.y && l.y - ln.y <= (widest.item.height || 8) * 3 &&
            l.items.some((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1));
        if (colTop) { for (const p of words) { if (skip.has(p.div)) { skip.delete(p.div); protect.delete(p.div); blockWhy.delete(p.div); if (globalThis.__fxDebug) delete p.div.dataset.fxWhy; } } continue; }
        // ...or it is the column's first line under a figure's CAPTION, kept
        // as the figure's: at the body's size, three lowercase words, a
        // caption right above it in its column and the paragraph's next line,
        // processed, right below.
        if (bodyH > 0 && (widest.item.height || 0) >= bodyH * 0.95 && lowers >= 3 && !wideGaps &&
            words.every((p) => !skip.has(p.div) || blockWhy.get(p.div) === "fig-body")) {
          const hh = widest.item.height || 8;
          const inBand = (l) => l.items.filter((p) => p.item?.transform && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str) && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
          let up = null, down = null;
          for (const l of lines) {
            if (l === ln) continue;
            const b2 = inBand(l);
            if (!b2.length) continue;
            if (l.y > ln.y && l.y - ln.y <= hh * 2.6 && (!up || l.y < up.y)) up = { y: l.y, b: b2 };
            if (l.y < ln.y && ln.y - l.y <= hh * 1.6 && (!down || l.y > down.y)) down = { y: l.y, b: b2 };
          }
          if (up && down && up.b.every((p) => blockWhy.get(p.div) === "caption") &&
              down.b.every((p) => !skip.has(p.div)) && Math.abs((down.b[0].item.height || 0) - hh) < 0.6 &&
              Math.abs(Math.min(...down.b.map((p) => p.item.transform[4])) - left.item.transform[4]) < hh * 2) {
            for (const p of words) { if (skip.has(p.div)) { skip.delete(p.div); protect.delete(p.div); blockWhy.delete(p.div); if (globalThis.__fxDebug) delete p.div.dataset.fxWhy; } }
            continue;
          }
        }
        // ...or it is the first line of the paragraph UNDER a display, taken
        // into the run that kept the display as a table ("Note that … is only
        // applied to …", "where P ∈ … is the collection of all …"): a row of
        // mathematics with a relation right above it, four lowercase words,
        // no cell's gap between its words.
        // (Every row within three heights above: a display's last row may be
        // a limit or an index set with no relation of its own.)
        const aboveBand = (() => {
          const out = [];
          for (let m = lines.indexOf(ln) - 1; m >= 0; m--) {
            if (lines[m].y <= ln.y) continue;
            if (lines[m].y - ln.y > (widest.item.height || 8) * 3.2) break;
            out.push(...lines[m].items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1 && (p.item.height || 0) >= (widest.item.height || 8) * 0.75));
          }
          return out.length ? out : null;
        })();
        // (From the column's edge or an indent in: a description CELL beside its
        // symbol cell starts mid-column, under the row of symbols above it.)
        const underDisplay = !!aboveBand && lowers >= 4 && sortedW[0].item.transform[4] <= Math.max(bx0, bandLeft(bx0, bx1)) + (widest.item.height || 8) * 2.5 && /[=≤≥∑∫∈<>≈]/.test(aboveBand.map((p) => p.item.str).join("")) &&
          aboveBand.filter((p) => isMath(p) || isSpecial(p) || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)).length >= aboveBand.length * 0.7 &&
          words.every((p) => !skip.has(p.div) || /^table-aligned$|^row-eqn$/.test(blockWhy.get(p.div) || ""));
        // (Not a numbered line of a listing: "4  Compute … on labeled" under
        // "for t = 1 to T do" is an algorithm's step — the first version gave one back.)
        const numbered = band.some((p) => /^\d{1,3}:?$/.test(p.item.str.trim()) && p.item.transform[4] < sortedW[0].item.transform[4]);
        if (underDisplay && !wideGaps && !numbered) { for (const p of words) { if (skip.has(p.div)) { skip.delete(p.div); protect.delete(p.div); blockWhy.delete(p.div); if (globalThis.__fxDebug) delete p.div.dataset.fxWhy; } } continue; }
        if (cellGaps) continue;
        // ...nor is a line whose items stand a column apart, whatever they
        // are: a cell's wrapped last line beside its row's citation cell
        // ("[N]" | "<two words>.") read as the tail of the full cell line
        // above it (two private papers' tables).
        {
          const all = band.slice().sort((p, q) => p.item.transform[4] - q.item.transform[4]);
          if (all.some((p, n) => n > 0 && p.item.transform[4] - (all[n - 1].item.transform[4] + (all[n - 1].item.width ?? 0)) > (widest.item.height || 8) * 4)) continue;
        }
        // A FIGURE's reason is given up only for body text under body text: at
        // the body's size, the line above it processed. Inside a figure a
        // line of its text sits under a full line of its text too (a
        // full-page figure's listing lost a line to the first version).
        if (words.some((p) => skip.has(p.div) && blockWhy.get(p.div) === "fig-body")) {
          if (!(bodyH > 0) || (widest.item.height || 0) < bodyH * 0.95) continue;
          let prev = null;
          for (let m = lines.indexOf(ln) - 1; m >= 0 && !prev; m--) {
            const b2 = lines[m].items.filter((p) => p.item?.transform && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str) && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
            if (b2.length) prev = b2;
          }
          if (!prev || prev.some((p) => skip.has(p.div))) continue;
        }
        // (Two capitalised words closing a sentence count as its tail: "… scattered across multiple / Technical Specifications (TS).")
        // A tail's words follow what stands before them on the line at a word's
        // distance: a description CELL stands a column gap from its row's
        // symbol cell, and was given back over the row of symbols under it.
        if (!opensDisplay) {
          const before = band.filter((p) => !words.includes(p) && p.item.transform[4] < sortedW[0].item.transform[4]);
          if (before.length) {
            const end = Math.max(...before.map((p) => p.item.transform[4] + (p.item.width ?? 0)));
            if (sortedW[0].item.transform[4] - end > (widest.item.height || 8) * 1.4) continue;
          }
        }        if (!opensDisplay && lowers < 2 && !(anyWords >= 2 && /[.!?]\s*$/.test(lineText(band)))) continue;
        if (!opensDisplay && !continuesAbove(ln, { item: { height: widest.item.height, transform: left.item.transform } }, bx0, bx1)) continue;
        // A TABLE's reason is given up only above a display: a wordy cell's
        // second line sits under a full first line too (a prompt quoted in a
        // ruled table, a public paper — two cell lines were given back).
        // The line under this one must be mathematics, not more words.
        if (!opensDisplay && words.some((p) => skip.has(p.div) && /^(?:table-|line-cells)/.test(blockWhy.get(p.div) || ""))) {
          let below = null;
          for (let m = lines.indexOf(ln) + 1; m < lines.length && !below; m++) {
            const b2 = lines[m].items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1 && (p.item.height || 0) >= (widest.item.height || 8) * 0.75);
            if (b2.length) below = b2;
          }
          if (!below || below.filter((p) => isMath(p) || isSpecial(p) || !/[A-Za-zÀ-ɏ]{2}/.test(p.item.str)).length < below.length * 0.6) continue;
        }
        for (const p of words) {
          if (!skip.has(p.div)) continue;
          // ...but not a theorem environment's italic lead on it: the line
          // was kept whole by a block before the lead rules saw it, and given
          // back whole, "Proof." went with its sentence (found by the read).
          if (isItalic(p) && /^(?:Proof|Remarks?|Note|Examples?|Definition|Claim|Lemma|Theorem|Corollary|Proposition|Sketch)\b[^.]{0,40}\.$/.test(p.item.str.trim())) { dbg(p.div, "runin-ital"); continue; }
          skip.delete(p.div);
          protect.delete(p.div);
          blockWhy.delete(p.div);
          if (globalThis.__fxDebug) delete p.div.dataset.fxWhy;
        }
      }
    }
    // The rest of a row of NUMBERS. Four or more purely numeric items on one
    // baseline, each a cell's width from the next, are a table's data row
    // whatever kept them (a results table at the head of a page had its six
    // score columns kept as a heading's line and the method and backbone
    // names beside them emphasised — a public paper, ICCV layout). A short
    // item on that baseline standing a cell's gap clear of its neighbours is
    // the row's label. A body line of the other column sharing the baseline
    // is longer than a label, or touches its neighbours.
    for (const ln of lines) {
      // Full-height items only: a header's subscripts ("AP" over "50") stand
      // against their cell and would close its gap.
      const rowH = Math.max(...ln.items.map((p) => p.item?.height || 0));
      const row = ln.items.filter((p) => p.item?.transform && p.item.str.trim() && (p.item.height || 0) >= rowH * 0.8).sort((a, b) => a.item.transform[4] - b.item.transform[4]);
      if (row.length < 5) continue;
      const numeric = (p) => /^[\d.,%+\-−–±()\s]*\d[\d.,%+\-−–±()\s]*$/.test(p.item.str);
      const gapTo = (a, b) => b.item.transform[4] - (a.item.transform[4] + (a.item.width ?? 0));
      const wide = (a, b) => gapTo(a, b) > Math.max(a.item.height || 8, b.item.height || 8) * 1.4;
      let cells = 0;
      for (let n = 0; n < row.length; n++) {
        // ...or kept already and a word or two long: a header row's "AP" six times over.
        const cell = numeric(row[n]) || (skip.has(row[n].div) && row[n].item.str.trim().split(/\s+/).length <= 2);
        if (cell && (n === 0 || wide(row[n - 1], row[n])) && (n === row.length - 1 || wide(row[n], row[n + 1]))) cells++;
      }
      if (cells < 4) continue;
      for (let n = 0; n < row.length; n++) {
        const p = row[n];
        if (skip.has(p.div) || numeric(p)) continue;
        if (p.item.str.trim().split(/\s+/).length > 6) continue; // "<Method> w <variant> [20]" is five
        // ...nor does it open on a list's number.
        if (/^\d{1,2}[.)]\s/.test(p.item.str.trim())) continue;
        // A label names; three lowercase words running are a sentence's.
        if ((p.item.str.match(/(?:^|\s)[a-zà-ÿ]{2,}(?=[\s.,;:]|$)/g) ?? []).length >= 3) continue;
        if ((n > 0 && !wide(row[n - 1], p)) || (n < row.length - 1 && !wide(p, row[n + 1]))) continue;
        // ...and not the other column's paragraph ending on this baseline:
        // "lion FLOPs)." and "achieves almost", a sentence's last words under
        // a full line of it, were kept as labels of the table beside them.
        if (globalThis.__fxDebug && globalThis.__fxTitleProbe && p.item.str.includes(globalThis.__fxTitleProbe)) {
          (globalThis.__fxCapTrace ??= []).push({ why: "row-numeric", text: p.item.str.slice(0, 30), cells, n, row: row.map((q) => q.item.str.slice(0, 10)) });
        }
        const px = p.item.transform[4];
        const [sx0, sx1] = twoColumn ? (px < centerX ? [vx0, centerX] : [centerX, vx0 + pageW]) : [vx0, vx0 + pageW];
        if (/[.;:][”’"')\]]*\s*$/.test(p.item.str.trim()) || continuesAbove(ln, p, sx0, sx1)) continue;
        // ...nor words of a sentence with a subscript between them and the
        // next: clear of EVERY item on the row, the small ones too.
        const every = ln.items.filter((q) => q !== p && q.item?.transform && q.item.str.trim());
        const pEnd = px + (p.item.width ?? 0), ph = p.item.height || 8;
        if (every.some((q) => { const qx = q.item.transform[4], qEnd = qx + (q.item.width ?? 0); return (qx >= pEnd ? qx - pEnd : px - qEnd) < ph * 1.0 && Math.abs(q.item.transform[5] - p.item.transform[5]) < ph; })) continue;
        skip.add(p.div);
        dbg(p.div, "row-numeric");
      }
    }
    // A label BETWEEN a table's rows: "<Group> methods" alone on its row,
    // the header's cells kept on the row above and a data row's on the row
    // below (a public paper, ICCV layout — the second such label of the
    // table was kept by the aligned run, the first emphasised). A word or a
    // few, and both neighbouring rows, a line pitch away, are rows of kept
    // cells.
    const cellRow = (ln) => {
      const its = ln.items.filter((p) => p.item?.transform && p.item.str.trim());
      return its.length >= 4 && its.filter((p) => skip.has(p.div)).length >= its.length * 0.8;
    };
    for (let k = 1; k + 1 < lines.length; k++) {
      const row = lines[k].items.filter((p) => p.item?.transform && p.item.str.trim());
      const open = row.filter((p) => !skip.has(p.div));
      if (!open.length || open.length > 2 || row.length > 3) continue;
      if (open.map((p) => p.item.str).join(" ").trim().split(/\s+/).length > 4) continue;
      const h = Math.max(...row.map((p) => p.item.height || 0)) || 8;
      if (Math.abs(lines[k - 1].y - lines[k].y) > h * 1.8 || Math.abs(lines[k].y - lines[k + 1].y) > h * 1.8) continue;
      if (!cellRow(lines[k - 1]) || !cellRow(lines[k + 1])) continue;
      // ...of a TABLE: numbers on one of them, and the label ends as a label
      // does. A clause before its display ("… the distribution:") sits
      // between two rows of kept mathematics just the same.
      const numbers = (ln) => ln.items.filter((p) => /^[\d.,%+\-−–±()\s]*\d[\d.,%+\-−–±()\s]*$/.test(p.item?.str || "") && (p.item.height || 0) >= h * 0.8).length;
      if (numbers(lines[k - 1]) + numbers(lines[k + 1]) < 3 || /[.:,;]\s*$/.test(open.at(-1).item.str.trim())) continue;
      for (const p of open) { skip.add(p.div); dbg(p.div, "table-label"); }
    }
    // A small line that is one of a STACK whose other lines are kept: the first
    // line of a figure's legend, a label's first line over its second, in the
    // same face and size, a line pitch away, starting or centred at the same x
    // (R73, two public papers). A few words, under the body's size: prose set
    // small runs longer, and its neighbours are open like itself.
    if (dominant > 0) {
      const STACKED = new Set(["table-aligned", "table-region", "table-label", "row-numeric", "line-cells", "line-cells-wide", "fig-body", "blk-figlabel"]);
      const small = items.filter((p) => p.item?.transform && p.item.str.trim() && (p.item.height || 0) < dominant * 0.92 && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str));
      const kept = small.filter((p) => skip.has(p.div) && STACKED.has(blockWhy.get(p.div)));
      for (const p of small) {
        const h = p.item.height, [x, y] = [p.item.transform[4], p.item.transform[5]], w = p.item.width ?? 0;
        if (skip.has(p.div) || p.item.str.trim().split(/\s+/).length > 6 || /[.:;,]\s*$/.test(p.item.str)) continue;
        // Alone on its row, but for what stands a column away.
        if (items.some((q) => q !== p && q.item?.transform && q.item.str.trim() && Math.abs(q.item.transform[5] - y) < h * 0.5 &&
          q.item.transform[4] < x + w + h * 1.2 && q.item.transform[4] + (q.item.width ?? 0) > x - h * 1.2)) continue;
        const mate = kept.some((q) => q.item.fontName === p.item.fontName && Math.abs((q.item.height || 0) - h) < h * 0.03 &&
          Math.abs(q.item.transform[5] - y) > h * 0.8 && Math.abs(q.item.transform[5] - y) < h * 1.5 &&
          (Math.abs(q.item.transform[4] - x) < h * 0.2 || Math.abs(q.item.transform[4] + (q.item.width ?? 0) / 2 - x - w / 2) < h * 0.2));
        if (mate) { skip.add(p.div); dbg(p.div, "table-label"); }
      }
    }
    // A display's last row, "where μ = W h + b": one connective and then
    // mathematics, set in from the column's edge under a row of the display
    // (a public paper, ICLR layout — "where" emphasised on the last row of
    // three displays). A sentence that opens "where f is the …" starts at
    // the edge and goes on in words.
    {
      const CONNECTIVE = /^(?:where|and|with|for|if|otherwise|or|when|whenever|at|on)$/;
      const EQ_WHY = new Set(["row-eqn", "blk-eqn", "line-formula"]);
      const sides = twoColumn ? [[vx0, centerX], [centerX, vx0 + pageW]] : [[vx0, vx0 + pageW]];
      for (let k = 1; k < lines.length; k++) {
        for (const [bx0, bx1] of sides) {
          const band = lines[k].items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1)
            .sort((a, b) => a.item.transform[4] - b.item.transform[4]);
          if (band.length < 4) continue;
          const wordy = band.filter((p) => !isMath(p) && /[A-Za-zÀ-ɏ]{2}/.test(p.item.str) && !MATH_OP_SPAN.test(p.item.str.trim().replace(/[()]/g, "")));
          if (wordy.length !== 1 || skip.has(wordy[0].div) || !CONNECTIVE.test(wordy[0].item.str.trim())) continue;
          // ...or anywhere on a row whose other items the display already holds ("… , where z ∼ p(z|x)").
          const others = band.filter((p) => p !== wordy[0]);
          if (others.filter((p) => skip.has(p.div) && EQ_WHY.has(blockWhy.get(p.div))).length >= others.length * 0.6) { skip.add(wordy[0].div); dbg(wordy[0].div, "row-eqn"); continue; }
          // ...or in the MIDDLE of a row set in from the edge that holds nothing
          // else but glyphs ("… , where z ∼ p(z|x)" closing a display).
          if (wordy[0] !== band[0]) {
            const h0 = band[0].item.height || 8;
            if (others.length >= 4 && /[=≤≥∈<>≈∼]/.test(band.map((p) => p.item.str).join("")) && band[0].item.transform[4] >= Math.max(bx0, bandLeft(bx0, bx1)) + h0 * 2) { skip.add(wordy[0].div); dbg(wordy[0].div, "row-eqn"); }
            continue;
          }
          if (!/[=≤≥∈<>≈∼]/.test(band.map((p) => p.item.str).join(""))) continue;
          const h = band[0].item.height || 8;
          if (band[0].item.transform[4] < Math.max(bx0, bandLeft(bx0, bx1)) + h * 2) continue;
          let above = null;
          for (let m = k - 1; m >= 0 && !above; m--) {
            const b2 = lines[m].items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1 && (p.item.height || 0) >= h * 0.75);
            if (b2.length) above = { y: lines[m].y, items: b2 };
          }
          if (!above || above.y - lines[k].y > h * 2.6) continue;
          if (above.items.filter((p) => skip.has(p.div) && EQ_WHY.has(blockWhy.get(p.div))).length < above.items.length * 0.6) continue;
          skip.add(wordy[0].div);
          dbg(wordy[0].div, "row-eqn");
        }
      }
    }
    // A footnote the block grouping JOINED to the paragraph above it. The
    // block rule above reads a block's average size, and a note set a point
    // under the body at the body's leading falls into the body's block:
    // thirteen rows averaging 9.7 on 10, no footnote to that rule — a
    // starred "Corresponding authors", a copyright note, a superscripted
    // remark, all emphasised (four public papers). By rows instead: the
    // small lines at the foot of a column, up to the first body-size line
    // above them, within the page's last 30%, under body text. A note
    // announces itself — a marker of its own before its first word, a
    // number, "Copyright" — or stands a wider skip under the text.
    if (dominant > 0) {
      const sides = twoColumn ? [[vx0, centerX], [centerX, vx0 + pageW]] : [[vx0, vx0 + pageW]];
      const refsHere = this.#refsBoxes?.get(pageNumber);
      for (const [bx0, bx1] of sides) {
        const colLines = [];
        for (const ln of lines) {
          const band = ln.items.filter((p) => p.item?.transform && p.item.str.trim() && p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
          const wordy = band.filter((p) => /[A-Za-zÀ-ɏ]{2}/.test(p.item.str));
          // The line's size is its WIDEST item's: one taller token in a note (an
          // address in another face) is not a body line.
          if (wordy.length) colLines.push({ ln, band, wordy, h: wordy.reduce((a, b) => ((b.item.width || 0) > (a.item.width || 0) ? b : a)).item.height || 0 });
        }
        colLines.sort((a, b) => a.ln.y - b.ln.y); // bottom of the page first
        // Furniture at the very foot (a folio, a running foot) is stepped over.
        let s = 0;
        while (s < colLines.length && colLines[s].wordy.every((p) => skip.has(p.div)) && lowerWords(colLines[s].band) < 3) s++;
        const tail = [];
        for (let k = s; k < colLines.length && tail.length < 26; k++) { // an IEEE first page's note runs to twenty lines
          const c = colLines[k];
          if (c.h > dominant * 0.93 || c.h < dominant * 0.6) break;
          tail.push(c);
        }
        if (!tail.length || tail.length >= 26) continue;
        const first = tail.at(-1), above = colLines[s + tail.length];
        if (!above || above.h < dominant * 0.95 || lowerWords(above.band) < 3) continue;
        if (first.ln.y - vy0 > pageH * 0.3) continue;
        const f0 = first.band.reduce((a, b) => (b.item.transform[4] < a.item.transform[4] ? b : a)).item;
        if (refsHere?.some((bx) => f0.transform[5] >= bx.y0 && f0.transform[5] <= bx.y1 && f0.transform[4] >= bx.x0 - 2 && f0.transform[4] <= bx.x1 + 2)) continue;
        const tailWords = tail.reduce((n, c) => n + lowerWords(c.band), 0);
        const firstWord = first.wordy.reduce((a, b) => (b.item.transform[4] < a.item.transform[4] ? b : a)).item;
        const fh = firstWord.height || first.h;
        const marker = items.some((p) => {
          const q = p.item, t = (q?.str || "").trim();
          if (!q?.transform || !/^(?:[•†‡§¶*∗⁎]|\d{1,2})$/.test(t) || (q.height || fh) > fh * 0.9) return false;
          const gap = firstWord.transform[4] - (q.transform[4] + (q.width ?? 0));
          return gap >= -1 && gap <= fh * 1.5 && q.transform[5] - firstWord.transform[5] >= -1 && q.transform[5] - firstWord.transform[5] <= fh;
        });
        const firstText = lineText(first.band);
        const announced = marker || /^(?:[•†‡§¶*∗⁎]|\d{1,3}\.?\s|Copyright\b|©)/.test(firstText);
        const skipAbove = above.ln.y - first.ln.y > Math.max(above.h, first.h) * 1.45;
        if (!announced && (!skipAbove || tailWords < 4 || /^["“„«]/.test(firstText))) continue; // unannounced: prose, under a skip
        for (const c of tail) for (const p of c.band) if (!skip.has(p.div)) { skip.add(p.div); dbg(p.div, "blk-footnote"); }
      }
      // A line of a table's NOTE left between lines of it that were kept: the
      // small line right under one the table rules took, at its left edge and
      // size, stays with it. One line of a note emphasised and the next plain
      // is neither prose nor note (R73, a public paper and a private one).
      const ROW_WHY = /^(?:blk-table|table-aligned|table-note)$/;
      const small = [];
      for (const ln of lines) {
        const its = ln.items.filter((p) => p.item?.transform && p.item.str.trim());
        for (const [bx0, bx1] of sides) {
          const band = its.filter((p) => p.item.transform[4] >= bx0 && p.item.transform[4] < bx1);
          if (!band.length) continue;
          const wide = band.reduce((a, b) => ((b.item.width || 0) > (a.item.width || 0) ? b : a));
          small.push({ y: ln.y, band, wide, h: wide.item.height || 0, x: Math.min(...band.map((p) => p.item.transform[4])), side: bx0 });
        }
      }
      small.sort((a, b) => b.y - a.y);
      for (let k = 1; k < small.length; k++) {
        const c = small[k];
        if (!(c.h > 0) || c.h > Math.max(dominant, bodyH || 0) * 0.92 || skip.has(c.wide.div)) continue; // (a page of table is mostly set small)
        const up = small.slice(0, k).reverse().find((o) => o.side === c.side && o.y - c.y > c.h * 0.5);
        if (!up || up.y - c.y > c.h * 1.45 || Math.abs(up.h - c.h) > c.h * 0.05 || Math.abs(up.x - c.x) > c.h * 0.4) continue;
        if (!skip.has(up.wide.div)) continue;
        // The line above is itself the note: words, not a row of cells. Or the
        // lines above and below are both kept, one of them with the table.
        const kept = (o) => ROW_WHY.test(blockWhy.get(o.wide.div) || "");
        // (Two such lines can follow each other, a two-word entry before a sentence.)
        const next = (from) => {
          const d = small.find((o) => o.side === from.side && from.y - o.y > from.h * 0.5);
          return d && from.y - d.y <= c.h * 1.45 && Math.abs(d.h - c.h) <= c.h * 0.05 && Math.abs(d.x - c.x) <= c.h * 0.4 ? d : null;
        };
        let down = next(c);
        if (down && !skip.has(down.wide.div) && kept(up)) down = next(down);
        const between = !!down && skip.has(down.wide.div) && (kept(up) || kept(down));
        if (!between && !(lowerWords(c.band) >= 3 && kept(up) && lowerWords(up.band) >= 2 && up.band.length <= 4)) continue;
        for (const p of c.band) if (!skip.has(p.div)) { skip.add(p.div); dbg(p.div, "table-note"); }
      }
    }
    // A panel's sub-caption: "(d) <bold lead> baselines (with …)" set under a
    // sub-table, smaller than the body. The label and the bold lead were
    // kept and the roman words after them emphasised (a public paper, ICCV
    // layout). From a lone "(a)"…"(z)" item below body size, everything of
    // that size up to the next wide gap is the panel's caption.
    if (bodyH > 0) {
      for (const ln of lines) {
        const row = ln.items.filter((p) => p.item?.transform && p.item.str.trim()).sort((a, b) => a.item.transform[4] - b.item.transform[4]);
        for (let n = 0; n < row.length; n++) {
          const h = row[n].item.height || 0;
          if (!/^\([a-z]\)$/.test(row[n].item.str.trim()) || !(h > 0) || h > bodyH * 0.92) continue;
          for (let m = n + 1; m < row.length; m++) {
            const prev = row[m - 1].item, cur = row[m].item;
            if (cur.transform[4] - (prev.transform[4] + (prev.width ?? 0)) > h * 3) break;
            if (/^\([a-z]\)$/.test(cur.str.trim())) break;
            if ((cur.height || 0) > bodyH * 0.92) break;
            if (!skip.has(row[m].div)) { skip.add(row[m].div); dbg(row[m].div, "sub-caption"); }
          }
        }
      }
    }
    // A listing by its LINE NUMBERS: three rows or more led by 1, 2, 3 at one
    // x, set under the body's size, with next to no prose in them — and the
    // row over the first, when it closes on a colon ("<Oracle> <name>(…):").
    // Its keywords are roman words between kept symbols, and "if", "return"
    // were emphasised (R73, a private paper). A manuscript's margin numbers
    // stand beside body-sized prose.
    if (dominant > 0) {
      const sideOf = (x) => (twoColumn && x >= centerX ? 1 : 0);
      const small = (its, most) => its.every((p) => (p.item.height || 0) < dominant * 0.95) && lowerWords(its) <= most;
      const numbered = [...gutterNums, ...items].filter((p) => p.item?.transform && /^\d{1,3}$/.test(p.item.str.trim()));
      for (const p0 of numbered) {
        if (p0.item.str.trim() !== "1" || (p0.item.height || 0) >= dominant * 0.9) continue;
        const x = p0.item.transform[4], side = sideOf(x);
        const rowAt = (y, tol) => items.filter((p) => p.item?.transform && p.item.str.trim() && sideOf(p.item.transform[4]) === side && Math.abs(p.item.transform[5] - y) <= tol);
        const h = p0.item.height;
        const run = [p0];
        for (let n = 2; ; n++) {
          const prev = run.at(-1).item;
          const q = numbered.find((p) => p.item.str.trim() === String(n) && Math.abs((p.item.transform[4] + (p.item.width ?? 0)) - (x + (p0.item.width ?? 0))) < 1.5 &&
            prev.transform[5] - p.item.transform[5] > h * 0.8 && prev.transform[5] - p.item.transform[5] < h * 4.5);
          if (!q) break;
          run.push(q);
        }
        if (run.length < 3) continue;
        const bodies = run.map((p) => rowAt(p.item.transform[5], h * 0.45).filter((q) => q !== p && q.item.transform[4] >= x));
        if (!bodies.every((b) => b.length > 0 && small(b, 7)) || bodies.filter((b) => small(b, 4)).length < bodies.length * 0.75) continue;
        const pitch = p0.item.transform[5] - run[1].item.transform[5];
        const above = items.filter((p) => p.item?.transform && p.item.str.trim() && sideOf(p.item.transform[4]) === side && p.item.transform[5] - p0.item.transform[5] > h * 0.6 && p.item.transform[5] - p0.item.transform[5] < pitch * 1.4);
        if (above.length && small(above, 4) && /:\s*$/.test(above.slice().sort((a, b) => a.item.transform[4] - b.item.transform[4]).at(-1).item.str)) bodies.push(above);
        for (const b of bodies) for (const p of b) if (!skip.has(p.div)) { skip.add(p.div); dbg(p.div, "line-algo"); }
      }
      // A line of NAMES set over the body's size — a second title page inside
      // the file, a response letter before its manuscript (R73): commas, and
      // no lowercase word but "and".
      for (const p of items) {
        const t = p.item?.str?.trim() ?? "";
        if (skip.has(p.div) || (p.item.height || 0) < dominant * 1.05 || (t.match(/,/g) || []).length < 2) continue;
        const w = t.split(/[\s,]+/).filter(Boolean);
        // ...under its title, half as large again: the names an acknowledgement
        // lists are the page's body, on a page whose references outweigh it.
        const ph = p.item.height || 8;
        const titled = items.some((q) => q.item?.transform && (q.item.height || 0) >= ph * 1.4 && /[A-Za-zÀ-ɏ]{4}/.test(q.item.str) &&
          q.item.transform[5] > p.item.transform[5] && q.item.transform[5] - p.item.transform[5] < ph * 6);
        // (nor with a line of prose hard above or below it, in its own face)
        const inProse = items.some((q) => q !== p && q.item?.transform && q.item.fontName === p.item.fontName && Math.abs((q.item.height || 0) - ph) < 0.6 &&
          Math.abs(q.item.transform[5] - p.item.transform[5]) > ph * 0.6 && Math.abs(q.item.transform[5] - p.item.transform[5]) < ph * 1.6 && lowerWords([q]) >= 3);
        if (titled && !inProse && w.length >= 5 && w.every((v) => v === "and" || /^[A-ZÀ-Ý]/.test(v))) {
          for (const q of items) if (q.item?.transform && q.item.str.trim() && !skip.has(q.div) && Math.abs(q.item.transform[5] - p.item.transform[5]) < ph * 0.4 && (q.item.height || 0) >= dominant * 1.05) { skip.add(q.div); dbg(q.div, "front-matter"); }
        }
      }
    }
    return { skip, protect, why: blockWhy, leadIn };
  }

  /** Dominant body-text height (weighted by character count). */
  #dominantHeight(pairs) {
    const counts = new Map();
    for (const { item } of pairs) {
      if (!item?.height || !item.str.trim()) continue;
      const bucket = Math.round(item.height * 2) / 2;
      counts.set(bucket, (counts.get(bucket) || 0) + item.str.length);
    }
    let best = 0;
    let height = null;
    for (const [bucket, weight] of counts) {
      if (weight > best) {
        best = weight;
        height = bucket;
      }
    }
    return height;
  }

  /**
   * Does the FIRST family in this stack paint visible ink for a space?
   *
   * Some embedded subset fonts map U+0020 to their `.notdef` glyph — a filled
   * box. The canvas rendering never asks the font for a space (PDF.js positions
   * the next glyph and draws nothing between), but our overlay renders real text
   * in that same face, so every inter-word gap paints as a box and the paragraph
   * becomes unreadable: found on a private paper, where it turned a whole body
   * page into words separated by tofu. No fallback saves us — the face claims
   * coverage of U+0020 (and of U+00A0, measured), so the browser never moves on
   * to the next family in the stack.
   *
   * Measured, not guessed: paint the character and count dark pixels. Cached per
   * family (the answer is a property of the face) and invalidated in
   * refreshFonts, because a probe run before the face has loaded measures the
   * fallback and would cache a false negative for the life of the document.
   */
  #spacePaintsInk(family) {
    if (!family) return false;
    const key = famKey(family);
    // An answer probed before the face loaded is the fallback's, kept only
    // until the face is there: a page laid out in the loaded face is no
    // longer re-processed on the face's arrival (refreshFonts), so it must
    // not be handed the fallback's answer in the meantime either.
    if (this.#spaceInkCache.has(key) && !(this.#spaceInkProvisional.has(key) && this.#faceLoaded(family))) {
      return this.#spaceInkCache.get(key);
    }
    const loaded = this.#faceLoaded(family);
    let inks = false;
    try {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      ctx.fillStyle = "#fff";
      ctx.fillRect(0, 0, 64, 64);
      ctx.fillStyle = "#000";
      ctx.font = `48px ${family}`;
      ctx.textBaseline = "alphabetic";
      ctx.fillText(" ", 4, 52);
      const data = ctx.getImageData(0, 0, 64, 64).data;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] < 200) {
          inks = true;
          break;
        }
      }
    } catch {
      inks = false; // no canvas read (tainted/blocked) — assume the normal case
    }
    this.#spaceInkCache.set(key, inks);
    if (loaded) this.#spaceInkProvisional.delete(key);
    else this.#spaceInkProvisional.add(key);
    return inks;
  }

  /**
   * Build the emphasis markup for one span's parts.
   *
   * `hideSpaces` wraps every run of whitespace in a `<span class="fx-sp">`,
   * which overlay.css paints in `transparent`. That keeps the advance width
   * exactly as the face reports it — so every measurement, mask and width
   * correction downstream is untouched — and keeps the space in `textContent`,
   * so selection and copy still see real spaces. Only the glyph stops being
   * painted, which is the whole of the defect.
   *
   * It IS a nested element inside a text span, so anything that walks the text
   * layer looking for leaf spans must exclude it, exactly as it already
   * excludes the citation wraps: the selector is
   * `span:not(.fx-cite-c):not(.fx-ref-c):not(.fx-sp)`. Eleven such sites across
   * eight harnesses were updated with this — a harness that forgets it goes
   * blind on precisely the documents this fixes.
   */
  #emphasisFragment(parts, hideSpaces) {
    const frag = document.createDocumentFragment();
    for (const part of parts) {
      if (part.bold) {
        const b = document.createElement("b");
        b.className = "fx-b";
        b.textContent = part.text;
        frag.append(b);
      } else if (hideSpaces && /\s/.test(part.text)) {
        // Split so only the whitespace is wrapped: a part is "word tail plus
        // the following space" often enough that hiding the whole part would
        // hide letters too.
        for (const piece of part.text.split(/(\s+)/)) {
          if (!piece) continue;
          if (/^\s+$/.test(piece)) {
            const sp = document.createElement("span");
            sp.className = "fx-sp";
            sp.textContent = piece;
            frag.append(sp);
          } else {
            frag.append(piece);
          }
        }
      } else {
        frag.append(part.text);
      }
    }
    return frag;
  }

  #fontFamilyFor(pair) {
    const mode = this.#settings.fontMode ?? "original";
    if (FONT_STACKS[mode]) return FONT_STACKS[mode];
    if (pair.item?.fontName) {
      const fallback = pair.style?.fontFamily || "sans-serif";
      return `"${pair.item.fontName}", ${fallback}`;
    }
    return null; // keep whatever PDF.js set
  }

  /** How far the ink of `text` rises over its baseline, in em, in the
   *  document's own face `name` (quoted) — or null while that has not loaded. */
  #inkAscent(name, text) {
    if (!this.#hasFace(name.slice(1, -1))) return null;
    try {
      this.#measureCtx ??= document.createElement("canvas").getContext("2d");
      this.#measureCtx.font = `100px ${name}`;
      const up = this.#measureCtx.measureText(text).actualBoundingBoxAscent / 100;
      return up > 0.2 && up < 1.2 ? up : null;
    } catch {
      return null;
    }
  }

  /** The ink of a sign that HANGS from its baseline — the roots, sums and tall
   *  brackets of a TeX extension face — in em of the document's own face:
   *  { up, down, width }, or null for any other glyph, or an unloaded face. */
  #hangingInk(fontName, text) {
    if (!fontName || !this.#hasFace(fontName)) return null;
    const key = `${fontName}|${text}`;
    let ink = this.#hangCache.get(key);
    if (ink === undefined) {
      ink = null;
      try {
        this.#measureCtx ??= document.createElement("canvas").getContext("2d");
        this.#measureCtx.font = `100px "${fontName}"`;
        const m = this.#measureCtx.measureText(text);
        const up = m.actualBoundingBoxAscent / 100, down = m.actualBoundingBoxDescent / 100;
        if (up < 0.15 && down > 0.6) ink = { up, down, width: m.width / 100 };
      } catch {
        /* metrics unavailable — treated as any other glyph */
      }
      this.#hangCache.set(key, ink);
    }
    return ink;
  }

  /** Whether the PDF gives this lone character another width than its own face
   *  does under that code: the face has the glyph under another. */
  #foreignGlyph(item, text) {
    if (!item.fontName || !this.#hasFace(item.fontName)) return false;
    const key = `w|${item.fontName}|${text}`;
    let width = this.#hangCache.get(key);
    if (width === undefined) {
      width = null;
      try {
        this.#measureCtx ??= document.createElement("canvas").getContext("2d");
        this.#measureCtx.font = `100px "${item.fontName}"`;
        width = this.#measureCtx.measureText(text).width / 100;
      } catch {
        /* metrics unavailable */
      }
      this.#hangCache.set(key, width);
    }
    return width !== null && Math.abs(width - item.width / item.height) > 0.08;
  }

  /**
   * Browser ascent ratio — fontBoundingBoxAscent / (ascent + descent) — for a
   * CSS font-family, measured exactly as PDF.js's TextLayer measures it. PDF.js
   * positions every text span's `top` as `baseline − fontHeight × ascentRatio`
   * using the ratio of the font IT assigned (often a generic substitute), so
   * the rendered baseline lands on the canvas baseline. When we swap in the
   * embedded (or a bundled) face whose ratio differs, the baseline slides — the
   * glyphs render visibly higher/lower than the canvas, and the box-derived
   * mask misses the canvas descenders. The ratio difference is the exact
   * em-relative shift needed to re-seat the baseline. Cached per family.
   */
  #ascentRatio(fontFamily) {
    if (!fontFamily) return 0.8;
    if (this.#ascentCache.has(fontFamily)) return this.#ascentCache.get(fontFamily);
    let ratio = 0.8;
    try {
      this.#measureCtx ??= document.createElement("canvas").getContext("2d");
      this.#measureCtx.font = `100px ${fontFamily}`;
      const m = this.#measureCtx.measureText("Hxbdfhklgjpqy");
      const asc = m.fontBoundingBoxAscent;
      const desc = Math.abs(m.fontBoundingBoxDescent ?? 0);
      if (asc && asc + desc > 0) ratio = asc / (asc + desc);
    } catch {
      /* metrics unavailable — keep default */
    }
    this.#ascentCache.set(fontFamily, ratio);
    return ratio;
  }

  /**
   * RENDERED alphabetic-baseline position for a CSS font-family at the font
   * size in use, as a fraction of that size, measured the way the browser
   * actually lays the font out (line-height:1). A zero-height inline marker with
   * `vertical-align:baseline` sits exactly on the baseline; its offset from the
   * line-box top is the ratio.
   *
   * At the size in use, because the browser rounds a face's ascent and descent
   * to whole pixels: the ratio steps with the size, and one measured at 1000 px
   * — where the rounding vanishes — seated the redrawn text up to a pixel off
   * the row of its kept neighbours, by a different amount at each zoom (R73).
   *
   * `faces` is [{ family, px, css }], css the style and weight the span is given;
   * all that are not known yet are laid out together, in one flush. Cached per
   * face and size; one measured before its face loaded is measured again after.
   */
  #seatFaces(faces) {
    const loadedMemo = new Map();
    const loaded = (family) => {
      if (!loadedMemo.has(family)) loadedMemo.set(family, this.#faceLoaded(family));
      return loadedMemo.get(family);
    };
    // A long session of zooming: emptied before the look-up below, or the faces
    // it found known would be gone when their ratio is asked for.
    if (this.#seatCache.size > 4000) { this.#seatCache.clear(); this.#seatProvisional.clear(); }
    const fresh = new Map();
    for (const { family, px, css } of faces) {
      if (!family || !(px > 0)) continue;
      const key = seatKey(family, px, css);
      // Measured before the face had loaded, it is the fallback's: once more.
      const known = this.#seatCache.has(key) && !(this.#seatProvisional.has(key) && loaded(family));
      if (!known && !fresh.has(key)) fresh.set(key, { family, px, css });
    }
    if (!fresh.size) return;
    const host = document.createElement("div");
    host.style.cssText = "position:absolute;left:-99999px;top:0;visibility:hidden";
    const probes = [];
    try {
      for (const [key, { family, px, css }] of fresh) {
        const probe = document.createElement("div");
        probe.style.cssText = `position:absolute;left:0;top:0;white-space:pre;line-height:1;font-size:${px}px;${css || ""}`;
        probe.style.fontFamily = family;
        probe.textContent = "Hx";
        const marker = document.createElement("span");
        marker.style.cssText = "display:inline-block;width:1px;height:0;vertical-align:baseline";
        probe.append(marker);
        host.append(probe);
        probes.push({ key, family, px, probe, marker });
      }
      document.body.append(host);
      for (const p of probes) {
        const ratio = (p.marker.getBoundingClientRect().top - p.probe.getBoundingClientRect().top) / p.px;
        if (ratio > 0) this.#seatCache.set(p.key, ratio);
        if (loaded(p.family)) this.#seatProvisional.delete(p.key);
        else this.#seatProvisional.add(p.key);
      }
    } catch {
      /* the default ratio */
    } finally {
      host.remove();
    }
  }

  #baselineRatio(family, px, css = "") {
    return this.#seatCache.get(seatKey(family, px, css)) ?? 0.8;
  }

  /**
   * Pixels of a page canvas, read through a scratch canvas WE own.
   *
   * PDF.js creates each page canvas's 2d context itself, and
   * `willReadFrequently` is IGNORED by every later getContext() on a canvas
   * that already has a context — so we cannot opt a page canvas into the
   * CPU-backed path however we ask for it. Reading a GPU-backed canvas is a
   * per-call readback, and the browser logs "Multiple readback operations using
   * getImageData are faster with the willReadFrequently attribute set to true"
   * once we do it more than once. So blit the page canvas into our own
   * willReadFrequently scratch canvas and read THAT: identical pixels, one
   * transfer per page pass, no warning. The scratch canvas is reused (resized
   * when the page geometry changes), so this costs one page-sized buffer for
   * the engine — not one per read.
   */
  #readCanvasPixels(canvas) {
    const cr = canvas?.getBoundingClientRect();
    if (!canvas || !cr || !(cr.width > 0) || !(canvas.width > 0) || !(canvas.height > 0)) {
      return null;
    }
    const tRead = globalThis.__fxDebug || globalThis.__fxPerf ? performance.now() : 0;
    try {
      this.#snapCtx ??= document
        .createElement("canvas")
        .getContext("2d", { willReadFrequently: true });
      const ctx = this.#snapCtx;
      if (ctx.canvas.width !== canvas.width || ctx.canvas.height !== canvas.height) {
        ctx.canvas.width = canvas.width;
        ctx.canvas.height = canvas.height;
      } else {
        // A detail canvas can carry transparent regions; without this the
        // previous page's pixels would show through them.
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      }
      ctx.drawImage(canvas, 0, 0);
      const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
      if (tRead) {
        (globalThis.__fxReadbacks ??= []).push({ ms: Math.round(performance.now() - tRead), px: canvas.width * canvas.height }); // test introspection
      }
      return {
        d: img.data,
        W: canvas.width,
        H: canvas.height,
        cr,
        csx: canvas.width / cr.width,
        csy: canvas.height / cr.height,
      };
    } catch {
      return null; // tainted or zero-sized — callers fall back
    }
  }

  /**
   * #readCanvasPixels, memoized for the duration of ONE processing pass.
   *
   * A pass read the same base canvas back three separate times — once for the
   * canvas-rule detection, once for the ink checks, once for the text
   * colour — and each read is a full-page drawImage plus a synchronous
   * GPU readback (tens of MB on a high-DPI page), with the shared scratch
   * canvas reallocated whenever the dimensions alternate between the base and
   * detail reads. The pixels are identical across the three: the pass does not
   * start until the canvas has finished painting (the renderingState gate in
   * #processPage), and nothing it does afterwards draws on the canvas — it
   * only rewrites text-layer spans and inserts mask divs.
   *
   * The memo is created per pass and dropped at the end of it, so a later
   * re-render is always read afresh. The returned ImageData is a copy taken
   * out of the scratch canvas, so a subsequent read of a DIFFERENT canvas
   * (the detail view) cannot invalidate a memoized snapshot.
   */
  #snapshotFor(canvas, memo) {
    if (!canvas || !memo) return this.#readCanvasPixels(canvas);
    const cached = memo.get(canvas);
    // Re-read if the canvas was resized under us (a re-render at a new zoom).
    if (cached && cached.w === canvas.width && cached.h === canvas.height) {
      if (cached.pixels && cached.snap === undefined) {
        // Read in the worker before the pass (#prefetchPixels): the geometry
        // is measured NOW, where the pass uses it, not where the read began.
        const cr = canvas.getBoundingClientRect();
        cached.snap = cr.width > 0 && cr.height > 0
          ? { d: cached.pixels, W: cached.w, H: cached.h, cr, csx: cached.w / cr.width, csy: cached.h / cr.height }
          : null;
        if (globalThis.__fxDebug && cached.snap) {
          // Proof the worker's bytes are the canvas's (test introspection).
          const direct = this.#readCanvasPixels(canvas);
          let differ = direct ? 0 : -1;
          if (direct) for (let i = 0; i < direct.d.length; i++) if (direct.d[i] !== cached.pixels[i]) differ++;
          (globalThis.__fxPixelParity ??= []).push(differ);
        }
      }
      return cached.snap;
    }
    const snap = this.#readCanvasPixels(canvas);
    memo.set(canvas, { w: canvas.width, h: canvas.height, snap });
    return snap;
  }

  /**
   * The page's canvas line-art — table rules, box frames, underlines,
   * footnote separators — as viewport-CSS rects. This is canvas ART the text
   * layer knows nothing about, so masks must clamp around these exactly like
   * text obstacles (otherwise a processed neighbour's mask whites out the
   * rule/underline), and table zones are built from the horizontal ones.
   *
   * Read from the page's BASELINE render (#baselineRules), not from the
   * viewer's canvas. That canvas changes with the zoom — its resolution, its
   * anti-aliasing, and above ~1.5x PDF.js's maxCanvasPixels cap — so a rule
   * near any threshold was found at one zoom and not at another, and every
   * decision built on it flipped with the zoom (R47 round 2: a ruled table's
   * cells emphasized at 180% only; a light-grey listing frame read as a rule at
   * 180% only, which turned the prose between two listings into table
   * interior). One fixed-resolution render gives one answer at every zoom;
   * only its mapping to the screen moves. Each rect is padded by one PAGE px —
   * the 1 CSS px of padding at 100% — so the padding scales with the page like
   * everything it is compared against.
   *
   * Falls back to scanning the live canvas when the baseline render failed or
   * is still pending after the pass has waited for it (see work()): zoom-
   * dependent, but a best-effort obstacle is better than none. Returns [] when
   * neither is available — correctness never depends on it, coverage just
   * improves when it works.
   */
  #detectCanvasRules(pageView, snapMemo) {
    const out = [];
    try {
      const canvas = pageView.canvas || pageView.div.querySelector("canvas");
      if (!canvas || !canvas.width) return out;
      const zoom = pageView.scale > 0 ? pageView.scale : 1;
      const base = this.#baselineRules(pageView);
      let source = "base";
      if (base?.rules) {
        const cr = canvas.getBoundingClientRect();
        if (!(cr.width > 0) || !(cr.height > 0)) return out;
        const sx = cr.width / base.w, sy = cr.height / base.h;
        for (const [x0, y0, x1, y1] of base.rules) {
          out.push({
            left: cr.left + x0 * sx - sx,
            right: cr.left + x1 * sx + sx,
            top: cr.top + y0 * sy - sy,
            bottom: cr.top + y1 * sy + sy,
            // Of that padding, what a mask may take: the ink is within half a page
            // px of where the scan found it. A line set close on a rule showed the
            // feet of its canvas letters in the rest, pale dashes over a table's
            // bottom rule, or their tips under a footnote's (R73).
            slack: (x1 - x0) * sx > (y1 - y0) * sy * 4 ? sy * 0.6 : 0,
          });
        }
      } else {
        source = "live";
        // The snapshot already measured the canvas (and refuses a zero-width
        // one), so take cr from it rather than reading the box a second time.
        const snap = this.#snapshotFor(canvas, snapMemo);
        if (!snap) return out;
        const cr = snap.cr;
        if (!(cr.width > 0) || !(cr.height > 0)) return out;
        const sx = cr.width / snap.W, sy = cr.height / snap.H;
        // ppu is measured from the canvas, not assumed from the zoom, so a
        // capped base render is scanned at the resolution it really has.
        for (const b of scanRules(snap.d, snap.W, snap.H, (snap.W / cr.width) * zoom, (snap.H / cr.height) * zoom)) {
          out.push({
            left: cr.left + b.x0 * sx - 1,
            right: cr.left + b.x1 * sx + 1,
            top: cr.top + b.y0 * sy - 1,
            bottom: cr.top + b.y1 * sy + 1,
          });
        }
      }
      if (globalThis.__fxDebug) {
        // Page units, so two zooms' rules can be compared line for line. The
        // page is laid out to whole CSS px, so its scale is not exactly the zoom.
        const cr = canvas.getBoundingClientRect();
        const k = cr.width / (pageView.viewport.width / zoom);
        const pu = (v, o) => Math.round(((v - o) / k) * 10) / 10;
        (globalThis.__fxRules ??= []).push({
          page: pageView.id, zoom, source,
          rules: out.map((r) => [pu(r.left, cr.left), pu(r.top, cr.top), pu(r.right, cr.left), pu(r.bottom, cr.top)]),
        }); // test introspection
      }
    } catch {
      /* best-effort */
    }
    return out;
  }

  /**
   * The page's rules from ONE render at RULE_PPU, in page px, cached per PDF
   * page (and rotation) for every later pass and every zoom: `{ w, h, rules }`
   * once ready (`rules` null if that render failed), `rules` undefined while
   * it is pending, and null without a page. The first call starts the render.
   * Renders are queued one at a time — each holds a page-sized bitmap — and
   * use the viewer's annotation mode, so PDF.js reuses the page's operator
   * list for the same rendering intent instead of parsing the page again.
   */
  #baselineRules(pageView) {
    const page = pageView.pdfPage;
    if (!page || !(pageView.scale > 0) || !pageView.viewport) return null;
    const rotation = pageView.viewport.rotation ?? 0;
    const cached = this.#ruleBaseline.get(page);
    if (cached && cached.rotation === rotation) return cached;
    // viewport.scale is PDF.js's px per PDF point at this zoom; divided by
    // the zoom it is px per point at 100% — one page px per unit.
    const ptScale = pageView.viewport.scale / pageView.scale;
    const unit = page.getViewport({ scale: ptScale, rotation });
    const entry = { rotation, w: unit.width, h: unit.height, rules: undefined, art: null, bars: null };
    this.#ruleBaseline.set(page, entry);
    const ppu = globalThis.__fxRulePPU > 0 ? globalThis.__fxRulePPU : RULE_PPU; // test override
    const gen = this.#ruleGen;
    this.#ruleQueue = this.#ruleQueue.then(async () => {
      if (gen !== this.#ruleGen) { entry.rules = null; return; } // its document is gone
      const t0 = performance.now();
      let outcome = "ok";
      let task = null, timer = 0;
      // An OffscreenCanvas where available: its pixels go to the worker by
      // transferToImageBitmap(), a hand-over with no copy — createImageBitmap
      // of a page canvas copied it on the main thread, ~20 ms a page.
      const vp = page.getViewport({ scale: ptScale * ppu, rotation });
      const offscreen = typeof OffscreenCanvas === "function";
      const canvas = offscreen
        ? new OffscreenCanvas(Math.round(vp.width), Math.round(vp.height))
        : Object.assign(document.createElement("canvas"), { width: Math.round(vp.width), height: Math.round(vp.height) });
      try {
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        task = page.render({
          canvasContext: ctx,
          viewport: vp,
          annotationMode: globalThis.pdfjsLib?.AnnotationMode?.ENABLE_FORMS,
          optionalContentConfigPromise: pageView._optionalContentConfigPromise ?? null,
        });
        timer = setTimeout(() => task.cancel(), RULE_RENDER_MS);
        await task.promise;
        // The page's vector art (vector-art.mjs), set before `rules` so it is
        // there whenever a pass stops waiting for the baseline.
        let shadeBoxes = null; // vector-art.mjs meta.shades: the coloured fills, PDF user space
        try {
          const OPS = globalThis.pdfjsLib?.OPS;
          // (The render's own list, for its length only: drawing rewrites its paths.)
          const drawn = task._internalRenderTask?.operatorList?.fnArray?.length ?? 0;
          if (OPS && drawn <= ART_MAX_OPS) {
            // A second parse in the worker: an operator list is its own
            // rendering intent, not the render's.
            const opList = await page.getOperatorList({ annotationMode: globalThis.pdfjsLib.AnnotationMode?.ENABLE_FORMS });
            const bars = [];
            const meta = { hiddenText: 0, visibleText: 0, imageArea: 0 };
            entry.art = vectorArt(opList, OPS, page.view, bars, meta);
            entry.bars = bars;
            shadeBoxes = meta.shades ?? null;
            entry.printed = printedWords(opList, OPS);
            // A scan with an OCR layer: every text operator invisible, the
            // glyphs the reader sees being the scanned image's. The text
            // layer says what the OCR read, and redrawn over the scan it put
            // "ritimbtr" where the page said "number" (R55, a scanned
            // report). No span of such a page is processed.
            // ...and a page-sized raster under it: invisible text alone is
            // also how a flattened page carries its selectable text.
            entry.scan = meta.hiddenText > 0 && meta.visibleText === 0 && meta.imageArea >= 0.5;
            if (globalThis.__fxDebug) entry.pageMeta = meta;
          }
        } catch { entry.art = null; entry.bars = null; }
        const W = canvas.width, H = canvas.height;
        const kx = W / entry.w, ky = H / entry.h;
        const scanHere = () => scanRules(ctx.getImageData(0, 0, W, H).data, W, H, kx, ky)
          .map((b) => [b.x0 / kx, b.y0 / ky, b.x1 / kx, b.y1 / ky]);
        // Under __fxDebug the main-thread scan is taken BEFORE the hand-over
        // (which empties an OffscreenCanvas), to prove the worker agrees.
        const reference = globalThis.__fxDebug ? scanHere() : null;
        // The coloured fills in bitmap px, for the worker to sample the colour
        // each really shows: a mask on one is painted in that colour (the
        // mask pass, shadeRects). Without the worker, the fill as written.
        const shades = (shadeBoxes ?? []).map(([x0, y0, x1, y1, fill]) => {
          const [ax, ay, bx, by] = unit.convertToViewportRectangle([x0, y0, x1, y1]);
          return [Math.min(ax, bx) * kx, Math.min(ay, by) * ky, Math.max(ax, bx) * kx, Math.max(ay, by) * ky, fill];
        });
        entry.shades = shades.length ? shades.map((b) => ({ x0: b[0] / kx, y0: b[1] / ky, x1: b[2] / kx, y1: b[3] / ky, color: b[4] })) : null;
        // The readback and the scan in the worker, off the main thread; here
        // only if it is unavailable or fails.
        let rules = null;
        const worker = this.#rulesWorker();
        if (worker) {
          try {
            const bitmap = offscreen ? canvas.transferToImageBitmap() : await createImageBitmap(canvas);
            const res = await this.#workerJob(worker, { kind: "rules", bitmap, kx, ky, shades }, [bitmap]);
            rules = res.rules;
            if (res.shades) entry.shades = res.shades;
            entry.unit = unit;
            outcome = "ok (worker)";
          } catch { rules = null; }
        }
        // Without the worker: scan here — from the reference if it was taken,
        // since a transferred OffscreenCanvas no longer holds the pixels.
        entry.rules = rules ?? reference ?? (offscreen && worker ? null : scanHere());
        if (reference && rules && JSON.stringify(reference) !== JSON.stringify(rules)) {
          outcome = "ok (worker) MISMATCH"; // test introspection
        }
      } catch (e) {
        entry.rules = null; // the pass falls back to the live canvas
        outcome = String(e?.name || e).slice(0, 60);
      } finally {
        clearTimeout(timer);
        canvas.width = canvas.height = 0; // release the bitmap now, not at GC
        if (globalThis.__fxDebug) {
          (globalThis.__fxBaseline ??= []).push({
            page: pageView.id, ms: Math.round(performance.now() - t0), outcome, rules: entry.rules?.length ?? null,
            shades: entry.shades?.map((s) => s.color) ?? null,
          }); // test introspection
        }
      }
    });
    return entry;
  }

  /** The rule-scan worker, started on first use; null where workers are
   *  unavailable or it failed (every scan then runs on the main thread). */
  #rulesWorker() {
    if (this.#scanWorker !== undefined) return this.#scanWorker;
    try {
      const w = new Worker(new URL("./rules-worker.mjs", import.meta.url), { type: "module" });
      w.onmessage = ({ data }) => {
        const job = this.#scanJobs.get(data.id);
        if (!job) return;
        this.#scanJobs.delete(data.id);
        if (data.error) job.reject(new Error(data.error));
        else job.resolve(data);
      };
      w.onerror = (e) => {
        // Failed to start or crashed: this and every later scan falls back.
        e.preventDefault?.();
        for (const job of this.#scanJobs.values()) job.reject(new Error("rules worker failed"));
        this.#scanJobs.clear();
        this.#scanWorker = null;
        w.terminate();
      };
      this.#scanWorker = w;
    } catch {
      this.#scanWorker = null;
    }
    return this.#scanWorker;
  }

  /** One job in the worker (rules-worker.mjs); rejects after RULE_RENDER_MS. */
  #workerJob(worker, msg, transfer) {
    const id = ++this.#scanSeq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#scanJobs.delete(id);
        reject(new Error("rules worker timed out"));
      }, RULE_RENDER_MS);
      this.#scanJobs.set(id, {
        resolve: (r) => { clearTimeout(timer); resolve(r); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        worker.postMessage({ ...msg, id }, transfer);
      } catch (e) {
        // Refused before it left (a transfer that cannot be cloned): no reply
        // will come, so settle here rather than leave the job to time out.
        this.#scanJobs.get(id)?.reject(e);
        this.#scanJobs.delete(id);
      }
    });
  }

  /**
   * The page's canvases' pixels, read in the worker: a Map in the shape of the
   * pass's snapshot memo (see #snapshotFor), or null when there is no worker.
   * A main-thread readback of a GPU-backed canvas is a synchronous GPU->CPU
   * copy — up to ~100 ms a page measured on a 2x display, the stall a reader
   * felt as the pointer slowing down; createImageBitmap hands the canvas over
   * without blocking and the copy happens in the worker.
   */
  async #prefetchPixels(pageView) {
    const worker = this.#rulesWorker();
    if (!worker) return null;
    const memo = new Map();
    const detail = pageView.detailView?.renderingState === 3 ? pageView.detailView.canvas : null;
    for (const canvas of [pageView.canvas, detail]) {
      if (!canvas?.width || !canvas.height) continue;
      const w = canvas.width, h = canvas.height;
      // No colour conversion: the checks must see the canvas's bytes. Not
      // premultiplyAlpha "none", which they do not need — the page canvases
      // are opaque (PDF.js makes them with alpha: false), so premultiplying
      // changes no byte — and which forced the copy through the CPU: 21–34 ms
      // a canvas on the main thread at 8.6 Mpx (a 2x display), 1.2 s over ten
      // pages, the stall a reader felt on every page; with the default the
      // hand-over is a texture share, measured at 0.0 ms (R55).
      const bitmap = await createImageBitmap(canvas, { colorSpaceConversion: "none" });
      const { buffer } = await this.#workerJob(worker, { kind: "pixels", bitmap }, [bitmap]);
      memo.set(canvas, { w, h, pixels: new Uint8ClampedArray(buffer) });
    }
    return memo;
  }

  /** True when the item is set in a math/symbol/mono/small-caps/bold face.
   *  The font objects are already resolved in commonObjs once the canvas has
   *  rendered. A small-caps face is also known by MEASURE (smallCapsByMeasure):
   *  the name says nothing when the face is the text face itself. */
  #isSpecialFont(pageView, fontName, cache) {
    if (!fontName) return false;
    if (cache.has(fontName)) return cache.get(fontName);
    let special = false;
    try {
      const font = pageView.pdfPage.commonObjs.get(fontName);
      special = SPECIAL_FONT.test(font?.name ?? "") || smallCapsByMeasure(fontName) === true;
    } catch {
      /* font not resolved — assume regular text */
    }
    cache.set(fontName, special);
    return special;
  }

  /** True when the item is set in a bold/medium display face (a subset of the
   *  special faces) — used to spot unlabelled bold run-in headings. */
  #isBoldFont(pageView, fontName, cache) {
    if (!fontName) return false;
    if (cache.has(fontName)) return cache.get(fontName);
    let bold = false;
    try {
      const font = pageView.pdfPage.commonObjs.get(fontName);
      bold = BOLD_FONT.test(font?.name ?? "");
    } catch {
      /* font not resolved — assume regular text */
    }
    cache.set(fontName, bold);
    return bold;
  }

  /** True when the item is set in a math/symbol face (a subset of the special
   *  faces) — used to recognize DISPLAYED equations, which must not be read as
   *  table structure (see MATH_FONT). */
  #isMathFont(pageView, fontName, cache) {
    if (!fontName) return false;
    if (cache.has(fontName)) return cache.get(fontName);
    let math = false;
    try {
      const font = pageView.pdfPage.commonObjs.get(fontName);
      math = MATH_FONT.test(font?.name ?? "");
    } catch {
      /* font not resolved — assume regular text */
    }
    cache.set(fontName, math);
    return math;
  }

  /** True when the item is set in an italic/oblique face — used to spot
   *  underlined italic run-in leads (see ITALIC_FONT). */
  #isItalicFont(pageView, fontName, cache) {
    if (!fontName) return false;
    if (cache.has(fontName)) return cache.get(fontName);
    let italic = false;
    try {
      const font = pageView.pdfPage.commonObjs.get(fontName);
      italic = ITALIC_FONT.test(font?.name ?? "");
    } catch {
      /* font not resolved — assume regular text */
    }
    cache.set(fontName, italic);
    return italic;
  }

  async #processPage(pageView, inkRetry = false) {
    const pageNumber = pageView.id;
    this.#pageSeq.set(pageNumber, ++this.#passSeq);
    if (!inkRetry) this.#inkRetry.reset(pageNumber);
    // A re-render (zoom) replaces the text layer DOM; drop any stale run.
    const prev = this.#pending.get(pageNumber);
    if (prev) {
      prev.cancelled = true;
      prev.resolve();
    }
    this.#runsDue.delete(pageNumber);
    // A zoom/resize KEEPS the text-layer DOM and re-lays it out in place
    // (TextLayer.update): PDF.js overwrites --scale-x measuring the span's
    // plain text, while our pixel-unit word-spacing and mask geometry go
    // stale. Restore to pristine synchronously — the page shows its native
    // rendering rather than a half-stale hybrid — then process fresh below.
    this.#restorePage(pageView);
    // The emphasis style follows the reading font (overlay.css: 400 + shadow
    // in the original face, the bundled face's own weights otherwise), and it
    // is chosen per page, here, where the page holds no emphasis: a font
    // switch restyles each page as its pass reaches it, not every page's
    // emphasis at once, and a page still waiting keeps the style its spans
    // were measured with. Set before anything below measures the page.
    if (pageView.textLayer?.div) {
      pageView.textLayer.div.dataset.fxFace = this.#settings.fontMode ?? "original";
    }
    // Where the page's pass stands, on the text layer it belongs to: "run"
    // from here, "done" when the last batch has resolved it (test
    // introspection). A harness that waits for a page reads this instead of
    // watching counts hold still for seconds; the annotation pass adds its
    // own mark once it has run over a finished page (citations.mjs fxAnn),
    // and a new pass clears it. On the element, not in a table by page
    // number: a page evicted and rendered again gets a new text layer, and
    // must not inherit the old one's "done".
    const passDiv = pageView.textLayer?.div ?? null;
    if (passDiv) {
      passDiv.dataset.fxPass = "run";
      delete passDiv.dataset.fxAnn;
    }
    // Font-only mode with the ORIGINAL font changes nothing visually — leave
    // the page pristine (no masks, no re-render, no drift risk).
    if (
      this.#settings.emphasisMode === "none" &&
      (this.#settings.fontMode ?? "original") === "original"
    ) {
      if (passDiv) passDiv.dataset.fxPass = "done";
      return Promise.resolve();
    }
    const holder = { cancelled: false };
    holder.promise = new Promise((resolve) => (holder.resolve = resolve));
    holder.promise.then(() => { if (!holder.cancelled && passDiv) passDiv.dataset.fxPass = "done"; });
    this.#pending.set(pageNumber, holder);
    // Font families this page's processed spans render with, where the face
    // had not loaded when the pass laid them out — refreshFonts() uses it to
    // re-process only the pages a newly (re)loaded face affects. A face that
    // was loaded already measured right, and loading it again changes nothing.
    const usedFonts = new Set();
    this.#pageFonts.set(pageNumber, usedFonts);
    const faceLoadedMemo = new Map();
    const faceLoaded = (f) => {
      if (!faceLoadedMemo.has(f)) faceLoadedMemo.set(f, this.#faceLoaded(f));
      return faceLoadedMemo.get(f);
    };

    const allPairs = await this.#pagePairs(pageView);
    // External-link annotations are the PDF's own metadata for URLs/emails:
    // text under them stays canvas-rendered (original color) and clickable
    // through the native annotation layer — this also covers URLs wrapped
    // across lines, where each line has its own annotation rectangle.
    let urlRects = [];
    try {
      const annotations = await this.#cachedPageData(pageView.pdfPage, "annots", () => pageView.pdfPage.getAnnotations());
      urlRects = annotations
        .filter((a) => a.subtype === "Link" && (a.url || a.unsafeUrl))
        .map((a) => a.rect); // [x0, y0, x1, y1] PDF coords
    } catch {
      /* no annotations — regex-based URL handling still applies */
    }
    // Phase timings (test introspection, __fxDebug or __fxPerf — the latter
    // records timings WITHOUT the debug-only extra work): what blocks the main
    // thread, and where.
    const timing = globalThis.__fxDebug || globalThis.__fxPerf ? { page: pageNumber, t0: performance.now(), classify: 0, obstacles: 0, chunks: [] } : null;
    if (holder.cancelled) {
      holder.resolve();
      return holder.promise;
    }

    pageView.div.querySelector(".fx-mask")?.remove();
    const textLayerDiv = pageView.textLayer.div;
    const mask = document.createElement("div");
    mask.className = "fx-mask";
    mask.setAttribute("aria-hidden", "true");
    // The mask layer lives INSIDE .canvasWrapper, after the canvases and
    // before the annotation-editor draw SVGs. PDF.js keeps canvases grouped
    // at the FRONT of the wrapper (a detail canvas is inserted right after
    // the first canvas) and appends highlight SVGs at the END, so this slot
    // keeps every canvas under the masks while the user's highlights —
    // mix-blend-mode: multiply — paint over the white masks exactly as they
    // would over paper, with the overlay text (textLayer) on top: highlights
    // stay visible on PROCESSED text. (The old placement, a sibling above
    // the whole wrapper, whited them out.) canvasWrapper and textLayer
    // cover the same page box, so mask-rect coordinates are unchanged.
    const wrapper = pageView.div.querySelector(".canvasWrapper");
    if (wrapper) {
      let lastCanvas = null;
      for (const child of wrapper.children) {
        if (child.tagName === "CANVAS") lastCanvas = child;
      }
      if (lastCanvas) lastCanvas.after(mask);
      else wrapper.prepend(mask);
    } else {
      textLayerDiv.before(mask);
    }

    // Main-text filter. Left to the canvas untouched:
    //  - tabular rows (3+ gap-separated cells on one baseline),
    //  - smaller-than-body text (figure labels, footnotes) and caption lines,
    //  - larger-than-body text (paper title, section headings),
    //  - math/symbol faces,
    //  - running headers/footers and the left/right margins (page numbers,
    //    proceedings lines, arXiv watermarks),
    //  - front matter before the Abstract heading (title/authors/emails),
    //  - the bibliography region (setRefsRegion) — appendices after it are
    //    processed normally.
    const [vx0, vy0, vx1, vy1] = pageView.pdfPage.view;
    const pageW = vx1 - vx0;
    const pageH = vy1 - vy0;
    const fontCache = new Map();
    const boldCache = new Map();
    const italicCache = new Map();
    const mathCache = new Map();
    const isSpecial = (p) =>
      this.#isSpecialFont(pageView, p.item?.fontName, fontCache);
    const isBold = (p) =>
      this.#isBoldFont(pageView, p.item?.fontName, boldCache);
    const isItalic = (p) =>
      this.#isItalicFont(pageView, p.item?.fontName, italicCache);
    const isMath = (p) =>
      this.#isMathFont(pageView, p.item?.fontName, mathCache);
    const refsBoxes = this.#refsBoxes?.get(pageNumber);
    const footView = pageView.pdfPage?.view;
    const footY = footView ? footView[1] + (footView[3] - footView[1]) * 0.06 : -Infinity;
    const inRefsBox = (item) => {
      if (!refsBoxes || !item?.transform) return false;
      const x = item.transform[4];
      const y = item.transform[5];
      return refsBoxes.some((b) => {
        if (!(x >= b.x0 - 2 && x <= b.x1 + 2)) return false;
        if (y >= b.y0 && y <= b.y1) return true;
        // (An entry's last line at the very foot of a page, where the list's
        // reader takes it for a running foot: a line under the box, in its size.)
        const h = (b.y1 - b.y0) / 1.4;
        return y < b.y0 && y > b.y0 - h && y < footY && Math.abs((item.height || 0) - h) < 0.3;
      });
    };
    const furnitureBoxes = this.#furnitureBoxes?.get(pageNumber);
    const inFurniture = (item) => {
      if (!furnitureBoxes || !item?.transform) return false;
      const x = item.transform[4];
      const y = item.transform[5];
      // No extra slack here — findFurniture already pads each box by 2 units,
      // and a second helping let the span NEXT TO a narrow box count as inside
      // it. The refs region can afford the slack because its boxes are whole
      // reference lines; a head's box can be one word wide.
      return furnitureBoxes.some(
        (b) => y >= b.y0 && y <= b.y1 && x >= b.x0 && x <= b.x1,
      );
    };
    if (globalThis.__fxDebug) globalThis.__fxCurPage = pageNumber;
    const { skip: skipSet, protect: protectSet, why: blockWhy, leadIn } = this.#classifyBlocks(allPairs, vx0, pageW, pageH, isSpecial, isBold, isItalic, vy0, isMath, pageNumber);
    // The line classifier (the option; line-model.mjs): its verdicts for the
    // page are taken here, before the candidate filter, because the filter
    // is where the release happens. `released` is the block pass's keeps
    // that the model gives back (LINE_MODEL_RELEASE): the filter no longer
    // rejects them for the block, and a word's other pieces no longer count
    // them as kept — every other check still applies to them. The keeps
    // (LINE_MODEL_KEEP) are applied in the first stage below, from these
    // same verdicts. A page processed before the model arrives is processed
    // by the rules alone.
    const lineModel = this.#settings?.lineModel === true && lineModelLoaded ? lineVerdicts(pageView, allPairs) : null;
    const released = new Set();
    const releaseTrace = globalThis.__fxDebug && lineModel ? [] : null; // every weak keep the model named text, and the decision
    if (lineModel) {
      // The first item of a span's row, on its own baseline: a numbered
      // run-in heading's number ("8.1.2") and a reference entry's number
      // ("2.") are spans of their own, with PDF.js's blank space items
      // between, and on a two-column page the model's line begins with the
      // other column's words, so its lead says nothing about them. The
      // chain of items to the left on the same baseline, each within two
      // line heights of the next (a column gutter is wider), ends at the
      // lead the rules saw. A lead in
      // a math face is a formula's, not a list's, and does not count.
      const rowLead = (pair) => {
        const it = pair.item, y = it.transform[5], h = it.height || 1;
        const row = allPairs.filter((q) => q.item?.transform && /\S/.test(q.item.str || "") && Math.abs(q.item.transform[5] - y) <= h * 0.3)
          .sort((a, b) => a.item.transform[4] - b.item.transform[4]);
        let lead = pair;
        for (let i = row.indexOf(pair) - 1; i >= 0; i--) {
          const o = row[i].item;
          if (lead.item.transform[4] - (o.transform[4] + (o.width ?? 0)) > h * 2) break;
          lead = row[i];
        }
        return lead === pair || isMath(lead) || isSpecial(lead) ? null : lead;
      };
      for (const p of allPairs) {
        if (!p.div || !skipSet.has(p.div) || !p.item?.transform) continue;
        const li = lineModel.lineOf.get(p.item);
        if (li === undefined) continue;
        const { verdicts, feats, lines } = lineModel;
        const why = blockWhy.get(p.div), v = verdicts[li], f = feats[li];
        if (!LINE_MODEL_RELEASE[why] || v.label !== "text") continue;
        const shape = textShape(p.item.str);
        const before = rowLead(p);
        const lead = before ? textShape(before.item.str) : { num_lead: 0, list_mark: 0 };
        const line = { num_lead: f.num_lead || lead.num_lead, list_mark: f.list_mark || lead.list_mark };
        const ok = releasesKeep(why, v, LINE_MODEL_RELEASE, line, shape);
        if (ok) released.add(p.div);
        if (releaseTrace) {
          releaseTrace.push({ text: (p.item?.str || "").slice(0, 60), line: lines[li].map((t) => t[0]).join(" ").slice(0, 80), over: why, p: +v.p.toFixed(3),
            line_num_lead: f.num_lead, line_list_mark: f.list_mark, lead: before ? before.item.str.slice(0, 20) : null, ...shape, released: ok });
        }
      }
    }
    // A released span that another check keeps after all (the refs region,
    // the margin band, a region, the art) keeps its block reason in the DOM
    // — nothing changed for it, and the skip-reason diff between an option
    // run and a plain one stays a list of behaviour changes (a reason-only
    // change on every bibliography page drowned the real ones). The check
    // that kept it is recorded here instead, for the trace.
    const releaseVeto = new Map();
    for (const d of skipSet) if (!released.has(d)) d.dataset.fxTable = "1"; // debug/test marker
    // Tag bibliography-region spans so the references feature can skip annotating
    // the reference list's own "[N]" entry markers with citation cards (F1).
    for (const p of allPairs) if (p.div && inRefsBox(p.item)) p.div.dataset.fxRefs = "1";
    // Body-text height for the size filter. Prefer the document-wide body
    // height (from the references extractor, which reads every page) — a single
    // page can be dominated by small text (an appendix beside a big table, a
    // page of footnotes), skewing a per-page mode small and then dropping real
    // body prose as "larger than body". Fall back to the per-page mode until
    // the document-wide value arrives.
    const dominant =
      this.#bodyHeight ||
      this.#dominantHeight(
        allPairs.filter((p) => !skipSet.has(p.div) && !inRefsBox(p.item)),
      );
    // --- Running header/footer band, with a contiguity exemption. ---
    //
    // The 6% bands at the top and bottom of the page are where page numbers and
    // running heads live. They are ALSO where the last line of body text lands
    // on a paper with a tight bottom margin, and that line was being dropped in
    // silence: on one document 12 of 20 pages lost the final line of EVERY
    // column, with no skip reason recorded anywhere, because this cut runs
    // before any classifier that would have recorded one.
    //
    // What separates the two is isolation, not position. A running head or
    // footer sits alone, a full margin away from the text block; a final body
    // line is one line pitch below its predecessor. So the band still cuts,
    // unless the baseline chains back to a baseline in the body region within
    // one pitch — grown iteratively so that two body lines inside the band are
    // both admitted, while a footer block that only touches itself is not.
    const bandY0 = pageH * 0.06;
    const bandY1 = pageH * 0.94;
    const inBand = (y) => y - vy0 < bandY0 || y - vy0 > bandY1;
    const bodyBaselines = (() => {
      const ys = new Set();
      for (const { item } of allPairs) {
        if (!item?.transform) continue;
        const t = (item.str || "").trim();
        // Letterless runs (bare page numbers) and single characters never carry
        // emphasis anyway, so they must not vouch for a neighbour either.
        if (t.length < 2 || !/[A-Za-zÀ-ɏ]/.test(t)) continue;
        ys.add(Math.round(item.transform[5]));
      }
      return [...ys];
    })();
    const bandPitch = (dominant || pageH * 0.02) * 1.8;
    const bandOK = new Set(bodyBaselines.filter((y) => !inBand(y)));
    for (let pass = 0; pass < 4; pass++) {
      let grew = false;
      for (const y of bodyBaselines) {
        if (bandOK.has(y)) continue;
        for (const b of bandOK) {
          if (Math.abs(b - y) <= bandPitch) { bandOK.add(y); grew = true; break; }
        }
      }
      if (!grew) break;
    }

    // Document-level cut from setContentStart; until it arrives, a per-page
    // fast path keeps the common single-cover case (Abstract on page 1) right.
    // y grows upward in PDF coordinates: "above the heading" means y greater.
    let contentStart = this.#contentStart;
    if (!contentStart && pageNumber === 1) {
      const abstractPair = allPairs.find((p) => p.item && ABSTRACT.test(p.item.str));
      if (abstractPair) {
        contentStart = {
          page: 1,
          y: abstractPair.item.transform[5],
          h: abstractPair.item.height,
        };
      }
    }
    // Sub/superscript fragments (kept on canvas, F19). Collected up front so
    // the candidate filter can ALSO keep the text a script attaches to —
    // processing the base while its script stays canvas splits one
    // expression across two layers and the pair drifts apart.
    const scriptFrags = [];
    if (dominant) {
      for (const p of allPairs) {
        const it = p.item;
        if (!it?.height || !it.transform || it.height >= dominant * 0.8) continue;
        const t = (it.str || "").trim();
        if (!t || t.length > 4) continue;
        scriptFrags.push({
          x0: it.transform[4],
          x1: it.transform[4] + (it.width ?? 0),
          y: it.transform[5],
          number: /^\d{1,3}$/.test(t),
        });
      }
    }
    // Why a candidate was rejected HERE, not just in the block classifier.
    // This filter runs before #classifyBlocks's `dbg`, so its rejections used
    // to leave no trace at all: an unprocessed line read as "no reason
    // recorded", which is indistinguishable from a line the engine never saw.
    // That ambiguity is what hid the margin-band bug above. Never overwrite a
    // block-pass reason — that one is more specific.
    const reject = (div, why) => {
      if (globalThis.__fxDebug && div && !div.dataset.fxWhy) div.dataset.fxWhy = why;
      if (released.has(div) && !releaseVeto.has(div)) releaseVeto.set(div, why);
      return false;
    };
    // WORDS SPLIT ACROSS SPANS. PDF.js opens a new span at every font change,
    // so one word can arrive in pieces: TeX composes an accented letter from
    // two glyphs ("naïve" = "na" + "¨" + "ıve"), and an italic math letter
    // inside a word does the same ("ith" = math "i" + "th"). Emphasized
    // piece by piece, that bolds a prefix of EACH piece — two bold runs inside
    // one word. Stitch them: the piece that starts the word sizes its prefix
    // against the whole word; the pieces that continue it get none. Computed
    // over allPairs, not candidates, because the piece next door is often the
    // math glyph that is deliberately left on the canvas.
    const joins = joinRuns(allPairs);
    for (const [div, n] of leadIn) joins.set(div, { ...(joins.get(div) || {}), lead: n });
    // An operator's name that ends a prose span, its argument the math glyph
    // right after it — "and moreover, diam" M, ") = inf" — is notation like one
    // that is a span of its own (math-op): the segmenter leaves it plain (R73).
    for (const p of allPairs) {
      const it = p.item, m = it?.transform && it.height > 0 && /(?:^|[^A-Za-zÀ-ɏ-])([A-Za-z]{2,6})\s*$/.exec(it.str);
      if (!m || !(MATH_OP_SPAN.test(m[1]) || /^(?:diam|vol|Vol|Ric|osc)$/.test(m[1]))) continue;
      const end = it.transform[4] + (it.width ?? 0);
      if (allPairs.some(({ item: q }) => q !== it && q?.transform && q.str.trim() && isSpecial({ item: q }) &&
          q.transform[4] - end > -it.height * 0.2 && q.transform[4] - end < it.height * 0.45 && Math.abs(q.transform[5] - it.transform[5]) <= it.height * 0.5)) {
        joins.set(p.div, { ...(joins.get(p.div) || {}), operator: true });
      }
    }
    // The page's body face, by characters set in it: a one-letter run kept in
    // another face is a math variable whatever its name says (the kept j of
    // an optimisation paper's "j-th" was in a face named neither italic nor
    // math, and the next word's mask took its stem at 100%, R55).
    const faceChars = new Map();
    for (const p of allPairs) if (p.item?.fontName) faceChars.set(p.item.fontName, (faceChars.get(p.item.fontName) || 0) + (p.item.str || "").length);
    const bodyFont = [...faceChars].sort((a, b) => b[1] - a[1])[0]?.[0];
    const pageChars = [...faceChars.values()].reduce((a, b) => a + b, 0);
    // A face's FAMILY, by the stem of its PDF name: the subset tag, a
    // style suffix, a size and the first six letters that remain. Two
    // subsets of one face share it; the sans companion of a serif body
    // does not ("LinBiolinumT" beside "LinLibertineT", the ACM template's
    // \textsf). Italic variants are told apart by ITALIC_FONT, not here.
    const stemCache = new Map();
    const faceStem = (fontName) => {
      if (!fontName) return "";
      if (stemCache.has(fontName)) return stemCache.get(fontName);
      let stem = "";
      try {
        const f = pageView.pdfPage.commonObjs.get(fontName);
        stem = (f?.name ?? "").replace(/^[A-Z]{6}\+/, "").replace(/[-,_].*$/, "")
          .replace(/(?:Bold|Italic|Oblique|Regular|Roman|Medium|Light|Semibold|Book|MT|PS)+$/i, "")
          .replace(/\d+$/, "").toLowerCase().slice(0, 6);
      } catch { /* not resolved: no family */ }
      stemCache.set(fontName, stem);
      return stem;
    };
    const bodyStem = faceStem(bodyFont);
    const italicCache2 = new Map();
    // A piece of such a word follows the block pass: when any piece of the
    // word was kept for what it IS (a heading, a run-in lead, a table cell),
    // the whole word stays with it. Judged piece by piece, a run-in heading
    // whose first word TeX composed from an accent ("Mo¨" + "bius maps:")
    // lost its first fragment to the body — emphasized, beside a kept rest.
    const keptWord = (div) => {
      for (const dir of ["prev", "next"]) {
        let d = div;
        for (let hop = 0; hop < 6; hop++) {
          const e = joins.get(d);
          // A word broken at a line end is joined for its emphasis only: what
          // the line above was kept for (a formula ending "x-", a caption)
          // says nothing about the body line under it.
          if (!e || e[dir === "next" ? "wrapNext" : "wrapPrev"] || !(d = e[dir])) break;
          if (skipSet.has(d) && !released.has(d)) return true;
        }
      }
      return false;
    };
    // A font with no usable ToUnicode map gives the text layer a string that
    // is not the page's text: a Japanese paper's lines came out as Greek,
    // Armenian and Latin Extended-B code points with combining marks among
    // them, were masked, and were redrawn as that (R55). Letters of three
    // scripts in one span, or marks on a tenth of its characters, is text no
    // paper sets; the span stays on the canvas.
    const isMojibake = (s) => {
      const letters = s.match(/\p{L}/gu);
      const marks = (s.match(/\p{M}/gu) || []).length;
      // A combining mark with no letter of its own to sit on — a short
      // span of kana that came out as marks drew nothing (R55).
      if (marks && marks >= (letters?.length ?? 0)) return true;
      if (!letters || letters.length < 2) return false;
      if (marks > s.length * 0.1) return true;
      let scripts = 0;
      for (const re of MOJIBAKE_SCRIPTS) if (re.test(s)) scripts++;
      return scripts >= 3;
    };
    // On a page where whole lines are that wreck, every span with a letter
    // outside Latin is too: a two-character fragment of one script passes
    // the per-span test, was redrawn as nothing, and its mask whited out
    // the kana under it (R55, the Japanese paper's "せて").
    // Counted by the script and mark-density rules alone, not the lone-mark
    // rule: a math accent stored as a combining character ("x̂", "ȳ") is a
    // lone mark on a letter, and two of them on an ordinary page would have
    // turned every Greek letter and accented name into mojibake (R55 review).
    const wreck = (s) => {
      const letters = s.match(/\p{L}/gu);
      if (!letters || letters.length < 2) return false;
      if ((s.match(/\p{M}/gu) || []).length > s.length * 0.1) return true;
      let scripts = 0;
      for (const re of MOJIBAKE_SCRIPTS) if (re.test(s)) scripts++;
      return scripts >= 3;
    };
    let mojibakeLines = 0;
    for (const p of allPairs) if (wreck((p.div?.textContent || "").trim())) mojibakeLines++;
    const pageMojibake = mojibakeLines >= 2;
    const pairs = allPairs.filter((pair, idx) => {
      const { div, item } = pair;
      if (!div?.isConnected || div.dataset.fxDone) return false;
      const text = div.textContent;
      const trimmed = text ? text.trim() : "";
      if (!trimmed) return false;
      // Size relative to body, for the size probes (test introspection).
      if (globalThis.__fxDebug && dominant && item?.height) div.dataset.fxH = (item.height / dominant).toFixed(2);
      // A rotated span is a figure's — an axis label, a word set upright in
      // an attention plot. Redrawn, it took its advance for its height and
      // every word of a NeurIPS visualisation came out huge and stretched
      // across the figure (R55). Prose is never rotated on the page the
      // reader sees; a landscape page's rotation is the viewport's, not the
      // item's, so the angle is taken in the viewport's frame, as PDF.js
      // lays the span out.
      // ...and a ROTATED PAGE is processed not at all. The block rules read
      // an item's position in the page's own space, where a landscape page's
      // lines run down, not across: on a sideways table's page nothing
      // grouped into lines, and the one span the rules let through was the
      // table's caption (a public paper, JMLR layout). What a paper turns
      // sideways is a table or a figure; its text stays as the author set it.
      if ((pageView?.viewport?.rotation ?? 0) % 360 !== 0) return reject(div, "rotated-page");
      if (item?.transform && pageView?.viewport?.transform) {
        const v = pageView.viewport.transform, t = item.transform;
        const ax = v[0] * t[0] + v[2] * t[1], ay = v[1] * t[0] + v[3] * t[1];
        if (Math.abs(Math.atan2(ay, ax)) > 0.02) return reject(div, "rotated");
      }
      // Math/special glyphs stay on the CANVAS in the document's own face and
      // are never processed: a special-font run (math/mono/small-caps/bold
      // display), a span with no Latin letters (subscripts, operators,
      // bracketed numbers), or a single character (an italic variable like "I",
      // a lone digit/paren). PDF.js renders the text layer in a generic
      // substitute face, so re-drawing these would change the math's font and
      // weight; instead we leave them exactly as the document set them. They
      // are picked up as obstacles (see obstacleDivs), so neighbouring per-span
      // masks clamp around them and never white them out.
      // ...except a citation or an in-paper reference, which have to be
      // processed to be coloured: "[12]" always was; "(§3.5)," was not, and no
      // reference printed without a word ("§4.2", "(§3.5)") was ever coloured.
      const hasCitations = trimmed.includes("[") && findCitations(trimmed).length > 0;
      const hasRefs = trimmed.includes("§") && findInternalRefs(trimmed).length > 0;
      // ...or the number of a reference whose leader ends the line above:
      // "…in the proof of Theorem" / "2, for every n": the "2," has no letter
      // and would stay on the canvas, and a reference is coloured whole or
      // not at all, so the leader stayed black with it (R55). The item before
      // this one in reading order, on the baseline above, ending in a leader
      // word, says the number is body text.
      const continuesRef = () => {
        if (!REF_ITEM_START.test(trimmed) || idx <= 0) return false;
        let k = idx - 1;
        while (k > 0 && k > idx - 3 && !allPairs[k]?.item?.str.trim()) k--;
        const prev = allPairs[k];
        if (!prev?.item || !prev.div?.isConnected) return false;
        // ...or beside it, where the text layer is one item a word: "Listing",
        // "4", "gives", in one face and size (R73).
        if (prev.item.fontName === item.fontName && Math.abs(prev.item.transform[5] - item.transform[5]) < 0.5 &&
          Math.abs((prev.item.height || 0) - (item.height || 0)) < 0.1 && prev.item.transform[4] < item.transform[4] && /^\d/.test(trimmed)) return REF_LEADER_END.test(prev.item.str.trim());
        if (k !== idx - 1 || !(prev.item.transform[5] > item.transform[5] + (item.height || 8) * 0.5)) return false; // the line above
        return REF_LEADER_END.test(prev.item.str.trim());
      };
      const wordless = trimmed.length < 2 || (!/[A-Za-zÀ-ɏ]/.test(trimmed) && !hasCitations && !hasRefs);
      pair.refNumber = wordless && continuesRef();
      // (numbers and a citation, "40 [7].": no word to emphasise, and the citation takes its colour with the others — R73)
      pair.citesOnly = hasCitations && !/[A-Za-zÀ-ɏ]/.test(trimmed);
      if (isSpecial({ item }) || (wordless && !pair.refNumber)) {
        return reject(div, "special-or-short");
      }
      // An operator name set upright in the TEXT face beside mathematics —
      // "max" over an optimisation problem, "s.t." opening its constraint
      // row, "diag" in an inline "Γ = diag(γ)", "tr" before a parenthesis —
      // is notation (MATH_OP_SPAN): emphasised, it bolds "di" and "s" inside
      // a formula (R62, a private paper). The whole span is the name, and a
      // math glyph — a special face, or no letter at all — touches it on its
      // own baseline. A prose "max" is part of a longer span, or beside words.
      // The neighbours are found by position, not by the content stream's
      // order: mathematics is emitted in no reading order, and the item
      // before "tr" in the stream was a subscript two rows down.
      // A math glyph: a special face, no letter at all, a single character
      // — or, when `kept` is asked, any span the block pass left on the
      // canvas (the bracket of a probability, kept with its equation).
      const besideMath = (kept) => {
        if (!item?.transform || !(item?.height > 0)) return false;
        const h = item.height;
        const x0 = item.transform[4], x1 = x0 + (item.width ?? 0), y = item.transform[5];
        for (const q0 of allPairs) {
          const q = q0.item;
          if (!q || q === item || !q.transform || !q.str.trim()) continue;
          if (Math.abs(q.transform[5] - y) > h * 0.3) continue;
          const qx0 = q.transform[4], qx1 = qx0 + (q.width ?? 0);
          const gap = qx0 >= x1 ? qx0 - x1 : x0 - qx1;
          if (gap > h * 1.2 || gap < -h * 0.5) continue;
          const qt = q.str.trim();
          // Sentence punctuation alone is no math glyph: an italic "con-"
          // before its comma is prose.
          if (/^[.,;:!?'"’“”]+$/.test(qt)) continue;
          if (isSpecial({ item: q }) || !/[A-Za-zÀ-ɏ]/.test(qt) || qt.length < 2) return true;
          if (kept && q0.div && skipSet.has(q0.div) && !released.has(q0.div)) return true;
        }
        return false;
      };
      // ...with the bracket of its argument, when both are set in the text
      // face and reach the text layer as one item: "log(" before a math-face
      // "p" in an inline "− log(p)" was no operator's name to the test, and
      // "lo" went bold inside the formula (a public paper, ICCV layout).
      const opName = trimmed.replace(/^[([{]+|[([{)\]}]+$/g, "");
      if (MATH_OP_SPAN.test(opName) && besideMath(false)) return reject(div, "math-op");
      // A NAME set in a face other than the body's, one token, touching a
      // kept glyph on its baseline — an "accept" after "=", a "negl" before
      // its argument, a sans-face game name beside the bracket of a
      // probability. Mathematics names its quantities in \mathsf, \mathrm
      // and \text, and those words have no face the font tests know as
      // special; emphasised, their first letters went bold inside the
      // formulas of a proof page (R62, a private paper). Body prose is in
      // the body's face, and its words beside inline math keep their
      // emphasis.
      // Upright only: an italic word beside a bracket is emphasis in prose,
      // and an italic math variable is a special face already.
      const mathName = () =>
        !!bodyFont && item?.fontName && item.fontName !== bodyFont &&
        /^[A-Za-z][A-Za-z0-9-]*$/.test(trimmed) &&
        !this.#isItalicFont(pageView, item.fontName, italicCache2) && besideMath(true);
      if (mathName()) return reject(div, "math-name");
      // A lone capital and its opening bracket in a face of their own: a map
      // applied to its argument, "R (" in a script face (R73, a public paper).
      if (bodyFont && item?.fontName && item.fontName !== bodyFont && /^[A-Z]\s?[([]$/.test(trimmed)) return reject(div, "math-name");
      // ...or a named function and its bracket before a math glyph (R73).
      if (bodyFont && item?.fontName && item.fontName !== bodyFont && /^(?:[+=−-]\s*)?[A-Z][A-Za-z]{2,}\($/.test(trimmed) && besideMath(false)) return reject(div, "math-name");
      // ...or a formula's single letters with its signs, a bold vector in a
      // face of its own: "x)", "z =", "u+b" (R73, a public paper). No word to
      // emphasise, and drawn again it lost the accent the page sets over it —
      // an item of its own, with no width to keep a mask off.
      if (bodyFont && item?.fontName && item.fontName !== bodyFont && /[=+<>≤≥≈()[\]|]/.test(trimmed) && !/[A-Za-zÀ-ɏ]{2}/.test(trimmed) &&
        !hasCitations && !hasRefs && !continuesRef() && besideMath(false)) return reject(div, "math-letters");
      // The same accent over the letter a span opens with, whatever follows it.
      const accented = () => {
        if (!item?.transform || !(item.height > 0) || !/^[A-Za-z](?![A-Za-zÀ-ɏ'’])/.test(trimmed)) return false;
        for (let k = Math.max(0, idx - 4); k <= idx + 1; k++) {
          const q = allPairs[k]?.item;
          if (!q?.transform || q === item || q.fontName === item.fontName || !/^\p{M}+$/u.test(q.str.trim())) continue;
          if (Math.abs(q.transform[4] - item.transform[4]) < item.height * 0.5 && Math.abs(q.transform[5] - item.transform[5]) < item.height * 0.8) return true;
        }
        return false;
      };
      if (accented()) return reject(div, "accented");
      // A short name set small and off the baseline, hard after a math glyph,
      // is its index however long: at 0.81 of the body it was no script by
      // size (scriptFrags), and "H" stood plain with a bold "pid" (R73).
      if (dominant && item?.transform && item.height < dominant * 0.88 && /^[A-Za-z]{1,6}$/.test(trimmed) && allPairs.some(({ item: q }) => {
        if (q === item || !q?.transform || !(q.height > item.height * 1.05) || !isSpecial({ item: q })) return false;
        const gap = item.transform[4] - (q.transform[4] + (q.width ?? 0)), dy = Math.abs(q.transform[5] - item.transform[5]);
        return Math.abs(gap) < q.height * 0.2 && dy >= q.height * 0.08 && dy <= q.height * 0.6;
      })) return reject(div, "script-attach");
      // Two more names that are notation in the body's own face. A single
      // capitalised word that OPENS its line before an equals sign — the
      // label of an example row, "Input = [CLS] the man …", beside a "Label"
      // kept under it (a public paper). And the letters of a number: "BE"
      // and "BDh" between the digits of a hexadecimal constant, set as items
      // of their own hard against the digits either side.
      const neighbours = () => {
        if (!item?.transform || !(item?.height > 0)) return null;
        const h = item.height, x0 = item.transform[4], x1 = x0 + (item.width ?? 0), y = item.transform[5];
        let left = null, right = null;
        for (const q0 of allPairs) {
          const q = q0.item;
          if (!q || q === item || !q.transform || !q.str.trim() || Math.abs(q.transform[5] - y) > h * 0.3) continue;
          const qx0 = q.transform[4], qx1 = qx0 + (q.width ?? 0);
          if (qx0 >= x1 - h * 0.1 && (!right || qx0 < right.x0)) right = { x0: qx0, gap: qx0 - x1, t: q.str.trim(), font: q.fontName };
          if (qx1 <= x0 + h * 0.1 && (!left || qx1 > left.x1)) left = { x1: qx1, gap: x0 - qx1, t: q.str.trim(), font: q.fontName };
        }
        return { h, left, right };
      };
      if (/^[A-Z][A-Za-z]{1,15}$/.test(trimmed)) {
        const n = neighbours();
        if (n?.right && n.right.gap <= n.h * 1.2 && /^(?:=|:=|←)$/.test(n.right.t) && (!n.left || n.left.gap > n.h * 3)) return reject(div, "math-name");
      }
      if (/^[0-9A-Fa-f]{1,4}h?$/.test(trimmed) && /[A-Fa-f]/.test(trimmed)) {
        const n = neighbours();
        const digits = (s) => !!s && s.gap < n.h * 0.2 && /^[0-9A-Fa-f]*\d[0-9A-Fa-f]*$/.test(s.t);
        if (n && (digits(n.left) || digits(n.right))) return reject(div, "math-name");
      }
      // An IDENTIFIER set in another family than the body's: a command or
      // a channel name in the sans companion of a serif body (\textsf), one
      // token, upright, in a face carrying a tenth of the page's characters
      // at most. The paper marks it as a name the way small caps and
      // typewriter mark theirs, and those faces are kept; two such words
      // were emphasised among a page's kept typewriter tokens (R62, a
      // private paper). A sentence in another family keeps its emphasis
      // (it has spaces); so does an italic word (ITALIC_FONT).
      const otherFamily = () => {
        if (!bodyStem || !item?.fontName || item.fontName === bodyFont || /\s/.test(trimmed)) return false;
        // ("=" too: a run of a formula whose face draws a slash under that code,
        // its subscripts in one item with their letters — R73, a public paper.)
        if (!/^[A-Za-z][A-Za-z0-9._=-]*$/.test(trimmed) || (trimmed.match(/[A-Za-z]/g) || []).length < 2) return false;
        if ((faceChars.get(item.fontName) || 0) > pageChars * 0.1) return false;
        const stem = faceStem(item.fontName);
        if (!stem || stem === bodyStem) return false;
        // (Not a paragraph's last word, alone on its line under a line of prose
        // in the same face: R73, a private paper.)
        if (/^[a-zà-ÿ]{2,}\.$/.test(trimmed) && item.transform && allPairs.some(({ item: q }) => q !== item && q?.transform && q.fontName === item.fontName &&
              q.transform[5] > item.transform[5] && q.transform[5] - item.transform[5] <= item.height * 1.7 &&
              Math.abs(q.transform[4] - item.transform[4]) <= item.height && (q.str.match(/(?:^|\s)[a-zà-ÿ]{2,}(?=\s|$)/g) || []).length >= 3)) return false;
        return !this.#isItalicFont(pageView, item.fontName, italicCache2);
      };
      if (otherFamily()) return reject(div, "other-family");
      // Italic words that are a formula's ARGUMENT, hard between its brackets,
      // which are set in the mathematics' face and not the body's: "f(<some
      // words>) = 1" (R73, a private paper). Italics in brackets in prose have the body's.
      if (/^[A-Za-z][A-Za-z ]*[A-Za-z]$/.test(trimmed) && trimmed.length <= 24 && item?.fontName !== bodyFont && this.#isItalicFont(pageView, item?.fontName, italicCache2)) {
        const n = neighbours();
        if (n?.left && n.right && n.left.gap < n.h * 0.25 && n.right.gap < n.h * 0.25 && /[([]$/.test(n.left.t) && /^[)\]]/.test(n.right.t) &&
            n.left.font !== bodyFont && n.right.font !== bodyFont && n.left.font !== item.fontName &&
            // (A small-set abstract's brackets are not the body's either, "cells
            // (in vivo)": a mathematics face, or a relation after the bracket.)
            (isMath({ item: { fontName: n.left.font } }) || /^[)\]]+\s*[=<>≤≥≈∈]/.test(n.right.t) ||
             (/^[)\]]$/.test(n.right.t) && allPairs.some(({ item: q }) => {
               const past = (q?.transform?.[4] ?? 0) - (item.transform[4] + (item.width ?? 0));
               return past > 0 && past < n.h * 2 && Math.abs(q.transform[5] - item.transform[5]) <= n.h * 0.3 && /^[=<>≤≥≈∈]/.test(q.str.trim());
             })))) return reject(div, "math-name");
      }
      // ...and an italic name hard against a formula's single glyph in another
      // face, the field after its object: part of the formula (R73, a private
      // paper). By its place, not its family: the sans and the serif of one
      // foundry share a stem.
      const fieldName = () => {
        if (!/^[A-Za-z][A-Za-z0-9._-]*[A-Za-z0-9]$/.test(trimmed) || !item?.fontName || item.fontName === bodyFont || !this.#isItalicFont(pageView, item.fontName, italicCache2)) return false;
        const n = neighbours();
        return !!n?.left && n.left.gap < n.h * 0.12 && n.left.font !== item.fontName && /^[A-Za-z0-9.]$/.test(n.left.t);
      };
      if (fieldName()) return reject(div, "math-name");
      // ...or an OPERAND: an italic name hard between two signs, one of which prose
      // does not set against a word — "n ≤ <name>_k", "⟨X, <name>⟩", "<name>[i]"
      // (R73, private papers). A parenthesis or a comma alone is prose's too.
      const operand = () => {
        if (!/^[A-Za-z][A-Za-z0-9]*$/.test(trimmed) || !item?.fontName || item.fontName === bodyFont || !this.#isItalicFont(pageView, item.fontName, italicCache2)) return false;
        const n = neighbours();
        if (!n) return false;
        const near = (s) => !!s && s.gap < n.h * 0.45;
        const sign = /^(?:[_⟨⟩|=<>≤≥≠≈+−×·∈∉←→⊕∥∧∨∩∪]+|\[)$/;
        const L = near(n.left) ? n.left.t : "", R = near(n.right) ? n.right.t : "";
        if (sign.test(R) || (sign.test(L) && L !== "[")) return true;
        return false;
      };
      if (operand()) return reject(div, "math-name");
      // An IDENTIFIER by its spelling, whatever share of the page its face has: a
      // hump or an underscore inside one token set in a face of its own — oracle
      // and algorithm names, "GetKey", "is_ready" (R73).
      const identifier = () => {
        if (!bodyFont || !item?.fontName || item.fontName === bodyFont || !/^[A-Za-z][A-Za-z0-9_.]*[A-Za-z0-9]$/.test(trimmed)) return false;
        if (/[A-Za-z0-9]_[A-Za-z0-9]/.test(trimmed)) return true;
        if (this.#isItalicFont(pageView, item.fontName, italicCache2)) return false;
        return /[a-z][A-Z]|^[A-Z]{2,}[a-z]/.test(trimmed);
      };
      if (identifier()) return reject(div, "other-family");
      // Faked small caps: a font without small-cap glyphs sets \textsc as a
      // full-height capital followed by the word's remaining letters as
      // REDUCED capitals — "H"+"INT", "R"+"ETRIEVAL" (R55, a Times-set
      // submission's headings; the same in running text, "O"+"CTOPUS"). A
      // real small-caps face is caught by name in isSpecial; this shape has
      // no face of its own. The reduced run is a word FRAGMENT: emphasised,
      // its first letters go bold mid-word. It is all capitals, shorter than
      // body, and starts where a full-height item ending in a capital ends,
      // on the same baseline.
      const smallCapsTail = () => {
        // (several reduced words in one item too: a title's "…ROOFS FOR" after its full-height "P".)
        if (!/^[A-Z]{2,}(?:[ -][A-Z]+)*[A-Z.,;:]*$/.test(trimmed) || !dominant || !(item?.height < dominant * 0.9) || idx <= 0) return false;
        let k = idx - 1;
        while (k >= 0 && !allPairs[k]?.item?.str.trim()) k--;
        const prev = allPairs[k]?.item;
        if (!prev || !/[A-Z]$/.test(prev.str) || !(prev.height >= item.height * 1.1)) return false;
        const gap = item.transform[4] - (prev.transform[4] + prev.width);
        return Math.abs(prev.transform[5] - item.transform[5]) < item.height * 0.3 && Math.abs(gap) < item.height * 0.25;
      };
      if (smallCapsTail()) return reject(div, "smallcaps-tail");
      // ...and the full-height capital opening such a word when a hyphen rides
      // with it ("-C" + "ONTROL" in "LEAKAGE-CONTROL"): two characters, so
      // not short, and a letter, so processed — a bold C. The reduced tail
      // starts where it ends.
      const smallCapsHead = () => {
        // (...or a whole capital run before it: "X-Y" + "ZZZZ", an acronym and
        // the next word's capital in one item — a small-caps appendix title's
        // first token went bold once the block rule that used to take such
        // titles was confined to the first pages.)
        if (!/^(?:[A-Z0-9]*[-– ])*[A-Z]$/.test(trimmed) || !dominant || !item?.height) return false;
        let k = idx + 1;
        while (k < allPairs.length && !allPairs[k]?.item?.str.trim()) k++;
        const next = allPairs[k]?.item;
        if (!next || !/^[A-Z]{2,}/.test(next.str.trim()) || !(next.height < dominant * 0.9) || !(item.height >= next.height * 1.1)) return false;
        const gap = next.transform[4] - (item.transform[4] + (item.width ?? 0));
        return Math.abs(next.transform[5] - item.transform[5]) < next.height * 0.3 && Math.abs(gap) < next.height * 0.25;
      };
      if (smallCapsHead()) return reject(div, "smallcaps-head");
      // Mojibake (isMojibake, above): the span's text is not the page's.
      if (isMojibake(trimmed)) return reject(div, "mojibake");
      // ...and so is a span holding a C1 control or a non-character: a
      // Windows-1252 quotation mark read through the wrong encoding comes
      // out as "â€" plus U+009D or U+FFFF, which the overlay's face draws
      // as nothing while the canvas drew the PDF's own glyph for it, and
      // the span, stretched back to its measured width, closed the space
      // after the quote onto the next word (R58). A C0 control stands for a
      // glyph the PDF's font never named — a joined "tt" read as U+001D, and
      // the word lost both letters (R73). No paper's prose holds either.
      if (/[\u0000-\u0008\u000E-\u001F\u007F-\u009F\uFFFD\uFFFF]/.test(trimmed)) return reject(div, "mojibake");
      // ...a letter outside Latin, or a Latin letter from the Extended-B and
      // IPA blocks no paper's prose uses ("ȃ!" was the span over "せて").
      if (pageMojibake && /[ƀ-ʯ]|(?!\p{Script=Latin})\p{L}/u.test(trimmed)) return reject(div, "mojibake");
      // Sub/superscripts of math symbols — the "out"/"in"/"dev" under γ, S,
      // M — are set well below body size and are only a few characters.
      // They belong to the math cluster on the canvas: re-drawing such a
      // fragment ghosts it a fraction off its glyph and its mask can nick
      // the parent symbol. Footnotes/appendix small text are unaffected
      // (their spans are full words/lines, not ≤4-char fragments).
      if (dominant && item?.height && item.height < dominant * 0.8 && trimmed.length <= 4) {
        return reject(div, "script-size");
      }
      // ...and a LONGER one: a game's name over an adversary's advantage, a
      // "guess" over a variable — one token, under four fifths of the body,
      // starting where a body-size item ends and set above or below its
      // baseline as a script is (the scriptFrags window, read from the
      // script's side). A footnote's small text sits on rows of its own,
      // beside no body-size item (R62, a private paper's proof page).
      const scriptToken = () => {
        if (!dominant || !item?.transform || !(item?.height > 0) || item.height >= dominant * 0.8 || /\s/.test(trimmed)) return false;
        const x0 = item.transform[4], x1 = x0 + (item.width ?? 0), y = item.transform[5];
        for (const q0 of allPairs) {
          const q = q0.item;
          if (!q || q === item || !q.transform || !(q.height >= dominant * 0.8)) continue;
          const bh = q.height;
          const dy = y - q.transform[5]; // + = this token above the base's baseline
          const inWin = dy > 0 ? dy >= bh * 0.08 && dy <= bh * 0.6 : -dy >= bh * 0.08 && -dy <= bh * 0.45;
          if (!inWin) continue;
          const qx0 = q.transform[4], qx1 = qx0 + (q.width ?? 0);
          const gap = x0 >= qx1 ? x0 - qx1 : qx0 - x1;
          if (gap <= bh * 0.5 && gap >= -bh * 0.3) return true;
        }
        return false;
      };
      if (scriptToken()) return reject(div, "script-size");
      if (dominant && item?.height && item.height < dominant * SMALL_TEXT) return reject(div, "figure-text");
      // Block classification (#classifyBlocks) owns content-type: anything not
      // body text — headings, captions, tables, figures, equations — is here.
      // #classifyBlocks already recorded its own, more specific reason here.
      if (skipSet.has(div) && !released.has(div)) return reject(div, "block");
      if (keptWord(div)) return reject(div, "split-word");
      // Backup net for an over-sized heading/title the block pass let through.
      // Only the LARGER-than-body cut remains: a smaller-than-body cut would
      // drop legitimate small body text (footnotes, and appendices or notes set
      // a point smaller than the main body). The threshold is the DOCUMENT body
      // height, so a small-text-heavy page can't skew it and clip real prose.
      if (dominant && item?.height && item.height > dominant * 1.2) {
        return reject(div, "over-body");
      }
      // …and the TEXT such a script attaches to: a candidate with a kept
      // sub/superscript fragment hugging its edge (vertically offset from
      // its own baseline) is part of that expression — keep it whole on the
      // canvas rather than splitting it across layers. ONLY expression-sized
      // spans qualify: a full PROSE span whose last/first token happens to
      // carry a script ("…with a buffer larger than 2" + "10") must still be
      // processed — the width correction redraws its base token in place and
      // the kept script stays beside it as an obstacle; keeping the whole
      // span left entire prose lines unemphasized after inline math.
      // Expression-sized by LENGTH alone, "number of Γ" (11 characters, the
      // subscript "reg" under the Γ) is prose and was left plain with the
      // words around it (R55, a mathematics paper's abstract): two lowercase
      // words say prose, whatever the length.
      const proseWordsHere = (trimmed.match(/(?:^|[^A-Za-zÀ-ɏ])[a-zà-ɏ]{2,}(?![A-Za-zÀ-ɏ])/g) || []).length;
      // ...and a fragment that OPENS on sentence punctuation and a word
      // (". Let", ". Then,") is the sentence resuming after the formula,
      // not the formula's base: kept, it left one word plain mid-sentence
      // on three papers (R63's visual step).
      // A WORD, two letters at least: ", P" is a variable in the text face
      // with its script, and stays with it.
      // (...the bracket that closed on the formula before it: "), because", R73.)
      const resumes = /^[)\]]?[.,;:!?]\s*[A-Za-zÀ-ɏ]{2}/.test(trimmed);
      // ...and "model [VLL" before a raised plus and "10]" is a citation's key
      // of initials, with the word before it (R73, a public paper).
      const citeKey = /[a-z]{3,}\s+\[[A-Z][A-Za-z]{1,4}$/.test(trimmed);
      if (scriptFrags.length && item?.transform && item?.height && trimmed.length <= 12 && proseWordsHere < 2 && !resumes && !citeKey) {
        const sx0 = item.transform[4];
        const sx1 = sx0 + (item.width ?? 0);
        const sy = item.transform[5];
        for (const f of scriptFrags) {
          // Signed, asymmetric window (y grows upward): a superscript sits
          // ≤0.6h ABOVE its base's baseline, a subscript ≤0.45h BELOW it.
          // A symmetric 1h window also caught the NEXT line down — a
          // subscript hanging 0.3h under one line is ~0.9h above the next
          // line's baseline, which then lost its processing ("Finally, the
          // user signs…" after a List = {H_UID_1, …} line).
          const dy = f.y - sy; // + = frag above this item's baseline
          const inWin =
            dy > 0
              ? dy >= item.height * 0.08 && dy <= item.height * 0.6
              : -dy >= item.height * 0.08 && -dy <= item.height * 0.45;
          if (!inWin) continue; // same baseline / another line
          if (f.x0 > sx1 + 2 || f.x1 < sx0 - 2) continue; // not adjacent
          // A number raised after a whole word in the text's own face is a
          // footnote's mark, "the library³", and no exponent (R73, a public
          // paper: a word alone between two faces stood plain for it).
          if (f.number && dy > 0 && f.x0 >= sx1 - 2 && bodyFont && item.fontName === bodyFont && /^[A-Za-z][a-zà-ÿ]{3,}[.,;:)]?$/.test(trimmed)) continue;
          return reject(div, "script-attach");
        }
      }
      if (item?.transform) {
        const x = item.transform[4];
        const y = item.transform[5];
        if (inBand(y) && !bandOK.has(Math.round(y))) return reject(div, "margin-band");
        if (x - vx0 < pageW * 0.04) return reject(div, "left-margin");
        if (contentStart) {
          if (pageNumber < contentStart.page) return reject(div, "front-matter");
          // Front matter is what sits ABOVE the Abstract line — cut strictly
          // above it (more than half a line). In two-column layouts the other
          // column's first body line shares the Abstract lead's baseline
          // (5GShield/ACL: the right column starts level with "Abstract—…");
          // a same-baseline cut would skip exactly that first line. The
          // Abstract lead line itself is covered by the run-in/heading
          // classifiers, not by this cut.
          if (
            pageNumber === contentStart.page &&
            y >= contentStart.y + (contentStart.h || 9) * 0.6
          ) {
            return reject(div, "front-matter");
          }
        }
        if (inRefsBox(item)) return reject(div, "refs-region");
        // Running head or foot (document-wide repetition, setFurniture). The
        // margin cut above only reaches a one-line head: a three-line title
        // block repeated at the top of every odd page sat below it at 7pt and
        // was emphasized as body prose — and, being processed, showed a canvas
        // glyph peeking past its mask: one word rendered with a doubled letter.
        if (inFurniture(item)) return reject(div, "furniture");
        // Skip when a URL annotation covers most of the item (a long prose
        // item merely brushing a link keeps its emphasis — the regex-based
        // range exclusion handles the link part).
        const itemEnd = x + (item.width ?? 0);
        if (
          urlRects.some((r) => {
            if (y < r[1] - 2 || y > r[3] + 2) return false;
            const overlap = Math.min(itemEnd, r[2]) - Math.max(x, r[0]);
            return overlap > Math.max(2, (itemEnd - x) * 0.5);
          })
        ) {
          return reject(div, "link-annot");
        }
      }
      return true;
    });

    const settings = this.#settings;
    // Obstacles: every inked text-layer span we are NOT rendering on top (skip
    // set, headings, captions, tables, refs, size-filtered). Masks cover only
    // the canvas duplicate of spans we redraw — they must never white out an
    // obstacle, which would only exist on the canvas. We break runs at, and
    // clamp run padding away from, these. Measured lazily once in work() (needs
    // a live, non-hidden layout). Classification can vary between render passes
    // (async contentStart/refs/body-height), so this guard, not classification
    // stability, is what guarantees skipped content is never erased.
    const candidateDivs = new Set(pairs.map((p) => p.div));
    const obstacleDivs = allPairs
      .filter(
        (p) =>
          p.div &&
          p.div.isConnected &&
          !candidateDivs.has(p.div) &&
          /\S/.test(p.div.textContent || ""),
      )
      .map((p) => p.div);
    let obstacleRects = null;
    // obstacleRects as numbers (obstacleBoxes), its first obsN entries; the
    // list only grows, except when the page moved and every entry was
    // replaced (the frame shift below), which starts it over.
    let obsBox = new Float64Array(0);
    let obsN = 0;
    let pairAt = null; // text-layer div -> its place in allPairs, for the span after one
    const syncObstacles = () => {
      if (obsN < obstacleRects.length) {
        obsBox = obstacleBoxes(obstacleRects, obsN, obsBox);
        obsN = obstacleRects.length;
      }
    };
    // descenderZones the same way (zoneBoxes), for the mask pass.
    let zoneBox = new Float64Array(0);
    let zoneN = 0;
    const syncZones = () => {
      if (zoneN < descenderZones.length) {
        zoneBox = zoneBoxes(descenderZones, zoneN, zoneBox);
        zoneN = descenderZones.length;
      }
    };
    let frame = null; // the text layer's viewport position when the geometry below was recorded
    const snaps = new Set(); // canvas snapshots read by this pass (their `cr` is viewport geometry too)
    const artKept = new Set(); // spans kept for the vector art on them (work())
    const artBoxes = []; // their art, viewport rects [x0, y0, x1, y1] relative to the page
    const shadeRects = []; // the page's coloured fills, client rects with the colour each shows, smallest first (mask pass)
    const strikeBoxes = []; // thin bars within candidates' masks' reach, same frame
    const descenderZones = []; // kept glyph runs' descender bands, masks cut around them
    let wholeKept = null; // candidates whose text is left whole (leftWhole), obstacles from the start
    let zoneDrops = null; // candidates inside rule-bounded table zones — left on the canvas
    let inkCheck = null; // (rect) => canvas has ink under it — hidden-text veto
    let inkColor = null; // (rect) => { color: the glyphs' own colour unless black/grey, mixed: several }
    let inkRuns = null; // (span) => a mixed span's colours as character runs (see inkColor)
    let inkReads = 0; // colours inkColor read off the canvas (not from #inkMemo)
    let inkAhead = 0; // the pairs whose colour has been read ahead of their batch
    // Colour pass, mixed spans only (inkColor): every rect read first, in the
    // one layout the width pass left, then every wrap written. It runs at the
    // start of the idle period after its batch's (runsDue), not at the end of
    // the batch: there its first rect forced the style and layout of
    // everything the batch had just written — 4-7 ms a batch, three quarters
    // of what the runs cost, 24-105 ms a switch — work the frame between the
    // two periods does anyway. Nothing writes to the batch's spans in
    // between, and the rects are taken in the frame the pixels were read in
    // (inkRuns), so the runs are the ones the batch would have measured.
    let runsDue = [];
    const wholeInk = new Map(); // a span read as one colour, its last full stop still to be read -> that colour
    const paintRuns = () => {
      const due = runsDue;
      runsDue = [];
      if (this.#runsDue.get(pageNumber) === paintRuns) this.#runsDue.delete(pageNumber);
      if (holder.cancelled) return;
      const runsFor = due.map((span) => [span, inkRuns(span)]);
      for (const [span, read] of runsFor) {
        const runs = read ?? (wholeInk.has(span) ? [] : null);
        if (!runs) continue;
        if (runs.uniform) span.style.setProperty("--fx-ink", runs.uniform);
        else if (runs.length) {
          this.#inkRuns.set(span, { runs, len: span.textContent.length });
          wrapInk(span, runs);
        } else if (wholeInk.has(span)) span.style.setProperty("--fx-ink", wholeInk.get(span));
        wholeInk.delete(span);
      }
    };
    let inkFit = null; // (rect) => how line-like the ink under it is — overlap resolver
    const lowResSrc = (s) => s.csy < 1.5; // too coarse for reliable band metrics
    let overlapVeto = null; // candidates whose rects pile on another candidate
    let hiddenDrops = null; // overlap losers judged hidden — pristine, NOT obstacles
    let obstacleSuppress = null; // kept spans judged hidden — no obstacle push
    // Font size of a pristine span, read once per printed size (PDF.js sets it
    // from --font-height): a computed style per span is the dearer read.
    const sizeMemo = new Map();
    const fontPxOf = (div) => {
      const h = div.style.getPropertyValue("--font-height");
      let px = div.style.fontSize ? undefined : sizeMemo.get(h);
      if (px === undefined) {
        px = parseFloat(div.style.fontSize) || parseFloat(getComputedStyle(div).fontSize) || 0;
        if (h && !div.style.fontSize) sizeMemo.set(h, px);
      }
      return px;
    };
    // How far below its box's top the CANVAS set a span's baseline, as a
    // fraction of its font size: the PDF states the baseline, and the canvas
    // draws it there to a tenth of a pixel. Null where it cannot be told.
    const statedBaseline = (item, rect, px, layerRect) => {
      const t = item?.transform, vp = pageView.viewport;
      if (!t || !vpScale || !(px > 0) || Math.abs(t[1]) > 1e-6 || !(t[3] > 0) || !(vp?.height > 0)) return null;
      // A capped canvas gets a CSS box a little short of the page's, and its
      // content is squeezed into it; a detail canvas over it is not.
      const cb = pageView.detailView?.canvas ? null : pageView.canvas?.getBoundingClientRect();
      const box = cb?.height > 0 ? cb : layerRect;
      const y = box.top + (vp.convertToViewportPoint(t[4], t[5])[1] * box.height) / vp.height;
      return (y - rect.top) / px;
    };
    const ownFace = new Map(); // famKey -> the document's own face is registered
    const hasOwnFace = (key) => {
      if (!ownFace.has(key)) ownFace.set(key, this.#hasFace(key));
      return ownFace.get(key);
    };
    let wordIndex = 0;
    let i = 0;
    let stageYielded = false; // the one yield between the first stage and the batches
    // True canvas width of an item, straight from the PDF geometry. The
    // pristine DOM rect can NOT be trusted for this: when the embedded font
    // wasn't yet usable at text-layer layout time (Chrome), PDF.js measured
    // the span in the css fallback face and baked a stale --scale-x; once the
    // real face applies, the span's box no longer equals the canvas width.
    const vpScale =
      (pageView.viewport?.rotation ?? 0) % 360 === 0
        ? pageView.viewport?.scale || 0
        : 0;

    const work = (deadline) => {
      const tWork = timing ? performance.now() : 0;
      try { return workBody(deadline); } finally {
        if (timing) timing.chunks.push(Math.round(performance.now() - tWork));
      }
    };
    const workBody = (deadline) => {
      const tCallback = performance.now();
      // The next batch's size (BATCH_MS): CHUNK without a deadline or a cost
      // to go by, as before.
      const chunkNow = () => {
        if (!deadline) return CHUNK;
        // A page's first batch is a small one: the cost per span on hand is
        // the page before's, and a cover page's few light spans said nothing
        // about a body page's — its first sixty took 170 ms at a quarter of
        // this machine's speed, where the batches after it took 45.
        if (i === 0 || !(this.#spanMs > 0)) return Math.min(CHUNK, MIN_CHUNK * 2);
        // A callback run on its timeout has no idle time at all (the reader
        // is scrolling): it still gets a full batch's time, or a page under
        // a steady scroll would take seconds to finish.
        const idle = deadline.didTimeout ? BATCH_MS : deadline.timeRemaining();
        const room = Math.min(idle, BATCH_MS - (performance.now() - tCallback));
        return Math.max(MIN_CHUNK, Math.min(CHUNK, Math.floor(room / this.#spanMs)));
      };
      if (holder.cancelled) {
        holder.resolve();
        return;
      }
      // Geometry reads (getBoundingClientRect) are unreliable while the tab/
      // window is hidden or occluded — the browser suspends layout, so widths
      // can come back as 0 or stale. Measuring then bakes wrong --scale-x /
      // word-spacing corrections (collapsed, jammed text) that persist until a
      // re-process. If the window was switched away mid-run, pause and resume
      // when it is visible again, so every measurement happens on a live layout.
      if (typeof document !== "undefined" && document.hidden) {
        const onVisible = () => {
          if (document.hidden) return;
          document.removeEventListener("visibilitychange", onVisible);
          if (holder.cancelled) holder.resolve();
          else requestIdleCallback(work, { timeout: 200 });
        };
        document.addEventListener("visibilitychange", onVisible);
        return;
      }
      // Canvas reads (rule detection, ink/hidden-text checks) are only meaningful once the page's canvas render has
      // FINISHED. A re-process can start while PDF.js is still painting
      // (zoom re-render, font-settle refresh): getImageData then sees a
      // partially painted page — real lines read as inkless and get vetoed
      // as hidden text, unpredictably by zoom/timing. Wait for the paint.
      // (renderingState: 0 initial, 1 running, 2 paused, 3 finished; a
      // paused page resumes when it becomes visible, and holder.cancelled
      // breaks the wait if the page is reset/evicted meanwhile. Capped so a
      // page whose render never finishes — evicted, or paused offscreen
      // indefinitely — degrades to the best-effort read instead of hanging
      // the refresh chain.)
      const paintPending =
        (pageView.renderingState !== undefined && pageView.renderingState !== 3) ||
        (pageView.detailView && pageView.detailView.renderingState !== undefined && pageView.detailView.renderingState !== 3);
      if (!obstacleRects && paintPending && (holder.paintWaits = (holder.paintWaits || 0) + 1) <= 40) {
        setTimeout(() => {
          if (holder.cancelled) holder.resolve();
          else requestIdleCallback(work, { timeout: 200 });
        }, 150);
        return;
      }
      // Rules come from the page's baseline render, started here on the
      // page's first pass and cached for every later one. Wait for it (up to
      // ~15 s, once per page): a pass that went ahead would scan the live
      // canvas instead, and its decisions would depend on the zoom again.
      const baseline = obstacleRects ? null : this.#baselineRules(pageView);
      if (baseline && baseline.rules === undefined && (holder.ruleWaits = (holder.ruleWaits || 0) + 1) <= 100) {
        setTimeout(() => {
          if (holder.cancelled) holder.resolve();
          else requestIdleCallback(work, { timeout: 200 });
        }, 150);
        return;
      }
      // Vector art under a line — a circled number, a boxed label, a highlight
      // (vector-art.mjs): masking would erase it, so the span stays on the
      // canvas, and as an obstacle its neighbours' masks clamp around it.
      if (!obstacleRects && !holder.artChecked) {
        holder.artChecked = true;
        if (baseline?.scan) {
          for (const p of pairs) { reject(p.div, "ocr-layer"); candidateDivs.delete(p.div); }
          pairs.length = 0;
        }
        // The line classifier's keeps (lineVerdicts above; LINE_MODEL_KEEP):
        // a line named a table row or a heading at that class's confidence
        // or better keeps its candidates (`model-<class>`). Evidence beside
        // the rules, never against them. Its releases (LINE_MODEL_RELEASE)
        // were applied in the candidate filter and are recorded after the
        // art keeps below.
        if (lineModel) {
          const { lines, verdicts, lineOf } = lineModel;
          for (let i = pairs.length; i--; ) {
            const li = lineOf.get(pairs[i].item);
            if (li === undefined) continue;
            const v = verdicts[li];
            const need = LINE_MODEL_KEEP[v.label];
            if (need === undefined || v.p < need) continue;
            reject(pairs[i].div, "model-" + v.label);
            candidateDivs.delete(pairs[i].div);
            pairs.splice(i, 1);
          }
        }
        const art = baseline?.art;
        for (let i = pairs.length; art?.length && i--; ) {
          const box = artUnder(art, pairs[i].item);
          if (!box) continue;
          reject(pairs[i].div, "vector-art");
          artKept.add(pairs[i].div);
          // The art itself is an obstacle too: a boxed label's frame reaches past
          // the text box, and the next word's mask cut its right side off.
          if (!artBoxes.seen?.has(box)) artBoxes.push(pageView.viewport.convertToViewportRectangle(box));
          (artBoxes.seen ??= new Set()).add(box);
          candidateDivs.delete(pairs[i].div);
          obstacleDivs.push(pairs[i].div);
          pairs.splice(i, 1);
        }
        // A line with a word the page prints in another font than the text layer
        // says (misnamedWords): redrawn, its small capitals would come out as
        // ordinary letters.
        const misnamed = misnamedWords(baseline?.printed, allPairs.map((p) => p.item));
        for (let i = misnamed ? pairs.length : 0; i--; ) {
          const words = misnamed.get(pairs[i].item?.fontName);
          if (!words || !(pairs[i].item.str.normalize("NFKC").match(/[A-Za-z]{3,}/g) ?? []).some((w) => words.has(w))) continue;
          reject(pairs[i].div, "other-glyphs");
          candidateDivs.delete(pairs[i].div);
          obstacleDivs.push(pairs[i].div);
          pairs.splice(i, 1);
        }
        // The line classifier's releases (LINE_MODEL_RELEASE, applied in the
        // candidate filter) are recorded here, after the region and art
        // keeps. A released span still a candidate is reasoned
        // `model-text-over-<reason>`; the mask pass's vetoes never overwrite
        // a reason already recorded, so the whyskip probe counts the
        // releases that did not end in emphasis under that reason. A
        // released span that another check kept after all keeps its block
        // reason (releaseVeto). The trace (__fxLineModel) carries every
        // line's verdict, every candidate with its shape, and every
        // release, with the check that kept a released span after all.
        if (lineModel && globalThis.__fxDebug) {
          const { lines, verdicts, lineOf } = lineModel;
          const trace = (globalThis.__fxLineModel ??= {})[pageView.id] = {
            lines: lines.map((L, li) => ({ text: L.map((t) => t[0]).join(" ").slice(0, 60), label: verdicts[li].label, p: +verdicts[li].p.toFixed(3) })),
            candidates: releaseTrace,
            released: [],
          };
          for (const p of allPairs) {
            if (!released.has(p.div)) continue;
            const li = lineOf.get(p.item);
            const still = candidateDivs.has(p.div);
            if (still) p.div.dataset.fxWhy = "model-text-over-" + blockWhy.get(p.div);
            trace.released.push({ text: (p.item?.str || "").slice(0, 60), over: blockWhy.get(p.div), p: +verdicts[li].p.toFixed(3), kept: still ? null : releaseVeto.get(p.div) || "(none)" });
          }
        }
        // Thin bars within a mask's reach (vector-art.mjs barsNear) — a
        // strike-out, an underscore drawn as a rule, an underline, a stroke in
        // the leading — are cut out of every mask below, so the canvas's own
        // bar stays: struck text showed its bar only between the masked words,
        // as dashes, and "file_id" read "file id".
        const bars = baseline?.bars;
        const struck = new Set();
        for (const p of bars?.length ? pairs : []) {
          for (const bar of barsNear(bars, p.item)) {
            if (struck.has(bar)) continue;
            struck.add(bar);
            strikeBoxes.push(pageView.viewport.convertToViewportRectangle(bar));
          }
        }
        // Art on text that stays on the canvas anyway (a boxed "C2": the "C"
        // and "2" are kept for being short) is an obstacle too — only its
        // processed neighbour would otherwise decide how far its mask reaches.
        const kept = art?.length ? allPairs.filter((p) => p.div && !candidateDivs.has(p.div)) : [];
        for (const p of kept) {
          const box = artUnder(art, p.item);
          if (box && !artBoxes.seen?.has(box)) artBoxes.push(pageView.viewport.convertToViewportRectangle(box));
          if (box) (artBoxes.seen ??= new Set()).add(box);
        }
      }
      // The canvases' pixels, read in the worker before the block below needs
      // them (#prefetchPixels); the pass resumes when they arrive. Without a
      // worker, or if it fails, the block reads them here as it always did.
      if (!obstacleRects && holder.pixels === undefined) {
        holder.pixels = null; // in flight
        holder.pixelsSettled = pageView.renderingState === 3; // the base canvas had finished painting (inkColor's memo)
        this.#prefetchPixels(pageView)
          .then((m) => { holder.pixels = m ?? false; }, () => { holder.pixels = false; })
          .finally(() => {
            if (holder.cancelled) holder.resolve();
            else requestIdleCallback(work, { timeout: 200 });
          });
        return;
      }
      if (!obstacleRects && holder.pixels === null) return; // the read resumes the pass
      const layerRect = textLayerDiv.getBoundingClientRect();
      // A pass runs over several idle callbacks, and the page can move between
      // them (the reader scrolls; pages above settle). The obstacles, the cut
      // zones and the canvas snapshots' boxes were recorded in viewport
      // coordinates by the first call; the spans are measured afresh in each.
      // Out of step, a strike strip was cut where the bar no longer was, and a
      // colour was sampled from the wrong place on the canvas — a struck red
      // line read the blue of the line beside it. Move them with the page.
      if (frame) {
        const dx = layerRect.left - frame.left, dy = layerRect.top - frame.top;
        if (Math.abs(dx) > 0.01 || Math.abs(dy) > 0.01) {
          const moved = (r) => {
            if (!r || typeof r !== "object") return r;
            const o = { ...r };
            o.left = r.left + dx; o.right = r.right + dx; o.top = r.top + dy; o.bottom = r.bottom + dy;
            if (Number.isFinite(r.width)) o.width = r.width;
            if (Number.isFinite(r.height)) o.height = r.height;
            o.x = o.left; o.y = o.top;
            if (r.art && typeof r.art === "object") o.art = moved(r.art);
            if (r.core) o.core = moved(r.core);
            if (r.own) o.own = { ...r.own, left: r.own.left + dx, right: r.own.right + dx };
            return o;
          };
          if (obstacleRects) for (let n = 0; n < obstacleRects.length; n++) obstacleRects[n] = moved(obstacleRects[n]);
          obsN = 0;
          for (let n = 0; n < descenderZones.length; n++) descenderZones[n] = moved(descenderZones[n]);
          zoneN = 0;
          for (const sn of snaps) sn.cr = moved(sn.cr);
          // The shades too: recorded in the first stage in client coordinates,
          // read by the mask pass against spans measured afresh (R55 review).
          for (const s of shadeRects) { s.left += dx; s.right += dx; s.top += dy; s.bottom += dy; }
        }
      }
      frame = { left: layerRect.left, top: layerRect.top, width: layerRect.width, height: layerRect.height };
      const tObs = timing && !obstacleRects ? performance.now() : 0;
      if (!obstacleRects) {
        obstacleRects = [];
        // One snapshot per canvas for this whole block: the rule detection, the
        // ink checks and the colour reads all take the same painted
        // base canvas, and a readback is the most expensive thing here.
        // Dropped at the end of the block, so a re-render never reuses pixels.
        const snapMemo = new Map(holder.pixels || []);
        // Canvas line-art (table rules, box frames, underlines, separators)
        // becomes obstacles too, so masks clamp around it exactly like skipped
        // text — the text layer alone can't see these.
        const canvasRules = this.#detectCanvasRules(pageView, snapMemo);
        for (const r of canvasRules) obstacleRects.push(r);
        {
          // Viewport rects are relative to the page box the canvas and the text
          // layer share — not the page div, which has a border.
          const pb = pageView.textLayer.div.getBoundingClientRect();
          // The canvas does not always sit exactly on that box. A canvas whose
          // resolution PDF.js caps (a large page, a high zoom) draws the whole
          // viewport into its pixels and then gets a CSS box rounded a few px
          // short of the viewport: its content is squeezed into it, by up to
          // 2 px at the far edge at 150%. The cuts below, made to show the
          // canvas's own ink, cover where the canvas drew it too — a strike
          // bar near the foot of a page was cut out 2 px below its ink, which
          // the mask then covered.
          const cb = pageView.canvas?.getBoundingClientRect();
          const vw = pageView.viewport?.width, vh = pageView.viewport?.height;
          const onCanvas = cb && cb.width > 0 && cb.height > 0 && vw > 0 && vh > 0;
          const fx = onCanvas ? cb.width / vw : 1, fy = onCanvas ? cb.height / vh : 1;
          // Canvas pixels per CSS px. A capped canvas has fewer than one: a
          // thin bar is smeared over a whole canvas row (2.3 CSS px at 300%),
          // so its cut covers the rows it falls in, not just its geometry.
          const ky = onCanvas ? pageView.canvas.height / cb.height : 1;
          const rowUp = (y) => cb.top + Math.floor((y - cb.top) * ky) / ky;
          const rowDown = (y) => cb.top + Math.ceil((y - cb.top) * ky) / ky;
          // [left, top, right, bottom] covering a viewport rect in both frames.
          const both = (x0, y0, x1, y1) => {
            const l = Math.min(x0, x1), r = Math.max(x0, x1), t = Math.min(y0, y1), b = Math.max(y0, y1);
            if (!onCanvas) return [pb.left + l, pb.top + t, pb.left + r, pb.top + b];
            return [
              Math.min(pb.left + l, cb.left + l * fx), Math.min(pb.top + t, ky < 1 ? rowUp(cb.top + t * fy) : cb.top + t * fy),
              Math.max(pb.left + r, cb.left + r * fx), Math.max(pb.top + b, ky < 1 ? rowDown(cb.top + b * fy) : cb.top + b * fy),
            ];
          };
          for (const [x0, y0, x1, y1] of artBoxes) {
            const art = { left: pb.left + Math.min(x0, x1), right: pb.left + Math.max(x0, x1), top: pb.top + Math.min(y0, y1), bottom: pb.top + Math.max(y0, y1) };
            obstacleRects.push(art);
            // ...and cut out of every mask outright: a clamp gives way where a
            // mask's own glyphs reach the frame (the comma after a boxed "C2").
            const [l, t, r, b] = both(x0, y0, x1, y1);
            descenderZones.push({ left: l - 1, right: r + 1, top: t - 1, bottom: b + 1 });
          }
          // The page's coloured fills (vector-art.mjs shades, each sampled for
          // the colour it shows by the rules worker), innermost first: a span
          // on one gets its mask in that colour (R55, the white band behind
          // every line of a grey "Key Finding" box). From the baseline entry
          // itself when this pass was handed its obstacles.
          const shadeBase = baseline ?? (pageView.pdfPage ? this.#ruleBaseline.get(pageView.pdfPage) : null);
          if (onCanvas && shadeBase?.shades?.length && shadeBase.w > 0 && shadeBase.h > 0) {
            const sx = cb.width / shadeBase.w, sy = cb.height / shadeBase.h;
            // Paper-coloured fills stay in the list with no colour: the
            // innermost lookup must find a white box inside a grey panel
            // before the panel, and paint white there (R55 review).
            for (const s of shadeBase.shades) {
              shadeRects.push({ left: cb.left + s.x0 * sx, right: cb.left + s.x1 * sx, top: cb.top + s.y0 * sy, bottom: cb.top + s.y1 * sy, color: s.color ?? null });
            }
            shadeRects.sort((a, b) => (a.right - a.left) * (a.bottom - a.top) - (b.right - b.left) * (b.bottom - b.top));
          }
          // Each bar, cut out exactly (half a px of antialiasing each side):
          // the strip shows the bar's own ink. Not an obstacle — the words
          // around it are processed.
          for (const [x0, y0, x1, y1] of strikeBoxes) {
            const [l, t, r, b] = both(x0, y0, x1, y1);
            // Each frame's bar at least 1 px thick, then half a px either side.
            const grow = Math.max(0, (1 - (Math.max(y0, y1) - Math.min(y0, y1))) / 2) + 0.5;
            descenderZones.push({ left: l, right: r, top: t - grow, bottom: b + grow });
          }
        }
        // HIDDEN-TEXT guard. A PDF's text layer can carry items the canvas
        // never painted (invisible render mode / OCR overlays / hidden
        // duplicate layers); processing such a span re-renders it VISIBLY on
        // top of the real content. If the canvas has no ink under a
        // candidate's pristine rect, leave it exactly as it is — invisible.
        // Disabled when the whole canvas reads blank (unpainted/prefetch).
        inkCheck = null;
        try {
          // The page can carry TWO canvases: the base render — whose
          // resolution PDF.js CAPS on large pages/zooms (maxCanvasPixels /
          // canvas-area limits, outputScale dropping even below 1) — and a
          // full-resolution DETAIL canvas over the visible area. The band
          // metrics below need the sharpest pixels covering each rect: at a
          // capped base resolution, tight leading bleeds the neighbours'
          // ink into a line's edge rows and the fit scores turn to noise.
          const readCanvas = (canvas) => this.#snapshotFor(canvas, snapMemo);
          const base = readCanvas(pageView.canvas);
          if (base) snaps.add(base);
          const inkedIn = (s, i) => s.d[i + 3] > 40 && 0.299 * s.d[i] + 0.587 * s.d[i + 1] + 0.114 * s.d[i + 2] < 200;
          if (base) {
            const detail = pageView.detailView?.renderingState === 3 ? readCanvas(pageView.detailView.canvas) : null;
            if (detail) snaps.add(detail);
            const useDetail = detail && detail.csx > base.csx * 1.2;
            // The canvas each snapshot was read from, when it had finished
            // painting before it was read (inkColor's memo). PDF.js paints
            // every render into a canvas of its own and never draws on a
            // finished one again, so such a canvas's pixels stay what they
            // were; one read while still painting (a pass that stopped
            // waiting for it) is not remembered.
            const canvasOf = new Map();
            if (pageView.renderingState === 3 && holder.pixelsSettled !== false) canvasOf.set(base, pageView.canvas);
            if (detail) canvasOf.set(detail, pageView.detailView.canvas);
            const srcFor = (rect) => {
              if (useDetail) {
                const c = detail.cr;
                if (rect.left >= c.left - 1 && rect.right <= c.right + 1 && rect.top >= c.top - 1 && rect.bottom <= c.bottom + 1) return detail;
              }
              return base;
            };
            // What a verdict was read from, for the detail-canvas retry.
            const pageBoxOf = (rect) => (frame.width > 0 && frame.height > 0 ? [
              (rect.left - frame.left) / frame.width, (rect.top - frame.top) / frame.height,
              (rect.right - frame.left) / frame.width, (rect.bottom - frame.top) / frame.height,
            ] : null);
            const noteRetry = (rect, s, kind, verdict) => {
              if (s === base && !lowResSrc(s)) return; // sharp already
              const box = pageBoxOf(rect);
              if (box) this.#inkRetry.note(pageNumber, box, s !== base, kind, verdict);
            };
            // A retry that has to read the base again keeps the sharp verdict.
            const sharpVerdict = (rect, s, kind) => {
              const box = s === base && lowResSrc(s) ? pageBoxOf(rect) : null;
              return box ? this.#inkRetry.judged(pageNumber, box, kind) : undefined;
            };
            // page-level sanity: an unpainted canvas must not veto everything
            // Stops at the threshold: the count is only ever compared against
            // it, and a painted page crosses it within the first fraction of
            // the scan (a blank one still pays the full sweep, as it must).
            let pageInk = 0;
            for (let i = 0; i < base.d.length; i += 16 * 4) {
              if (inkedIn(base, i) && ++pageInk > 200) break;
            }
            if (pageInk > 200) {
              // Sample only the CORE band (middle 40% of the height): a
              // hidden line sitting in the leading GAP between two printed
              // lines would otherwise read its neighbours' ascenders/
              // descenders as its own ink. Real glyphs put well over 2% dark
              // coverage in their core band.
              // The text's own COLOUR. The overlay redraws processed text in the
              // reading colour, which turned a paper's coloured prose black —
              // blue revision text, a highlighted claim — so the canvas ink's
              // colour is read and kept when it is clearly chromatic; black and
              // grey text keep the reading colour.
              //
              // Read as each channel's DARKNESS summed over the core band, not
              // pixel by pixel: the browser's subpixel antialiasing tints a
              // black glyph's edges, and the sums cancel the tints (inkColour).
              //
              // Darkness against the PAPER UNDER THE GLYPH, not against white:
              // a highlight, a shaded table cell or a listing's background is
              // itself unequal in its channels, and summed as ink it turned black
              // text on yellow olive. Ink over a background darkens each channel
              // by the same FRACTION of that background, so 1 - value/background
              // comes out level for black ink on any paper. The background is
              // each column's brightest value over the whole box (bg rows), which
              // the gaps between lines and letters always reach; a column on a
              // dark background (light text on dark) is left out.
              const darkness = (s, x0, x1, y0, y1, step, b0, b1) => {
                const d = [0, 0, 0];
                let n = 0;
                const bg = [0, 0, 0];
                let fill = null;
                for (let x = x0; x < x1; x += step) {
                  bg[0] = bg[1] = bg[2] = 0;
                  let r = 0, g = 0, b = 0;
                  for (let y = b0; y < b1; y++) {
                    const i = (y * s.W + x) * 4;
                    if (s.d[i + 3] <= 40) continue;
                    if (s.d[i] > bg[0]) bg[0] = s.d[i];
                    if (s.d[i + 1] > bg[1]) bg[1] = s.d[i + 1];
                    if (s.d[i + 2] > bg[2]) bg[2] = s.d[i + 2];
                    if (y < y0 || y >= y1) continue;
                    if (s.d[i] > r) r = s.d[i];
                    if (s.d[i + 1] > g) g = s.d[i + 1];
                    if (s.d[i + 2] > b) b = s.d[i + 2];
                  }
                  // The column's lightest is its paper — but a highlighter's
                  // stroke lower than the line's box leaves white above it,
                  // against which the yellow read as ink and the black words
                  // came out olive (R73). A flat fill in the rows read (one
                  // value, wider than a glyph's edge) is the paper there, and under
                  // the stem beside it, which leaves none of it to see.
                  if (Math.max(bg[0] - r, bg[1] - g, bg[2] - b) >= 24) {
                    const is = (px, y) => {
                      const i = (y * s.W + px) * 4;
                      return px >= 0 && px < s.W && Math.abs(s.d[i] - r) <= 4 && Math.abs(s.d[i + 1] - g) <= 4 && Math.abs(s.d[i + 2] - b) <= 4;
                    };
                    let flat = 0; // rows of it two columns wide: a stem's edge is one value too, one column of it
                    for (let y = y0; y < y1; y++) if (is(x, y) && (is(x - 1, y) || is(x + 1, y))) flat++;
                    if (r >= 128 && g >= 128 && b >= 128 && flat >= Math.max(3, (y1 - y0) * 0.25)) fill = [r, g, b];
                    if (fill) { bg[0] = fill[0]; bg[1] = fill[1]; bg[2] = fill[2]; }
                  } else fill = null;
                  if (bg[0] < 128 || bg[1] < 128 || bg[2] < 128) continue;
                  for (let y = y0; y < y1; y++) {
                    const i = (y * s.W + x) * 4;
                    if (s.d[i + 3] <= 40) continue;
                    d[0] += Math.max(0, 1 - s.d[i] / bg[0]);
                    d[1] += Math.max(0, 1 - s.d[i + 1] / bg[1]);
                    d[2] += Math.max(0, 1 - s.d[i + 2] / bg[2]);
                    if (inkedIn(s, i)) n++;
                  }
                }
                return { d, n };
              };
              // Chroma (on 255) a colour must reach. Over a whole span the tints
              // cancel to a few points, and 60 lets a dark navy or forest green
              // (70 and more) through. A window or a single letter cuts through
              // glyphs and keeps one edge's tint without the other's — plain
              // black reads up to ~90 there — so it must show STRONG colour,
              // as revision and link colours are (128-255). A line mixing black
              // with a dark colour is therefore not split: it takes one colour.
              const SPAN_CHROMA = 60, LOCAL_CHROMA = 120;
              const hueOf = (rgb) => (rgb ? rgb.indexOf(Math.max(...rgb)) : -1);
              // One span can carry SEVERAL colours — a latexdiff line runs black,
              // red and blue within one text item — and one colour for all of it
              // turned the struck red words black, or black words red. `mixed`
              // says so: windows about an em wide along the span that disagree
              // (one coloured, one neutral, or two hues). Such a span is coloured
              // per character (inkRuns, after the width pass).
              // The pixels inkOf reads for a rect: the snapshot, the columns,
              // the core band's rows and the whole box's rows.
              const windowOf = (rect) => {
                const s = srcFor(rect);
                return {
                  s,
                  x0: Math.max(0, Math.floor((rect.left - s.cr.left) * s.csx)),
                  x1: Math.min(s.W, Math.ceil((rect.right - s.cr.left) * s.csx)),
                  y0: Math.max(0, Math.floor((rect.top + rect.height * 0.3 - s.cr.top) * s.csy)),
                  y1: Math.min(s.H, Math.ceil((rect.bottom - rect.height * 0.3 - s.cr.top) * s.csy)),
                  b0: Math.max(0, Math.floor((rect.top - s.cr.top) * s.csy)),
                  b1: Math.min(s.H, Math.ceil((rect.bottom - s.cr.top) * s.csy)),
                };
              };
              const inkOf = (rect, step, minPx, need, local, windows = true) => {
                const { s, x0, x1, y0, y1, b0, b1 } = windowOf(rect);
                const all = darkness(s, x0, x1, y0, y1, step, b0, b1);
                if (all.n < minPx) return { color: null, n: all.n, mixed: false, d: all.d };
                const rgb = inkColour(all.d, need, local);
                // Windows about a letter wide (0.6 em): a single coloured letter
                // among black ones (a category letter in a sentence) is most of
                // one, where an em-wide window let its neighbours dilute it below
                // the bar. Each window ends at the faintest column near its
                // width — between letters — so it holds whole glyphs, whose tints
                // cancel, and does not cut one through. A single struck letter is
                // a handful of pixels, so a window counts from four.
                const seen = new Set();
                if (windows) {
                  const win = Math.max(4, Math.round(rect.height * 0.6 * s.csx));
                  const col = [];
                  for (let x = x0; x < x1; x++) {
                    let t = 0;
                    for (let y = y0; y < y1; y++) {
                      const i = (y * s.W + x) * 4;
                      t += 765 - s.d[i] - s.d[i + 1] - s.d[i + 2];
                    }
                    col.push(t);
                  }
                  const reach = Math.max(1, Math.round(win / 3));
                  for (let a = 0; a < col.length && seen.size < 2; ) {
                    let cut = Math.min(col.length, a + win);
                    if (cut < col.length) {
                      for (let c = Math.max(a + 2, cut - reach); c <= Math.min(col.length - 1, cut + reach); c++) if (col[c] < col[cut]) cut = c;
                    }
                    const w = darkness(s, x0 + a, x0 + cut, y0, y1, step, b0, b1);
                    // (In a span that reads coloured as a whole, a window
                    // under the letter's bar counts at the span's, in a shape
                    // no tint has: dark green beside black is two colours,
                    // and was one — the black words went green.)
                    if (w.n >= 4) seen.add(hueOf(inkColour(w.d, LOCAL_CHROMA, false) ?? (rgb ? inkColour(w.d, SPAN_CHROMA, true) : null)));
                    a = cut;
                  }
                }
                return { color: rgb ? `rgb(${rgb.join(", ")})` : null, n: all.n, mixed: seen.size > 1, d: all.d };
              };
              // A span's box ends at its glyphs' advances, and the subpixel
              // tint spills a pixel or so past them: cut off at one end, it
              // left a few-letter span ("if", "CN") tinted. Spans are set apart
              // by spaces, so the box is read two canvas pixels wider on each
              // side, taking in the spill and nothing else. What a few letters
              // leave over is still up to ~95, so under three ems a span must
              // show strong colour — but whole, it is judged as a span: a bright
              // orange category letter is ink, not a tint.
              //
              // The answer is a function of the pixels read and nothing else,
              // so a span read again over the same pixels of the same
              // finished canvas takes the answer it had (#inkMemo): every
              // pass after a page's first — each page of a font switch —
              // read its spans' colour afresh, 7-23 ms a batch on the page in
              // view, whose detail canvas has the most pixels. The key is
              // the window inkOf reads, in that canvas's pixels.
              inkColor = (rect, span) => {
                const pad = 2 / srcFor(rect).csx;
                const wide = { left: rect.left - pad, right: rect.right + pad, top: rect.top, bottom: rect.bottom, width: rect.width + 2 * pad, height: rect.height };
                const need = rect.width >= rect.height * 3 ? SPAN_CHROMA : LOCAL_CHROMA;
                const w = windowOf(wide);
                const canvas = span ? canvasOf.get(w.s) : undefined;
                const key = canvas
                  ? `${w.x0} ${w.x1} ${w.y0} ${w.y1} ${w.b0} ${w.b1} ${need} ${Math.max(4, Math.round(wide.height * 0.6 * w.s.csx))}`
                  : null;
                const memo = key ? this.#inkMemo.get(span) : undefined;
                if (memo && memo.canvas === canvas && memo.key === key) return memo.ink;
                const ink = inkOf(wide, 2, 12, need, false);
                // A short span in a DARK colour (one word of forest green, a
                // text item of its own) is under the strong bar and was drawn
                // black beside its green line. What a few black letters leave
                // over is a tint's shape; a colour of 80 in no tint's shape
                // is the ink's.
                if (!ink.color && need === LOCAL_CHROMA && ink.n >= 12) {
                  const dark = inkColour(ink.d, 80, true);
                  if (dark) ink.color = `rgb(${dark.join(", ")})`;
                }
                inkReads++;
                if (key) this.#inkMemo.set(span, { canvas, key, ink: { color: ink.color, mixed: ink.mixed } });
                return ink;
              };
              // A mixed span's colour per character, measured where the width
              // pass left each glyph: over its own canvas ink in the original
              // face, and close to it in a reading face. The rects are taken
              // NOW, so they are moved into the frame the pixels were read in
              // (the page may have scrolled since).
              inkRuns = (span) => {
                const now = pageView.canvas?.getBoundingClientRect();
                if (!now) return null;
                const dx = base.cr.left - now.left, dy = base.cr.top - now.top;
                const range = document.createRange();
                const walker = document.createTreeWalker(span, NodeFilter.SHOW_TEXT);
                const chars = [];
                for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                  for (let k = 0; k < node.data.length; k++) {
                    if (/\s/.test(node.data[k])) { chars.push({ space: true }); continue; }
                    range.setStart(node, k);
                    range.setEnd(node, k + 1);
                    const r = range.getBoundingClientRect();
                    if (!(r.width > 0 && r.height > 0)) { chars.push({}); continue; }
                    // The letter's box widened by its tint's spill: the whole glyph,
                    // whose tints cancel, plus a neighbour's facing edge on each
                    // side, whose tints are of opposite hues and mostly cancel too.
                    const pad = 1.5 / base.csx;
                    const ink = inkOf({ left: r.left - pad + dx, right: r.right + pad + dx, top: r.top + dy, bottom: r.bottom + dy, height: r.height }, 1, 4, LOCAL_CHROMA, false, false);
                    // A faint glyph is mostly the facing edge of the letter before
                    // it, with nothing on the other side to cancel that tint: a
                    // tint-shaped colour there is the tint (the strict, local
                    // reading).
                    const faint = ink.n < 24;
                    const rgb = faint ? inkColour(ink.d, LOCAL_CHROMA, true) : null;
                    const color = faint ? (rgb ? `rgb(${rgb.join(", ")})` : null) : ink.color;
                    const punct = !/[\p{L}\p{N}]/u.test(node.data[k]);
                    if (punct) {
                      // Read strictly, and kept only where it agrees with the
                      // letter before it (colourRuns): "data," struck red stays
                      // red, the black comma after a green link digit black.
                      // (A dark colour reads below the letter's bar: the
                      // span's bar, in a shape no tint has, speaks for it.)
                      // inkOf reads the middle of the box it is given, where a comma
                      // or full stop has next to no ink: it took the colour of the
                      // link digit whose edge stood there (R73). Those are read at
                      // the foot of the line, by a box whose middle that is.
                      const foot = /[.,]/.test(node.data[k]);
                      const read = (l, to) => {
                        const t = r.top + dy + (foot ? r.height * 0.33 : 0);
                        return inkOf({ left: l - pad + dx, right: to + pad + dx, top: t, bottom: t + r.height * (foot ? 0.95 : 1), height: r.height * (foot ? 0.95 : 1) }, 1, 4, LOCAL_CHROMA, false, false);
                      };
                      const at = foot ? read(r.left, r.right) : ink;
                      let own = at.n >= 4 ? inkColour(at.d, LOCAL_CHROMA, true) ?? inkColour(at.d, SPAN_CHROMA, true) ??
                        // (orange and light blue have a tint's shape: a span that is one colour vouches for them)
                        (wholeInk.has(span) ? inkColour(at.d, SPAN_CHROMA, false) : null) : null;
                      // The width pass can also leave the mark a pixel or two left
                      // of its canvas copy, over that digit. With a space after it,
                      // the ink half a width further on is the mark's alone: plain
                      // black there, the colour was the digit's.
                      if (own && (k + 1 >= node.data.length || /\s/.test(node.data[k + 1]))) {
                        const far = read(r.left + r.width / 2, r.right + r.width / 2);
                        const c = far.n >= 4 ? inkColour(far.d, 0, false) : null;
                        if (c && Math.max(...c) - Math.min(...c) < 45) own = null;
                      }
                      chars.push({ punct: true, color: own ? `rgb(${own.join(", ")})` : null, n: at.n });
                    } else if (ink.n < 4) chars.push({});
                    else if (color) chars.push({ color, n: ink.n });
                    else {
                      // Below the letter's bar: a dark colour (forest green,
                      // maroon) reads there, and so does what one edge's tint
                      // leaves on black. `weak` is the reading at the span's
                      // bar in a shape no tint has; the letter's word decides
                      // (colourRuns). `unsure`: neither that nor plainly grey.
                      const w = inkColour(ink.d, SPAN_CHROMA, true);
                      const raw = inkColour(ink.d, 0, false);
                      const ch = { color: null, n: ink.n };
                      if (w) ch.weak = `rgb(${w.join(", ")})`;
                      else if (raw && Math.max(...raw) - Math.min(...raw) >= 45) ch.unsure = true;
                      chars.push(ch);
                    }
                  }
                }
                if (globalThis.__fxDebug) span.dataset.fxChars = chars.map((c) => (c.space ? "_" : c.punct ? "p" : !("color" in c) ? "?" : c.color ? "C" : c.weak ? "w" : c.unsure ? "u" : "n") + (c.n ?? "")).join(" "); // test introspection
                return colourRuns(chars);
              };
              // `exact`: judge a rect of ANY width — the symbol probe below
              // asks about one-pixel columns beside a kept glyph, which the
              // "too small to judge" answer below called ink every time, so
              // the probe never stopped (R55 review); an exact probe also
              // never registers the low-resolution retry, which a blank
              // column beside a glyph is not evidence for.
              inkCheck = (rect, exact = false) => {
                const s = srcFor(rect);
                const earlier = exact ? undefined : sharpVerdict(rect, s, "ink");
                if (earlier !== undefined) return earlier;
                const bandT = rect.top + rect.height * 0.3;
                const bandB = rect.bottom - rect.height * 0.3;
                const x0 = Math.max(0, Math.floor((rect.left - s.cr.left) * s.csx));
                const x1 = Math.min(s.W, Math.ceil((rect.right - s.cr.left) * s.csx));
                const y0 = Math.max(0, Math.floor((bandT - s.cr.top) * s.csy));
                const y1 = Math.min(s.H, Math.ceil((bandB - s.cr.top) * s.csy));
                // Too small to judge. The snapshot is capped in resolution
                // (csx here is often well under 1), so a rect only a few
                // CANVAS pixels wide holds one antialiased glyph stem and no
                // sampling of it distinguishes "blank" from "an italic i".
                // Answering "no ink" there costs the span its obstacle rect,
                // and the neighbouring line's mask padding then whites out
                // part of a glyph that exists ONLY on the canvas (the dot of
                // the i in "ith", ProVerif manual p19). The veto this gate
                // feeds — hidden OCR/invisible text layers — is a line-wide
                // phenomenon, so declining to judge one glyph gives nothing up.
                if (y1 - y0 < 1) return !exact;
                if (x1 - x0 < 10 && !exact) return true;
                if (x1 - x0 < 1) return false;
                let hits = 0;
                let n = 0;
                // Every other pixel is plenty on a line of text; on a SINGLE
                // GLYPH it is not — an italic "i" is a stem one or two pixels
                // wide, and stepping past it reads as blank canvas.
                const step = x1 - x0 < 12 || y1 - y0 < 12 ? 1 : 2;
                for (let y = y0; y < y1; y += step) {
                  for (let x = x0; x < x1; x += step) {
                    n++;
                    if (inkedIn(s, (y * s.W + x) * 4)) hits++;
                  }
                }
                // The 6-hit floor guards a LARGE rect against a few stray
                // pixels reading as a line; on a rect with barely more than
                // six samples it is unreachable, so a one-glyph math span
                // ("i", "n", ".", ":") was judged INK-FREE. It then got no
                // obstacle rect, and the neighbouring line's mask padding
                // whited out part of it — the dot of the italic i in "ith"
                // (ProVerif manual p19). Below ~40 samples the floor scales
                // with the sample count instead; above it, nothing changes.
                const hasInk = n > 0 && hits >= Math.max(Math.min(6, Math.ceil(n * 0.15)), n * 0.02);
                // A no-ink VETO from a capped-resolution read may be dropping
                // a real line — redo the page once sharp pixels arrive.
                if (!exact && (s !== base || !hasInk)) noteRetry(rect, s, "ink", hasInk);
                return hasInk;
              };
              // Ink-fit score for the overlap resolver below: how well the
              // ink under a rect matches a text line PAINTED IN THAT RECT —
              // a solid x-height core with quiet extreme edges, spanning the
              // rect's full width. A printed line scores near 1. A hidden
              // straddler (hollow core, the neighbours' ink at its edges), a
              // hidden span lying on larger print (ink bleeding through both
              // edges), or a full-width hidden line whose only ink is a SHORT
              // printed neighbour (ink extent ≪ rect extent) scores ≤0.
              const fitIn = (s, rect) => {
                const x0 = Math.max(0, Math.floor((rect.left - s.cr.left) * s.csx));
                const x1 = Math.min(s.W, Math.ceil((rect.right - s.cr.left) * s.csx));
                const y0 = Math.max(0, Math.floor((rect.top - s.cr.top) * s.csy));
                const y1 = Math.min(s.H, Math.ceil((rect.bottom - s.cr.top) * s.csy));
                if (x1 - x0 < 6 || y1 - y0 < 6) return null;
                const rows = [];
                const nCols = Math.ceil((x1 - x0) / 2);
                const colHits = new Array(nCols).fill(0);
                for (let y = y0; y < y1; y++) {
                  let hits = 0;
                  let n = 0;
                  for (let x = x0; x < x1; x += 2) {
                    n++;
                    if (inkedIn(s, (y * s.W + x) * 4)) {
                      hits++;
                      colHits[(x - x0) >> 1]++;
                    }
                  }
                  // Rule-like rows (underlines, box edges: near-solid dark
                  // runs) are line ART, not glyph ink — an underlined kept
                  // span must not read as "ink through the bottom edge".
                  rows.push(hits >= Math.max(2, n * 0.04) && hits < n * 0.6 ? 1 : 0);
                }
                const band = (f0, f1) => {
                  const a = Math.floor(rows.length * f0);
                  const b = Math.max(a + 1, Math.ceil(rows.length * f1));
                  let s = 0;
                  for (let k = a; k < b; k++) s += rows[k];
                  return s / (b - a);
                };
                const core = band(0.35, 0.65);
                const edgeTop = band(0, 0.1);
                const edgeBot = band(0.9, 1);
                const edges = Math.max(edgeTop, edgeBot);
                let firstCol = -1;
                let lastCol = -1;
                for (let c = 0; c < nCols; c++) {
                  if (colHits[c] >= 2) {
                    if (firstCol < 0) firstCol = c;
                    lastCol = c;
                  }
                }
                const lr = lowResSrc(s);
                if (firstCol < 0) return { score: -1, lr, core, edges, edgeMin: 1, pen: 1, n: nCols };
                const extentPen = (firstCol + (nCols - 1 - lastCol)) / nCols;
                return {
                  score: core - edges - extentPen,
                  // Obstacle gating uses the LESSER edge: an underline inks
                  // only the bottom band, a straddler/duplicate inks both.
                  edgeMin: Math.min(edgeTop, edgeBot),
                  lr,
                  core,
                  edges,
                  pen: extentPen,
                  fc: firstCol,
                  lc: lastCol,
                  n: nCols,
                };
              };
              // `retry`: the overlap resolver's verdicts may queue the page,
              // judged or, from coarse pixels, too small to judge.
              inkFit = (rect, retry = false) => {
                const s = srcFor(rect);
                const earlier = retry ? sharpVerdict(rect, s, "fit") : undefined;
                if (earlier !== undefined) return earlier;
                const fit = fitIn(s, rect);
                if (retry) noteRetry(rect, s, "fit", fit);
                return fit;
              };
            }
          }
        } catch {
          /* canvas unreadable — no hidden-text veto */
        }
        // Mutual-overlap resolution: two CANDIDATES covering the same pixels
        // (a hidden layer printed ON TOP of or STRADDLING the visible lines,
        // or duplicate text runs). The core-band ink check can't tell them
        // apart — there IS ink there — but the ink-fit score can: the ink
        // belongs to the PRINTED span, so the span the ink fits decisively
        // stays processed under the normal rules and only the other one is
        // judged hidden (left pristine — and NOT an obstacle, because the
        // pixels under it are the winner's, which the winner's mask must
        // still cover). Unresolvable pairs — exact duplicates, unreadable
        // canvas — keep the conservative both-stay-on-canvas veto.
        overlapVeto = new Set();
        hiddenDrops = new Set();
        obstacleSuppress = new Set();
        try {
          const boxes = [];
          for (const p of pairs) {
            const r = p.div.getBoundingClientRect();
            if (r.width > 1 && r.height > 1) boxes.push({ div: p.div, r, cand: true });
          }
          // Kept (non-candidate) spans join the resolution too: a hidden
          // layer's math/heading lines land in the KEEP set via the
          // candidate filters, and their invisible obstacle rects would
          // silently shadow the real lines they overlap out of processing.
          for (const d of obstacleDivs) {
            if (!d.isConnected) continue;
            const r = d.getBoundingClientRect();
            if (r.width > 1 && r.height > 1) boxes.push({ div: d, r, cand: false });
          }
          boxes.sort((a, b) => a.r.top - b.r.top);
          const fits = new Map();
          const fitOf = (b) => {
            if (!inkFit) return null;
            if (!fits.has(b.div)) fits.set(b.div, inkFit(b.r, true));
            return fits.get(b.div);
          };
          for (let bi2 = 0; bi2 < boxes.length; bi2++) {
            const A = boxes[bi2];
            for (let bj = bi2 + 1; bj < boxes.length; bj++) {
              const B = boxes[bj];
              if (B.r.top > A.r.bottom) break; // sorted by top
              if (!A.cand && !B.cand) continue; // two kept spans — nothing to decide
              const w = Math.min(A.r.right, B.r.right) - Math.max(A.r.left, B.r.left);
              const h = Math.min(A.r.bottom, B.r.bottom) - Math.max(A.r.top, B.r.top);
              if (w <= 0 || h <= 0) continue;
              // END-TO-END neighbours are not duplicates (R48). A composed
              // accent carried at the end of one span over the next span's
              // first letter ("raison d'ˆ" + "etre"), or a word set tight
              // against a math bracket ("〉" + "to"), overlaps its neighbour
              // by a glyph — ~30% of the narrower box — and sat right on the
              // 0.3 area test below: at 180% "raison d'ê" measured 0.303 and
              // was judged, at 100% it fell just under and was not. Once
              // judged, two printed spans tie and BOTH are vetoed, and a
              // two-letter span's ink fit swings with canvas resolution (0.87
              // at page-fit, 0.67 at 100%, 0.08 on the capped 180% canvas),
              // so the verdict moved with the zoom. What this resolver is for
              // — duplicates, containment, hidden layers straddling a line —
              // shares all or nearly all of the narrower box's width, so half
              // of it separates the two cases with room on both sides.
              if (w < Math.min(A.r.width, B.r.width) * 0.5) continue;
              // 0.3: a hidden line STRADDLING two printed lines overlaps each
              // by ~35-45% of itself; genuinely adjacent lines' boxes overlap
              // ≤~15% even at tight leading.
              if (w * h <= Math.min(A.r.width * A.r.height, B.r.width * B.r.height) * 0.3) continue;
              const mixed = A.cand !== B.cand;
              if (mixed) {
                // Candidate vs kept span: a tiny kept fragment (inline math,
                // sub/superscripts) legitimately overlaps its host line — only
                // judge pairs where the overlap covers a real share of the
                // CANDIDATE too, and only act on decisive outcomes (ties fall
                // through to the plain obstacle-overlap rule).
                const candBox = A.cand ? A : B;
                if (w * h < candBox.r.width * candBox.r.height * 0.25) continue;
              }
              const fa = fitOf(A);
              const fb = fitOf(B);
              if (globalThis.__fxDebug) {
                const rr = (r) => [r.left, r.top, r.width, r.height].map((v) => Math.round(v * 10) / 10);
                (globalThis.__fxOverlap ||= []).push({
                  page: pageView.id,
                  a: (A.div.textContent || "").slice(0, 28) + (A.cand ? "" : " [kept]"),
                  b: (B.div.textContent || "").slice(0, 28) + (B.cand ? "" : " [kept]"),
                  fa,
                  fb,
                  ra: rr(A.r),
                  rb: rr(B.r),
                });
              }
              const aWins = fa && fb && fa.score >= 0.5 && fa.score >= fb.score + 0.35;
              const bWins = fa && fb && fb.score >= 0.5 && fb.score >= fa.score + 0.35;
              if (aWins) {
                (B.cand ? hiddenDrops : obstacleSuppress).add(B.div);
              } else if (bWins) {
                (A.cand ? hiddenDrops : obstacleSuppress).add(A.div);
              } else if (!mixed) {
                overlapVeto.add(A.div);
                overlapVeto.add(B.div);
              }
            }
          }
          // A span that decisively LOST any pair is hidden, even if another
          // pairing ended in a tie — hidden wins so it never becomes an
          // obstacle that would clamp the printed winner's mask.
          for (const d of hiddenDrops) overlapVeto.delete(d);
        } catch {
          overlapVeto = null;
          hiddenDrops = null;
          obstacleSuppress = null;
        }
        // Rule-bounded table zones (canvas is readable HERE, unlike at
        // classification time): a ruled table's columns need no whitespace
        // gaps and its cells can be wordy, so text heuristics keep missing
        // row shapes — but every such table brackets its rows between ≥3
        // stacked, x-overlapping horizontal rules. Any remaining candidate
        // centered between two chained rules is table interior: leave it
        // pristine on the canvas (mask-clamped like other kept content).
        // Running prose CAN sit between two chains' rules (a paragraph
        // between two framed listings) — a full-width line with ≥4 lowercase
        // words stays processed.
        zoneDrops = new Set();
        try {
          const pageBox = pageView.div.getBoundingClientRect();
          const pageHcss = pageBox.height || 0;
          // Page units (R47): the constants are CSS px at 100%, and lines are
          // bucketed from the PAGE top — bucketing viewport y also moved the
          // bucket edges with the scroll position.
          const zoom = pageView.scale > 0 ? pageView.scale : 1;
          const lineOf = (r) => Math.round((r.top - pageBox.top) / zoom / ZONE_LINE_Q);
          const hRules = canvasRules
            .filter((r) => r.right - r.left >= (r.bottom - r.top) * 4 && r.right - r.left > RULE_MIN_WIDTH * zoom)
            .sort((a, b) => a.top - b.top);
          const vRules = canvasRules.filter((r) => r.bottom - r.top >= (r.right - r.left) * 4);
          // An UNDERLINE is no table rule. It runs through the foot of the
          // text it underlines — between the baseline and the descenders'
          // depth of a span's box — and that text covers it end to end; a
          // table's rule stands clear of the row above it and runs past its
          // cells. Three underlined terms on neighbouring lines of one
          // paragraph chained into a "table", and the words between them
          // were kept (a private paper).
          let textRects = null;
          const underlineMemo = new Map();
          const isUnderline = (R) => {
            if (underlineMemo.has(R)) return underlineMemo.get(R);
            textRects ??= allPairs.filter((q) => /\S/.test(q.div.textContent)).map((q) => q.div.getBoundingClientRect()).filter((r) => r.width > 0 && r.height > 0);
            const ry = (R.top + R.bottom) / 2;
            const segs = [];
            for (const r of textRects) {
              if (!(ry > r.bottom - r.height * 0.4 && ry < r.bottom + r.height * 0.1)) continue;
              const l = Math.max(r.left, R.left), rt = Math.min(r.right, R.right);
              if (rt > l) segs.push([l, rt]);
            }
            segs.sort((m, n) => m[0] - n[0]);
            let cover = 0, at = R.left;
            for (const [l, rt] of segs) { if (rt > at) { cover += rt - Math.max(l, at); at = rt; } }
            const yes = cover >= (R.right - R.left) * 0.85;
            underlineMemo.set(R, yes);
            return yes;
          };
          const rulePairs = [];
          for (let a = 0; a < hRules.length; a++) {
            if (isUnderline(hRules[a])) continue;
            for (let b = a + 1; b < hRules.length; b++) {
              const A = hRules[a];
              const B = hRules[b];
              if (isUnderline(B)) continue;
              if (B.top - A.bottom <= RULE_SAME_GAP * zoom) continue; // same visual rule
              if (B.top - A.bottom > pageHcss * 0.15) break;
              const lo = Math.max(A.left, B.left);
              const hi = Math.min(A.right, B.right);
              if (hi - lo < Math.max(A.right - A.left, B.right - B.left) * 0.7) continue;
              rulePairs.push({ a, b, x0: lo, x1: hi, yTop: A.bottom, yBot: B.top });
              break; // nearest qualifying rule below only
            }
          }
          // ≥3 rules must chain — an isolated PAIR is usually two underlined
          // run-in leads with a paragraph between.
          const chainOf = new Map();
          let cid = 0;
          for (const p of rulePairs) {
            const c = chainOf.get(p.a) ?? ++cid;
            chainOf.set(p.a, c);
            chainOf.set(p.b, c);
          }
          const csize = new Map();
          for (const c of chainOf.values()) csize.set(c, (csize.get(c) || 0) + 1);
          // ...or one of the two is a DOUBLE rule: two hairlines a couple of
          // px apart, each a rule rect of its own, across the same extent. A
          // journal's table opens and closes on one (\hline\hline) and has no
          // third rule inside, so its rows sat between an "isolated pair" and
          // the cells the text rules missed were emphasized (a public paper,
          // Physical Review layout). No underline or frame edge is doubled.
          const doubled = new Set();
          for (let a = 0; a + 1 < hRules.length; a++) {
            const A = hRules[a], B = hRules[a + 1];
            const gap = B.top - A.bottom; // between PADDED rects: one page px each side
            if (gap > RULE_SAME_GAP * zoom || gap <= -1.5 * zoom) continue; // apart, or one thick rule
            if (Math.abs(A.left - B.left) > 2 * zoom || Math.abs(A.right - B.right) > 2 * zoom) continue;
            doubled.add(a);
            doubled.add(a + 1);
          }
          const zones = rulePairs.filter((p) => (csize.get(chainOf.get(p.a)) || 0) >= 3 || doubled.has(p.a) || doubled.has(p.b));
          // An ALGORITHM's ruled float — rule, "Algorithm N: title", rule, the
          // steps, rule — is a listing from the rule under its title to the
          // next rule of the same extent, however tall (a zone pairs rules a
          // sixth of the page apart at most). Its steps are worded like
          // sentences and were emphasised as prose, bullets and all.
          const algoTitles = allPairs
            .filter((q) => /^Algorithm\s+\d+\s*[:.]?/.test(q.div.textContent.trim()))
            .map((q) => q.div.getBoundingClientRect()).filter((r) => r.width > 0);
          for (const t of algoTitles) {
            const tcx = (t.left + t.right) / 2;
            const A = hRules.find((r) => r.top >= t.bottom - 3 * zoom && r.top - t.bottom <= t.height * 1.8 && r.left <= tcx && r.right >= tcx);
            if (!A) continue;
            const B = hRules.find((r) => r.top > A.bottom + 20 * zoom && Math.abs(r.left - A.left) <= 4 * zoom && Math.abs(r.right - A.right) <= 4 * zoom);
            if (!B || B.top - A.bottom > pageHcss * 0.8) continue;
            for (const pr of pairs) {
              const r = pr.div.getBoundingClientRect();
              if (!(r.width > 0)) continue;
              const cx = (r.left + r.right) / 2, cy = (r.top + r.bottom) / 2;
              if (cx >= A.left && cx <= A.right && cy > A.bottom && cy < B.top) zoneDrops.add(pr.div);
            }
          }
          if (zones.length) {
            const byLine = new Map();
            for (const pr of pairs) {
              const r = pr.div.getBoundingClientRect();
              if (!(r.width > 0) || !(r.height > 0)) continue;
              const cx = (r.left + r.right) / 2;
              const cy = (r.top + r.bottom) / 2;
              const zi = zones.findIndex(
                (z) => cx >= z.x0 && cx <= z.x1 && cy > z.yTop + zoom && cy < z.yBot - zoom, // one page px
              );
              if (zi < 0) continue;
              const key = zi + ":" + lineOf(r);
              let arr = byLine.get(key);
              if (!arr) byLine.set(key, (arr = []));
              arr.push({ pr, r, z: zones[zi] });
            }
            // Prose between frames stays processed — including a paragraph's
            // short LAST line ("as shown in Figure 8b."), which fails the
            // width test on its own but directly continues an exempt line.
            // Only spans that are themselves part of the prose flow stay: a
            // short label sharing the baseline with a wordy description CELL
            // ("NFRegister" centered beside a 3-line policy text) still drops.
            const entryKeys = [...byLine.keys()].sort((a, b) => {
              const [za, ka] = a.split(":").map(Number);
              const [zb, kb] = b.split(":").map(Number);
              return za - zb || ka - kb;
            });
            const lastExempt = new Map(); // zone index -> last exempt line key
            let keptByLine = null; // line key -> rects of spans the classifier kept (built on demand)
            // A zone under an "Algorithm N" title (the ruled float: rule, title,
            // rule, steps, rule) holds a listing: its steps are worded like
            // sentences ("Set … for all … (clamp labeled points)") and passed
            // as prose between two frames — one algorithm of a public paper
            // was half emphasised beside another kept whole.
            const algoZone = new Map();
            const isAlgoZone = (zi, z) => {
              if (!algoZone.has(zi)) algoZone.set(zi, algoTitles.some((r) => { const cx = (r.left + r.right) / 2; return cx >= z.x0 && cx <= z.x1 && r.top < z.yTop && z.yTop - r.bottom <= 30 * zoom; }));
              return algoZone.get(zi);
            };
            for (const key of entryKeys) {
              const group = byLine.get(key);
              const [zi, lineKey] = key.split(":").map(Number);
              const text = group.map((g) => g.pr.div.textContent).join(" ");
              const lw = proseWordCount(text);
              const gx0 = Math.min(...group.map((g) => g.r.left));
              const gx1 = Math.max(...group.map((g) => g.r.right));
              const z = group[0].z;
              // A line half as wide again as the rules it stands between is no
              // row of theirs: short rules of a figure beside a paragraph (R73,
              // a private paper).
              if (gx1 - gx0 > (z.x1 - z.x0) * 1.5 && lw >= 2) continue;
              const prev = lastExempt.get(zi);
              // A prose paragraph between two framed listings stands CLEAR of
              // the rules that bracket it (frames carry padding, and there is
              // paragraph leading besides). A table's header row hugs the rule
              // above it — and a header is wordy and full-width, so it passed
              // the prose test and its cells were emphasized on top of the
              // document's own bold ("Star|tup me|thod" in a ruled table). Both
              // ends must be clear by half a line height.
              const gy0 = Math.min(...group.map((g) => g.r.top));
              const gy1 = Math.max(...group.map((g) => g.r.bottom));
              const lineH = gy1 - gy0;
              // (A paragraph's last line may stand close over the next listing's
              // rule: the line under one already told to be prose, worded like it, R73.)
              const clearOfRules =
                gy0 - z.yTop >= lineH * 0.5 &&
                (z.yBot - gy1 >= lineH * 0.5 || (lw >= 4 && prev != null && lineKey - prev <= ZONE_CONT_LINES && z.yBot >= gy1));
              // A vertical rule through the MIDDLE of the line is a cell
              // border: a row of wordy cells spans the table like a sentence
              // ("Constraint extraction for logical | Yes, but diffi-" in a
              // fully ruled table) and passed as prose. A framed paragraph's
              // frame stands at its ends, outside the text.
              const cellBorder = vRules.some(
                (v) => v.left > gx0 + lineH && v.right < gx1 - lineH && v.top <= gy0 && v.bottom >= gy1,
              );
              // Prose between frames starts at the zone's left edge (an
              // indent or a list marker in). A wordy cell's wrapped line
              // starts a label column in: the cell's own left edge, with the
              // row's label on a baseline of its own beside it — a table with
              // no vertical rules gives no cell border to see.
              // A lead the classifier already kept (a run-in heading) is not
              // among the candidates: the line starts where IT starts when it
              // adjoins the first candidate.
              let fromLeft = gx0 - z.x0 <= (z.x1 - z.x0) * 0.12 + lineH;
              if (!fromLeft) {
                if (!keptByLine) {
                  keptByLine = new Map();
                  const cand = new Set(pairs.map((q) => q.div));
                  for (const q of allPairs) {
                    if (cand.has(q.div) || !/[A-Za-z]{2}/.test(q.div.textContent)) continue;
                    const qr = q.div.getBoundingClientRect();
                    if (!(qr.width > 0)) continue;
                    const k = lineOf(qr);
                    let arr = keptByLine.get(k);
                    if (!arr) keptByLine.set(k, (arr = []));
                    arr.push(qr);
                  }
                }
                let left = gx0;
                for (let dk = -1; dk <= 1; dk++) {
                  for (const qr of (keptByLine.get(lineKey + dk) || []).sort((m, n) => n.right - m.right)) {
                    if (qr.right <= left + lineH * 0.3 && left - qr.right <= lineH * 1.8 && qr.bottom > gy0 + lineH * 0.3 && qr.top < gy1 - lineH * 0.3) left = Math.min(left, qr.left);
                  }
                }
                fromLeft = left - z.x0 <= (z.x1 - z.x0) * 0.12 + lineH;
              }
              // ...and when the label does share the baseline, the column gap
              // between it and the cell is wider than any word space.
              const byX = group.map((g) => g.r).sort((a, b) => a.left - b.left);
              let colGap = false;
              for (let i = 1, right = byX[0].right; i < byX.length; i++) {
                if (byX[i].left - right > lineH * 1.8) colGap = true;
                right = Math.max(right, byX[i].right);
              }
              const exemptLine =
                clearOfRules && !cellBorder && fromLeft && !colGap && !isAlgoZone(zi, z) &&
                ((lw >= 4 && gx1 - gx0 >= (z.x1 - z.x0) * 0.55) ||
                  (lw >= 2 && prev != null && lineKey - prev <= ZONE_CONT_LINES));
              if (exemptLine) lastExempt.set(zi, lineKey);
              if (globalThis.__fxDebug) {
                (globalThis.__fxZoneLines ??= []).push({
                  page: pageNumber, zi, lineKey, lw, exempt: exemptLine, prev: prev ?? null,
                  w: Math.round(gx1 - gx0), zw: Math.round(z.x1 - z.x0),
                  clear: clearOfRules, cellBorder,
                  gapTop: Math.round(gy0 - z.yTop), gapBot: Math.round(z.yBot - gy1), lineH: Math.round(lineH),
                  t: text.slice(0, 40),
                }); // test introspection
              }
              for (const g of group) {
                if (exemptLine) {
                  const t = g.pr.div.textContent.trim();
                  const slw = proseWordCount(t);
                  if (slw >= 2 || (slw >= 1 && t.length >= 12) || REF_LEADER_END.test(t)) continue;
                }
                zoneDrops.add(g.pr.div);
              }
            }
          }
          // The zone's last line, when it is a sentence that runs on under the
          // zone, is that sentence's: a note below a boxed listing had its first
          // line plain and its second emphasised (R73, a public paper).
          if (zoneDrops.size) {
            const placed = pairs.map((pr) => ({ pr, r: pr.div.getBoundingClientRect() })).filter((q) => q.r.height > 0);
            for (const { pr, r } of placed) {
              if (!zoneDrops.has(pr.div)) continue;
              const t = pr.div.textContent.trim();
              if (proseWordCount(t) < 5 || /[.!?:;]$/.test(t)) continue;
              const next = placed.find((q) => q.r.top > r.top + r.height * 0.5 && q.r.top - r.top <= r.height * 1.4 &&
                Math.abs(q.r.left - r.left) <= r.height * 0.2 && Math.abs(q.r.height - r.height) <= r.height * 0.05);
              if (next && !zoneDrops.has(next.pr.div) && next.pr.item?.fontName === pr.item?.fontName &&
                  /^[a-zà-ÿ]/.test(next.pr.div.textContent.trim()) && proseWordCount(next.pr.div.textContent) >= 3) {
                for (const q of placed) if (Math.abs(q.r.top - r.top) <= r.height * 0.3 && q.r.left >= r.left - 1 && q.r.right <= Math.max(r.right, next.r.right) + r.height) zoneDrops.delete(q.pr.div);
              }
            }
          }
          // A table's rows are cells whether or not it has the three chained
          // horizontal rules a zone needs: a table with only vertical cell
          // borders ("Threat | A short description of it …") had its
          // rows emphasized as prose. A line crossed by a vertical rule with
          // text tight against both sides of it — cell padding, within a line
          // height — is a table row. Not a frame (its edges stand at the
          // line's ends, and across the gutter the other column's text is
          // further off) nor a column separator (a long one is left out
          // here, a short one below).
          const borders = vRules.filter((v) => v.bottom - v.top < pageHcss * 0.5);
          if (borders.length) {
            const rows = new Map();
            for (const pr of pairs) {
              const r = pr.div.getBoundingClientRect();
              if (!(r.width > 0) || !(r.height > 0)) continue;
              const key = lineOf(r);
              let arr = rows.get(key);
              if (!arr) rows.set(key, (arr = []));
              arr.push({ pr, r });
            }
            const lines = [...rows.values()].map((group) => {
              const gy0 = Math.min(...group.map((g) => g.r.top));
              const gy1 = Math.max(...group.map((g) => g.r.bottom));
              return { group, gy0, gy1, lineH: gy1 - gy0 };
            });
            // The text either side of a rule on one line, when the rule
            // borders it (null otherwise).
            const sides = (v, { group, gy0, gy1, lineH }) => {
              if (!(v.top <= gy0 + lineH * 0.2 && v.bottom >= gy1 - lineH * 0.2)) return null;
              if (group.some((g) => g.r.left < v.left - 1 && g.r.right > v.right + 1)) return null;
              const left = group.filter((g) => g.r.right <= v.left + 1);
              const right = group.filter((g) => g.r.left >= v.right - 1);
              if (!left.some((g) => v.left - g.r.right <= lineH) || !right.some((g) => g.r.left - v.right <= lineH)) return null;
              return { left, right };
            };
            // A column separator (\columnseprule) is shorter than half the
            // page wherever the two-column part is — under a full-width
            // abstract or float, on a last page — and its gutter is narrower
            // than two line heights: every line of both columns read as a
            // table row. It stands in the middle of the page's text block (not
            // of the page: margins can be unequal), and the text it borders on
            // one side or the other reaches a column's width from it — over
            // all its lines, so a column of short ones (a list) beside it does
            // not count against it. A table as wide as the text with a rule
            // down its middle and wide cells reads the same and is processed,
            // as it was before vertical borders were read; its other borders
            // still mark its rows.
            const pageW = pageBox.width;
            // (Line numbers never widen it: a span without letters is no
            // candidate.)
            const blockL = Math.min(...lines.map((ln) => Math.min(...ln.group.map((g) => g.r.left))));
            const blockR = Math.max(...lines.map((ln) => Math.max(...ln.group.map((g) => g.r.right))));
            const columnRule = (v) => {
              if (Math.abs((v.left + v.right) / 2 - (blockL + blockR) / 2) > (blockR - blockL) * 0.05) return false;
              let l = Infinity, r = -Infinity;
              for (const ln of lines) {
                const s = sides(v, ln);
                if (!s) continue;
                for (const g of s.left) l = Math.min(l, g.r.left);
                for (const g of s.right) r = Math.max(r, g.r.right);
              }
              return v.left - l >= pageW * 0.3 || r - v.right >= pageW * 0.3;
            };
            const cellBorders = borders.filter((v) => !columnRule(v));
            const proven = new Set(); // borders with a row's text on both sides
            const open = [], rowsDone = [];
            let tx0 = Infinity, tx1 = -Infinity; // the rows' extent
            for (const ln of lines) {
              const { group } = ln;
              const by = cellBorders.filter((v) => sides(v, ln));
              if (!by.length) { open.push(ln); continue; }
              for (const v of by) proven.add(v);
              rowsDone.push(ln);
              for (const g of group) { tx0 = Math.min(tx0, g.r.left); tx1 = Math.max(tx1, g.r.right); }
              for (const g of group) zoneDrops.add(g.pr.div);
              if (globalThis.__fxDebug) for (const g of group) g.pr.div.dataset.fxWhy ||= "cell-border";
            }
            // A cell's WRAPPED line has candidate text on one side of the
            // border only (the next cell's second line is a version number,
            // or empty): beside a border that IS one — a row elsewhere has
            // text on both its sides — text tight against either side is a
            // cell's. The second lines of two wordy cells were emphasised
            // between their rows (a private paper).
            for (const ln of proven.size ? open : []) {
              const { group, gy0, gy1, lineH } = ln;
              // The borders standing beside this line, none of them through a span.
              const by = [...proven].filter((v) =>
                v.top <= gy0 + lineH * 0.2 && v.bottom >= gy1 - lineH * 0.2 &&
                !group.some((g) => g.r.left < v.left - 1 && g.r.right > v.right + 1));
              if (!by.length) continue;
              const bl = Math.min(...by.map((v) => v.left)), br = Math.max(...by.map((v) => v.right));
              for (const g of group) {
                if (g.r.left < tx0 - lineH || g.r.right > tx1 + lineH) continue; // the other column's line
                // ...tight against one, or between two (a cell's short last line).
                const tight = by.some((v) => (g.r.right <= v.left + 1 && v.left - g.r.right <= lineH) || (g.r.left >= v.right - 1 && g.r.left - v.right <= lineH));
                // ...or starting where a cell of the row right above or below starts.
                const wraps = !tight && rowsDone.some((P) => Math.abs(P.gy0 - gy0) <= lineH * 1.7 && P.group.some((q) => Math.abs(q.r.left - g.r.left) <= 1.5 * zoom));
                if (!tight && !wraps && !(by.length >= 2 && g.r.left >= bl && g.r.right <= br)) continue;
                zoneDrops.add(g.pr.div);
                if (globalThis.__fxDebug) g.pr.div.dataset.fxWhy ||= "cell-border";
              }
            }
          }
        } catch {
          /* canvas zone guard unavailable — classification skips still apply */
        }
        const itemOf = new Map(allPairs.map((p) => [p.div, p.item]));
        // Candidates that stay on the canvas after all are obstacles like the rest,
        // and known before the first mask is laid. Found out in their own batch
        // they came too late for a word of the batch before: its cover took the
        // comma of ", 2012; Le" on a page here and there, whenever a slow machine
        // ended a batch between the two (R73).
        wholeKept = new Set();
        for (const p of pairs) {
          if (hiddenDrops.has(p.div)) continue;
          if (zoneDrops?.has(p.div) || overlapVeto.has(p.div)) {
            const q = p.div.getBoundingClientRect();
            if (q.width > 0 && q.height > 0 && (overlapVeto.has(p.div) || !inkCheck || !(q.width > 1 && q.height > 1) || inkCheck(q))) obstacleRects.push(q);
          } else if (leftWhole(p.div.textContent) && !p.refNumber && !(p.citesOnly && /\[/.test(p.div.textContent))) wholeKept.add(p.div);
        }
        const candRects = pairs.map((p) => (wholeKept.has(p.div) ? new DOMRect(0, 0, 0, 0) : p.div.getBoundingClientRect())); // the processed spans' boxes, for the symbol probe below
        let allRects = null; // every span's box, when first asked for
        // The same box from the first letter to the last: the space a word ends on can
        // lie under the letter after it (R73).
        const letterRects = new Map();
        const lettersOf = (i) => {
          let q = letterRects.get(i);
          if (q) return q;
          q = candRects[i];
          const n = pairs[i].div.firstChild, t = n?.nodeType === 3 && n === pairs[i].div.lastChild ? n.data : "";
          if (q.width > 0 && t.trim() && t !== t.trim()) {
            const range = document.createRange();
            range.setStart(n, t.length - t.trimStart().length);
            range.setEnd(n, t.trimEnd().length);
            q = range.getBoundingClientRect();
          }
          letterRects.set(i, q);
          return q;
        };
        for (const d of [...obstacleDivs, ...wholeKept]) {
          if (!d.isConnected) continue;
          // Lost the ink-fit resolution against a real overlapping span:
          // this kept span is a hidden copy — its pixels are the winner's.
          if (obstacleSuppress?.has(d)) continue;
          let r = d.getBoundingClientRect();
          if (!(r.width > 0) || !(r.height > 0)) continue;
          // A symbol set tight against prose: the text-layer box is the
          // substitute face's, wider than the room the page gives the glyph, and
          // reached into the next word — whose first letter, spared with the
          // symbol, showed its canvas copy beside the redrawn one (R73). The
          // symbol ends where that word begins. On the same line only: a wave
          // glyph under a word stands in a lower box, and keeps all of it.
          // (A math letter whose code lost its high part reads as a Hangul
          // syllable, U+D400 up, and is measured as wide as one.)
          // (So is a formula's letter, and a bracket under a letter's code; a CJK
          // bracket for an angle one is three times as wide as the PDF says.)
          const lone = (d.textContent || "").trim(), loneItem = itemOf.get(d);
          if (/^(?:[^\p{L}\p{N}\s_.,;]|[\uD400-\uD7A3])$/u.test(lone) ||
            (/^\p{L}$/u.test(lone) && !!loneItem && (isMath({ item: loneItem }) || (!!bodyFont && loneItem.fontName !== bodyFont)))) {
            const least = Math.min(r.width * 0.5, loneItem?.width > 0 && vpScale ? loneItem.width * vpScale * 0.9 : Infinity);
            let left = r.left, right = r.right;
            for (let i = 0; i < candRects.length; i++) {
              let q = candRects[i];
              if (Math.abs(q.top - r.top) > r.height * 0.2 || Math.abs(q.bottom - r.bottom) > r.height * 0.2 || q.right <= left || q.left >= right) continue;
              q = lettersOf(i);
              if (q.left > r.left + least && q.left < right && q.right > r.right) right = q.left;
              if (q.right < r.right - least && q.right > left && q.left < r.left) left = q.right;
            }
            if (right - left >= least && (right < r.right || left > r.left)) r = new DOMRect(left, r.top, right - left, r.height);
          }
          // A skipped span whose rect's ink is NOT its own glyphs is hidden
          // text (an invisible layer's math/heading lines land here via the
          // candidate filters, never reaching the overlap resolver): either
          // no ink at all, or only STRADDLED neighbours' ink — hollow-ish
          // core, ink through both extreme edge bands, or ink extent far
          // short of the rect. There is nothing of its own on the canvas to
          // protect, and an invisible obstacle silently shadows the REAL
          // lines it overlaps out of processing. Judged with the LESSER edge
          // band so a legitimate kept span's underline (bottom edge only)
          // never disqualifies it. Line-sized spans only: a script fragment
          // or marker legitimately FILLS its tiny rect edge-to-edge, and
          // losing its obstacle lets the neighbours' masks white it out —
          // small spans get just the plain no-ink gate.
          // Kept for the vector art on them: the ink under them is real by
          // construction, and art round the glyphs (a circle through the line's
          // edge bands) reads to the fit below as a hidden copy's straddled ink —
          // dropped as an obstacle, the neighbours' masks cut the circles and the
          // line's descenders.
          // The fit judges WORDS: a hidden copy is a line of text. A run of
          // glyphs with no letter or digit in it — ulem's wavy underline is a
          // row of wave glyphs, set in a box that reaches up into the line it
          // underlines — inks its box's edge with that line, read as a hidden
          // copy, and the words' masks erased the wave. It takes the plain
          // ink check instead.
          const wordy = /[\p{L}\p{N}]/u.test(d.textContent || "");
          const low = /^[_,.]+$/.test((d.textContent || "").trim());
          // A tall bracket hangs from its baseline: its box, set by the ascent of
          // the substitute face, stands over its ink or clear above it — read as
          // blank, it was no obstacle at all, and the mask of the line below cut
          // its foot to slivers (R73). Followed down, row by row, to the first
          // row with no ink; a line set against it without one leaves nothing to
          // tell the two apart, and it is left as it was.
          //
          // Its own face says where the ink is. The box is not used at all then:
          // cut out of the masks, it bared the middle of the line ABOVE, whose
          // words showed their canvas copy beside the redrawn one — under a
          // root, a sum, a tall bracket (R73).
          const sign = (d.textContent || "").trim();
          const signItem = itemOf.get(d);
          let hangs = !low && /^\S{1,2}$/u.test(sign) ? this.#hangingInk(signItem?.fontName, sign) : null;
          // A sign with no character of its own (a bare control code: the
          // extension face came without a Unicode map) cannot be measured. The
          // page's ink says it: unbroken from the baseline to well under where
          // any letter's tail ends, down to a clear row (R73, a public paper).
          // So does a sum, a root or an integral under a code its own face does not
          // answer to: its box, a line's height above its ink, was cut out of the
          // line above, whose words showed their canvas copy (R73, public papers).
          // An upright sign has ink over its baseline and little below: not this.
          // (...or under a letter's code, "P" for the sum: the face, asked for that
          // letter, answers with another's, of another width than the PDF gives.)
          // (...or a bracket several lines tall, built of pieces under the codes of
          // ordinary ones and as wide: those end a quarter em under the baseline.)
          const piece = /^[()[\]{}|]$/.test(sign) && !!bodyFont && signItem?.fontName !== bodyFont && isMath({ item: signItem }) && !isItalic({ item: signItem });
          const reach = piece ? 9 : 3.2;
          if (!hangs && inkCheck && signItem?.height > 0 && (piece ? true : /^[!-~]$/.test(sign) ? this.#foreignGlyph(signItem, sign) : /^[\x00-\x1f\u220f-\u2211\u221a-\u221c\u222b-\u2233\u22c0-\u22c3\u2a00-\u2a06]{1,2}$/.test(sign))) {
            const em = r.height, base = r.top + this.#ascentRatio(d.style.fontFamily) * em;
            // (Two signs in one item too, a bracket inside a parenthesis.)
            // (By thirds of its width: one thin stroke is all a sum has halfway down.)
            // (A brace's piece draws its stem right of the box an ordinary one has.)
            const third = (piece ? Math.max(r.width, em * 0.9) : r.width) / 3;
            const row = (y) => [0, 1, 2].some((k) => inkCheck({ left: r.left + k * third, right: r.left + (k + 1) * third, top: y - 0.75, bottom: y + 1.75, width: third, height: 2.5 }, true));
            let y = base + em * 0.15;
            while (y < base + em * reach && row(y)) y += 1;
            if (y > base + em * 0.75 && y < base + em * reach) hangs = { up: 0.05, down: (y - base) / em, width: piece ? Math.max(0.9, signItem.width / signItem.height) : signItem.width / signItem.height };
          }
          if (hangs && signItem.height > 0) {
            const em = r.height, own = (signItem.width / signItem.height) * em;
            const base = r.top + this.#ascentRatio(d.style.fontFamily) * em;
            const right = r.left + Math.max(r.width, own);
            const top = base - hangs.up * em - 1;
            let foot = base + hangs.down * em + 1;
            // One code can stand for several sizes of the sign in the face: of
            // another width, the size measured is not the size printed. Follow
            // the ink down from the baseline then, no further than that size.
            // (Every size of a TeX root is one em wide: always, for a root. The
            // largest was measured for one a line shorter, R73.)
            if ((sign === "√" || Math.abs(hangs.width * em - own) > em * 0.03) && inkCheck) {
              const w = right - r.left;
              const row = (y) => inkCheck({ left: r.left, right, top: y - 0.75, bottom: y + 1.75, width: w, height: 2.5 }, true);
              let y = base + em * 0.5;
              while (y < foot && row(y)) y += 1;
              foot = Math.max(y, base + em * 0.6);
            }
            descenderZones.push({ left: r.left - 1, right: right + 1, top, bottom: foot, own: { left: r.left, right } });
            obstacleRects.push({ left: r.left, right, top, bottom: foot, width: right - r.left, height: foot - top, art: { top }, cut: true });
            continue;
          }
          if (inkCheck && !wordy && !low && /^\S{1,2}$/u.test((d.textContent || "").trim())) {
            const wide = Math.max(r.width, r.height * 0.62);
            const row = (y) => inkCheck({ left: r.left, right: r.left + wide, top: y - 0.75, bottom: y + 1.75, width: wide, height: 2.5 }, true);
            const end = r.bottom + r.height * 2.8;
            let y = r.bottom;
            while (y < end && row(y)) y += 1;
            if (y > r.bottom + r.height * 0.4 && y < end) descenderZones.push({ left: r.left - 1, right: r.left + wide + 1, top: r.bottom - r.height * 0.3, bottom: y, own: { left: r.left, right: r.left + wide } });
          }
          if (artKept.has(d)) {
            /* always an obstacle */
          } else if (inkFit && wordy && r.width > 40 && r.height > 8) {
            const f = inkFit(r);
            // (Only where another line's box does reach into this one: with none
            // near, the ink is its own. A run-in heading's last word, a frame's
            // edge over it and the next line's stems under it, was no obstacle,
            // and the cover of that line took the tail of its g, R73.)
            const straddled = () => (allRects ??= allPairs.map((p) => p.div.getBoundingClientRect())).some((q) =>
              Math.abs(q.top - r.top) + Math.abs(q.bottom - r.bottom) + Math.abs(q.left - r.left) > 0.5 && q.width > 0 &&
              Math.min(q.right, r.right) - Math.max(q.left, r.left) > 2 && Math.min(q.bottom, r.bottom) - Math.max(q.top, r.top) > r.height * 0.2);
            if (f && f.core - f.edgeMin - f.pen < 0.4 && straddled()) continue;
          } else if (inkCheck && r.width > 1 && r.height > 1) {
            // An underscore, comma or period inks at the FOOT of its text-layer
            // box or below it, by the ascent PDF.js gave the box — never in the
            // middle, where the plain check looks: an identifier lost its
            // underscores to the neighbours' masks. Look under the box for
            // those, and in its foot: a comma whose box holds it whole read as
            // blank once it was ten canvas pixels wide, and the italic word
            // before it took its tail, so it read as a period (R73).
            // (inkCheck samples the middle of the box it is given: centre it on
            // the band just under the box.)
            const probe = low ? { left: r.left, right: r.right, top: r.bottom - r.height * 0.2, bottom: r.bottom + r.height * 0.35, width: r.width, height: r.height * 0.55 } : r;
            // Other glyph art (wave glyphs) inks anywhere in the part of its box
            // cut out of the masks below — a short run's glyphs sit lower than
            // the core band the plain check reads: look at all of that part.
            // (inkCheck reads the middle 40% of what it is given, so it is
            // handed the box whose middle 40% that part is.)
            const reads = (t, b) => ({ left: r.left, right: r.right, width: r.width, top: t - (b - t) * 0.75, bottom: b + (b - t) * 0.75, height: (b - t) * 2.5 });
            const artInk = () => !wordy && inkCheck(reads(r.top + r.height * (low ? 0.6 : 0.3), r.bottom));
            // ...and between the two: over a face with a high ascent the foot of the
            // box is where the line's baseline is, a period is a few pixels in it,
            // and neither look found them — the italic word before it took half the
            // period (R73, a public paper). A band on the baseline alone.
            const footInk = () => {
              if (!low) return false;
              const base = r.top + this.#ascentRatio(d.style.fontFamily) * r.height;
              return inkCheck(reads(base - r.height * 0.13, base + r.height * 0.03));
            };
            // ...and one or two glyphs ink where they please: a closing quote at the
            // top of its box, a subscript's thin "f" beside the middle. Taken for
            // blank they were no obstacle, and the next word's cover took their
            // edge (R73, public papers). The whole box, for those.
            const shortInk = () => !low && /^\S{1,2}$/u.test((d.textContent || "").trim()) && inkCheck(reads(r.top + r.height * 0.08, r.bottom));
            if (!inkCheck(probe) && !artInk() && !footInk() && !shortInk()) continue;
          }
          // A kept glyph run's descenders leave its text-layer box: below
          // it (the box comes from the substitute face's ascent), and to
          // the LEFT, where an italic tail sweeps back. Masks clamped to
          // the box covered them — a kept subscript "g" lost its tail and
          // read "a" ("K⁺gNB" as "K⁺aNB"). Masks are cut around this band —
          // not into the letters of a processed word beside it (see `own`):
          // a superscript's band is the middle of that word's line. Below
          // that word's baseline the tail is cut in full (`tail`).
          const dh = r.height;
          // An underscore, comma or period is protected where its ink is, the
          // foot of the box, and no higher: over it stands the top of an italic
          // word leaning out of its own box, and spared whole, the
          // box showed that word's canvas copy beside the redrawn one (R73).
          if (low) {
            const top = r.top + dh * 0.6;
            descenderZones.push({ left: r.left - 0.5, right: r.right, top, bottom: r.bottom + dh * 0.25, own: { left: r.left, right: r.right } });
            obstacleRects.push({ left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, art: { top } });
            continue;
          }
          descenderZones.push({ left: r.left - dh * 0.2, right: r.right, top: r.bottom - dh * 0.3, bottom: r.bottom + dh * 0.25, own: { left: r.left, right: r.right, tail: true } });
          // A wordless run is glyph art — ulem's wavy underline is a row of
          // wave glyphs, under the word, in a box whose top reaches up into
          // that word's own glyphs. As an obstacle its box was clamped like
          // text, down to the word's descender band, which is where the wave
          // runs. Cut out of every mask instead: the box below its top 30%,
          // which the line it underlines does not reach. In box fractions, so
          // the same at every zoom.
          if (!wordy) descenderZones.push({ left: r.left, right: r.right, top: r.top + dh * 0.3, bottom: r.bottom, art: true });
          // A lone slanted glyph ("/", "|", "\") overhangs its box sideways the
          // whole height: the next word's mask took the top of the "/" in
          // "conditions/actions", which then read as a comma. So does an inline
          // math letter or symbol kept on the canvas: the italic serifs of a
          // math "I" reach past its narrow box on both sides, and the masks of
          // "to" and ". For" either side took them — the "I" read "l". Any kept
          // run of one or two glyphs is cut out of the masks the same way.
          const kept = (d.textContent || "").trim();
          const kItem = itemOf.get(d);
          // ...an ASCII letter too, when its face slants: the italic J of a
          // math "J-regular" overhangs its box to the right by a tenth of its
          // height, and the next word's mask — padded 2 px at 100% zoom, more
          // than the box's own slack — took its top bar and upper stem (R55, a
          // mathematics paper; the same j on an optimisation paper).
          const slanted = !!kItem && (isItalic({ item: kItem }) || isMath({ item: kItem }) || (!!bodyFont && !!kItem.fontName && kItem.fontName !== bodyFont));
          const symbol = kept && [...kept].length <= 2 && (!wordy || /[^\x00-\x7f]/.test(kept) || slanted);
          // ...and so does a sub- or superscript run kept with its formula: set
          // small and high, the n of an exponent "2^{n_k}" reaches down into
          // the line above's mask padding, which took its lower half — the n
          // read as an apostrophe.
          const script = kept && [...kept].length <= 8 && dominant && kItem?.height > 0 && kItem.height < dominant * 0.85;
          // A symbol's canvas ink can run past its text-layer box: a CM "∞"
          // laid out in the fallback face is narrower than the glyph the
          // canvas drew, and the next word's mask, clamped to the box, cut
          // its right loop to "∝" (R55, an amsart paper, three times on one
          // page). Probe the canvas beside the box for the ink that
          // continues it — up to 0.4 h, and never into a processed
          // neighbour's own box, whose canvas copy the mask must cover.
          let rr = r;
          if (symbol && inkCheck) {
            const reach = Math.ceil(dh * 0.4);
            let bR = r.right + reach, bL = r.left - reach;
            for (const q of candRects) {
              if (q.bottom <= r.top || q.top >= r.bottom) continue;
              // (Or that begins INSIDE it, the box being a substitute face's: the
              // ink was followed through the word's own first letter, R73.)
              if (q.left >= r.right - 1 || (q.right > r.right && q.left > r.left + r.width * 0.3)) bR = Math.min(bR, q.left + 0.5);
              if (q.right <= r.left + 1 || (q.left < r.left && q.right < r.right - r.width * 0.3)) bL = Math.max(bL, q.right - 0.5);
            }
            let right = r.right, left = r.left;
            for (let x = r.right; x + 1 <= bR; x += 1) {
              if (!inkCheck({ left: x, right: x + 1, top: r.top, bottom: r.bottom, width: 1, height: r.height }, true)) break;
              right = x + 1;
            }
            for (let x = r.left; x - 1 >= bL; x -= 1) {
              if (!inkCheck({ left: x - 1, right: x, top: r.top, bottom: r.bottom, width: 1, height: r.height }, true)) break;
              left = x - 1;
            }
            if (right > r.right || left < r.left) rr = { left, right, top: r.top, bottom: r.bottom, width: right - left, height: r.height };
          }
          // A longer kept run ends on such a glyph too: the d of an italic "sid", the
          // script letter of "∈ U" (R73). Its last glyph leans out the same way.
          const lean = !symbol && slanted;
          // ...and into a neighbour that opens on PUNCTUATION: the hook of a kept
          // italic f leans over the bracket after it, inside that item's own box,
          // and its cover cut the end off (R73). A bracket or a comma stands off
          // its box's edge, so ink that runs on from the glyph and ends at a
          // blank column before a sixth of the height is the glyph's. Upper half
          // only, where the hook is and a comma is not.
          if (slanted && inkCheck) {
            const at = candRects.findIndex((q) => q.left - r.right >= -1.5 && q.left - r.right <= Math.max(1.5, dh * 0.12) && q.top < r.top + dh * 0.5 && q.bottom > r.top + dh * 0.5);
            if (at >= 0 && /^[^\p{L}\p{N}\s]/u.test(pairs[at].div.textContent)) {
              // (inkCheck reads the middle two fifths of the box it is given.)
              const column = (x) => [0, 1, 2, 3].some((k) => {
                const top = r.top + dh * (k * 0.125 - 0.09375), height = dh * 0.3125;
                return inkCheck({ left: x, right: x + 0.5, width: 0.5, top, bottom: top + height, height }, true);
              });
              // (A comma or a full stop has no ink up there at all: further.)
              const limit = r.right + dh * (/^[,.;:]/.test(pairs[at].div.textContent) ? 0.35 : 0.17);
              let x = r.right;
              if (column(r.right - 0.5)) while (x < limit && column(x)) x += 0.5;
              if (x > r.right && x < limit) descenderZones.push({ left: r.right - 0.5, right: x, top: r.top, bottom: r.top + dh * 0.5 });
            }
          }
          // A kept letter whose accent came at the end of the text before it
          // (EDGE_ACCENT): the accent stands over this box, no item of its own
          // says so, and the cover of the line above took its top off (R73).
          if (/^\p{L}$/u.test(kept)) {
            let before = d.previousElementSibling;
            while (before && !before.textContent.trim()) before = before.previousElementSibling;
            if (before && EDGE_ACCENT.test(before.textContent)) {
              descenderZones.push({ left: r.left, right: r.right + dh * 0.1, top: r.top - dh * 0.2, bottom: r.top + dh * 0.3 });
            }
          }
          // A kept capital can begin at the very top of its box, by the ascent of
          // the face the box was made from: the line above, set close, covered the
          // bar of a T (R73). Its own face says where its ink begins.
          if (kItem?.fontName) {
            const up = this.#inkAscent(`"${kItem.fontName}"`, kept);
            const inkTop = up === null ? r.bottom : r.top + (this.#ascentRatio(d.style.fontFamily) - up) * dh - 1;
            if (candRects.some((q) => q.top < r.top - dh * 0.5 && q.bottom + q.height * 0.28 > inkTop && q.bottom < r.top + dh * 0.4 && q.left < r.right && q.right > r.left)) {
              descenderZones.push({ left: r.left, right: r.right, top: inkTop, bottom: r.bottom, own: { left: r.left, right: r.right } });
            }
          }
          // The overhang is cut only from mask PADDING: `own` keeps the cut
          // out of an abutting processed word's glyph box ("system¹", a
          // subscript with no space before it), whose canvas copy it bared.
          if (/^[/\\|]$/.test(kept) || symbol || script) {
            descenderZones.push({ left: r.left - dh * 0.15, right: r.right + dh * 0.15, top: r.top, bottom: r.bottom, own: { left: r.left, right: r.right } });
          } else if (lean) {
            descenderZones.push({ left: r.right - 0.5, right: r.right + dh * 0.15, top: r.top + dh * 0.1, bottom: r.bottom - dh * 0.1, own: { left: r.left, right: r.right } });
          }
          if (protectSet.has(d)) {
            // A protected span (displayed formula) has structural canvas art —
            // its box frame — hugging the glyphs. Expand its obstacle rect
            // vertically so neighbouring lines' mask padding clamps a margin
            // BEFORE the frame instead of exactly at the glyphs.
            const pad = r.height * 0.35;
            obstacleRects.push({ left: r.left - 3, right: r.right + 3, top: r.top - pad, bottom: r.bottom + pad, core: r });
          } else if (!wordy) {
            // Glyph art: its ink band (cut out of the masks above) rides along,
            // for the mask clamp below.
            obstacleRects.push({ left: rr.left, right: rr.right, top: rr.top, bottom: rr.bottom, width: rr.width, height: rr.height, art: { top: rr.top + dh * 0.3 } });
          } else {
            obstacleRects.push(rr);
          }
        }
      }
      // True when a rect substantially overlaps a skipped (obstacle) span.
      // Some PDFs carry a DUPLICATE text-layer span for the same glyphs (e.g. a
      // wide caption span on top of fine-grained "Tab"/"le"/"8" spans, or
      // tagged/accessibility duplicates). When one copy is skipped and its
      // duplicate is a body candidate, processing the duplicate would mask —
      // and white out — the skipped copy in the very same pixels. We can't both
      // mask the duplicate and spare the original, so leave the duplicate on
      // the canvas too.
      const overlapsObstacle = (r) => {
        const area = (r.right - r.left) * (r.bottom - r.top);
        if (!(area > 0)) return false;
        syncObstacles();
        return overlapsBox(obsBox, obsN, r.left, r.right, r.top, r.bottom, area);
      };
      if (tObs) timing.obstacles = Math.round(performance.now() - tObs);
      // The first stage — obstacles, rules, the ink checks, the overlap
      // resolver — is one piece of work, the batches below another. A
      // callback that has spent its budget on the first hands the batches
      // to the next idle period, once: in one callback they made the long
      // task above (R55). The geometry recorded above moves with the page
      // between callbacks (the `frame` shift), so nothing here goes stale.
      if (deadline && i === 0 && !stageYielded && i < pairs.length) {
        stageYielded = true;
        if (deadline.timeRemaining() < this.#batchBudget(Math.min(CHUNK, pairs.length))) {
          requestIdleCallback(work, { timeout: 200 });
          return;
        }
      }
      while (i < pairs.length) {
        if (runsDue.length) paintRuns();
        // The batch's colours are read ahead of it, off the pristine boxes
        // the read pass below measures again (#inkMemo, keyed on the
        // pixels read, so the batch takes exactly these answers), and when
        // that was real work the batch waits for an idle period with room
        // for it. A page's first pass, and the page in view whose detail
        // canvas a reader's scroll repainted, read every span's colour —
        // 10-21 ms of the batch on the page in view — which the batch then
        // carried on top of its own work.
        // ...for the batch about to run, no further: read sixty spans ahead
        // of a batch of twenty, the reads were the long task.
        if (inkColor && inkAhead <= i) {
          const until = Math.min(i + chunkNow(), pairs.length);
          const before = inkReads;
          for (let j = Math.max(i, inkAhead); j < until; j++) {
            const div = pairs[j].div;
            if (zoneDrops?.has(div) || hiddenDrops?.has(div) || overlapVeto?.has(div)) continue;
            const r = div.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) inkColor(r, div);
          }
          inkAhead = until;
          if (inkReads > before && deadline && deadline.timeRemaining() < this.#batchBudget(until - i)) {
            requestIdleCallback(work, { timeout: 200 });
            return;
          }
        }
        const tBatch = performance.now();
        // Never past the spans whose colours were read ahead for it.
        const end = Math.min(inkColor && inkAhead > i ? inkAhead : i + chunkNow(), pairs.length);
        const batch = [];
        const mode = this.#settings.fontMode ?? "original";
        const isBundled = mode !== "original" && Boolean(FONT_STACKS[mode]);
        const faceScale = isBundled ? (FONT_SCALES[mode] ?? 1.0) : 1.0;
        // Read pass: pristine geometry.
        for (let j = i; j < end; j++) {
          const pair = pairs[j];
          const rect = pair.div.getBoundingClientRect();
          // Inside a rule-bounded table zone: table interior stays on the
          // canvas; its rect is an obstacle, so neighbours' masks clamp.
          if (zoneDrops?.has(pair.div)) {
            pair.div.dataset.fxTable = "1";
            if (globalThis.__fxDebug && !pair.div.dataset.fxWhy) pair.div.dataset.fxWhy = "table-rules";
            continue;
          }
          // Hidden text (invisible render mode / OCR overlay / hidden layer):
          // the canvas has NO ink here, so re-rendering the span would EXPOSE
          // text the document never displays. Leave it pristine — and no
          // obstacle either, there is nothing on the canvas to protect.
          if (inkCheck && rect.width > 1 && rect.height > 1 && !inkCheck(rect)) {
            if (globalThis.__fxDebug && !pair.div.dataset.fxWhy) pair.div.dataset.fxWhy = "no-ink";
            continue;
          }
          // Lost an overlap pair to the span the canvas ink actually fits:
          // this is the HIDDEN copy — leave it pristine (invisible). No
          // obstacle: the ink under it belongs to the winning span, whose
          // mask must still cover it.
          if (hiddenDrops?.has(pair.div)) {
            if (globalThis.__fxDebug && !pair.div.dataset.fxWhy) pair.div.dataset.fxWhy = "dup-hidden";
            continue;
          }
          // Two CANDIDATES sharing the same pixels where the ink fits neither
          // decisively (an exact duplicate text run): processing either
          // doubles/garbles the spot — leave both on the canvas, which
          // shows exactly what the document renders.
          if (overlapVeto?.has(pair.div)) {
            if (globalThis.__fxDebug && !pair.div.dataset.fxWhy) pair.div.dataset.fxWhy = "dup-overlap";
            continue;
          }
          // Math-heavy text or a wrapped URL/email continuation: left on the
          // canvas in its original face (its obstacle was laid above).
          if (wholeKept?.has(pair.div)) {
            if (globalThis.__fxDebug && !pair.div.dataset.fxWhy) pair.div.dataset.fxWhy = "url-or-math";
            continue;
          }
          // A candidate overlapping skipped content is a duplicate of it —
          // leave it on the canvas (no mask, no emphasis) so the skipped copy
          // survives.
          if (overlapsObstacle(rect)) {
            if (globalThis.__fxDebug && !pair.div.dataset.fxWhy) pair.div.dataset.fxWhy = "overlaps-skipped";
            continue;
          }
          // The saccade setting emphasizes every Nth word, so a span's parts
          // depend on the running word count it STARTS at — keep it, so the
          // emphasis can be re-derived later for this span alone (see
          // reapplyEmphasis, used after the find controller rewrites a div).
          const wordStart = wordIndex;
          const join = joins.get(pair.div);
          const result = emphasizeParts(pair.div.textContent, settings, wordIndex, join) ??
            // (a reference's number, an item of its own: no word in it, and it takes the reference's colour)
            (pair.refNumber || (pair.citesOnly && /\[/.test(pair.div.textContent)) ? { parts: [{ text: pair.div.textContent, bold: false }], wordIndex } : null);
          if (!result) {
            // Math-heavy text or a wrapped URL/email continuation: leave it on
            // the canvas in its original face, and add it to the obstacles so
            // neighbouring masks clamp around it instead of whiting it out.
            if (rect.width > 0 && rect.height > 0) obstacleRects.push(rect);
            if (globalThis.__fxDebug && !pair.div.dataset.fxWhy) pair.div.dataset.fxWhy = "url-or-math";
            continue;
          }
          wordIndex = result.wordIndex;
          let targetW =
            vpScale && pair.item?.width > 0
              ? pair.item.width * vpScale
              : rect.width;
          // The accent at this span's end belongs to the kept letter after it,
          // which it stands over: the item is as wide as the accent's place on
          // that letter makes it, the surplus went to the spaces, the last word
          // was pushed against the formula and the accent drawn twice (R73).
          // It stays on the canvas with its letter, and the prose ends where the
          // letter begins. (Over it, so the letter begins INSIDE this item: a
          // tilde for "about" that merely stands before a kept number is this
          // item's own, and taken for an accent it was drawn by neither layer.)
          let accent = false;
          if (EDGE_ACCENT.test(pair.div.textContent)) {
            pairAt ??= new Map(allPairs.map((p, n) => [p.div, n]));
            let n = pairAt.get(pair.div) + 1;
            while (n < allPairs.length && !allPairs[n].div?.textContent.trim()) n++;
            const next = allPairs[n]?.div;
            if (next && !next.dataset.fxDone && !pairs.some((p) => p.div === next)) {
              const nr = next.getBoundingClientRect(), end = rect.left + targetW;
              if (nr.width > 0 && nr.top < rect.bottom - rect.height * 0.4 && nr.bottom > rect.top + rect.height * 0.4 &&
                nr.left > end - rect.height && nr.left < end - rect.height * 0.15 && nr.left > rect.left) {
                accent = true;
                targetW = nr.left - rect.left;
              }
            }
          }
          // The face the span is redrawn in, its size, and where the baseline
          // belongs: read here with the geometry. Read in the content pass
          // below, after the spans before it had been rewritten, each read
          // forced a style recalculation of the dirtied text layer.
          const basePx = fontPxOf(pair.div);
          const origFamily = pair.div.style.fontFamily;
          const family = this.#fontFamilyFor(pair);
          const faceChanges = !!family && famKey(family) !== famKey(origFamily);
          // A bundled face REPLACES the document's, so the span carries that
          // one's style along, or italic emphasis flattens to roman and inline
          // bold to regular. The document's own face is already the italic or
          // the bold one: asked for in italics again, a face whose file does not
          // say it is one was slanted a second time (R73). Without either — a
          // font PDF.js registered no face for — the generic needs the style.
          const restyle = faceChanges && (isBundled || !hasOwnFace(famKey(family)));
          // ...except a roman face the PDF itself SLANTS, by a sheared text
          // matrix: no italic face says so, and an italic name came out upright
          // (R73, a public paper).
          const tm = pair.item?.transform;
          const sheared = !!tm && Math.abs(tm[1]) < 0.01 * Math.abs(tm[0]) && tm[2] / tm[3] > 0.1 && tm[2] / tm[3] < 0.5;
          const italic = (restyle && isItalic(pair)) || (faceChanges && sheared), bold = restyle && isBold(pair);
          const face = { family, px: basePx * faceScale, css: (italic ? "font-style:italic;" : "") + (bold ? "font-weight:700;" : "") };
          const stated = faceChanges ? statedBaseline(pair.item, rect, basePx, layerRect) : null;
          batch.push({ pair, parts: result.parts, rect, targetW, wordStart, join, basePx, origFamily, family, faceChanges, italic, bold, face, stated, accent });
        }
        this.#seatFaces(batch.filter((e) => e.faceChanges).map((e) => e.face));
        // Content + font pass: rewrite each span as bold-prefix + rest, swap in
        // the chosen face, and RE-SEAT THE BASELINE. PDF.js set each span's top
        // from the ascent ratio of the font it assigned; our face's ratio
        // differs, which would slide the glyphs off the canvas baseline
        // (rendering visibly higher/lower than the canvas, and leaving the mask
        // short of the canvas descenders). Shift by the difference, in `em`; a
        // zoom re-renders the layer, and the pass measures at the new size.
        // Geometry is re-measured AFTER this pass, so masks and width correction
        // track what is actually rendered at the corrected position.
        for (const entry of batch) {
          const { pair, parts, origFamily, family, faceChanges } = entry;
          const span = pair.div;
          // Before snapshotting/replacing the markup — a drag between the idle
          // chunks could have parked PDF.js's live .endOfContent in here.
          evictEndOfContent(span, textLayerDiv);
          this.#pristine.set(span, {
            html: span.innerHTML,
            scaleX: span.style.getPropertyValue("--scale-x"),
            fontFamily: span.style.fontFamily,
            fontSize: span.style.fontSize,
            fontStyle: span.style.fontStyle,
            fontWeight: span.style.fontWeight,
            wordSpacing: span.style.wordSpacing,
            marginTop: span.style.marginTop,
          });
          this.#wordStart.set(span, entry.wordStart);
          if (entry.join) this.#joinCtx.set(span, entry.join);
          // Decided from the face this span will ACTUALLY render in, which is
          // the incoming family only until the swap below replaces it.
          const frag = this.#emphasisFragment(
            parts,
            this.#spacePaintsInk(family || origFamily),
          );
          span.replaceChildren(frag);
          if (entry.accent) { this.#edgeAccent.add(span); tuckAccent(span); } else this.#edgeAccent.delete(span);
          if (family && family !== origFamily) {
            span.style.fontFamily = family;
            if (entry.italic) span.style.fontStyle = "italic";
            if (entry.bold) span.style.fontWeight = "700";
            if (faceChanges && faceScale !== 1.0 && entry.basePx > 0) {
              span.style.fontSize = `${entry.face.px.toFixed(3)}px`;
            }
          }
          const fam = family || origFamily;
          if (!faceLoaded(fam)) usedFonts.add(famKey(fam));
          if (origFamily && !faceLoaded(origFamily)) usedFonts.add(famKey(origFamily));
          // Re-seat the baseline: from where the PDF puts it, or failing that
          // where PDF.js put the box (the ascent ratio of the face it assigned),
          // to where the browser draws this face's at this size. Only where the
          // rendered face changes: with the same face PDF.js's own placement is
          // right.
          if (faceChanges) {
            const assigned = this.#ascentRatio(origFamily);
            const stated = entry.stated !== null && Math.abs(entry.stated - assigned) <= 0.15 ? entry.stated : assigned;
            const dEm = stated / faceScale - this.#baselineRatio(family, entry.face.px, entry.face.css);
            if (Math.abs(dEm) > 0.004) span.style.marginTop = `${dEm.toFixed(4)}em`;
          }
          span.dataset.fxDone = "1";
          const ink = inkColor?.(entry.rect, span);
          if (ink?.mixed) entry.mixedInk = true;
          // A coloured link's own full stop is black ("Table 4."), too little ink
          // to call the span mixed: the end of a short span is read by itself.
          else if (ink?.color && inkRuns && /[\p{L}\p{N})\]][.,;:]$/u.test(span.textContent.trim()) && span.textContent.trim().length <= 24) {
            entry.mixedInk = true;
            wholeInk.set(span, ink.color);
          } else if (ink?.color) span.style.setProperty("--fx-ink", ink.color);
        }
        // Re-measure pass: one layout flush. The post-change rect is the bolded
        // text in the new face at the corrected baseline. The computed font
        // size is taken in the SAME flush: the width pass below needs it, and
        // reading it there — after that loop has already written word-spacing
        // and --scale-x on earlier spans — forced a fresh style resolution over
        // the dirtied text layer for every processed span. Neither property it
        // writes affects font-size, and the face/weight/style changes this pass
        // reads are already applied here, so the value is the same one the
        // per-span read returned.
        for (const entry of batch) {
          entry.rect2 = entry.pair.div.getBoundingClientRect();
          entry.fontPx = parseFloat(getComputedStyle(entry.pair.div).fontSize);
        }

        // Mask pass: one white box PER RENDERED SPAN, covering its canvas
        // duplicate plus ink overshoot (italics, descenders, accents): ±28%
        // height vertical, ±max(2px, 12% height) horizontal. A mask need only
        // cover the glyphs we redraw — the gaps BETWEEN spans are inter-word
        // whitespace (no canvas ink) and need no cover. So, unlike an earlier
        // per-run bounding box that bridged those gaps, a skipped heading,
        // caption leader, or figure label sitting in a gap (even on a slightly
        // offset baseline that a bbox would have swallowed) is never whited
        // out. As a second guard, each box is clamped back from any obstacle its
        // padding would otherwise reach. The box's VERTICAL extent comes from
        // the re-measured rect (the corrected, canvas-aligned baseline) while
        // its HORIZONTAL extent comes from the pristine rect (the canvas glyph
        // width, which the width correction below restores). Every rendered span
        // sits in the text layer above the mask, so kept inline math survives.
        syncObstacles();
        syncZones();
        for (const entry of batch) {
          const { rect, rect2, targetW } = entry;
          const r2 = rect2 || rect;
          if (!(rect.width > 0) || !(r2.height > 0)) continue;
          const h = Math.max(rect.height, r2.height);
          const padY = h * 0.28;
          const padX = Math.max(2, h * 0.12);
          let L = rect.left - padX;
          let R = rect.left + (targetW || rect.width) + padX;
          let T = Math.min(rect.top, r2.top) - padY;
          let B = Math.max(rect.bottom, r2.bottom) + padY;
          // Every obstacle reaching into the padded box as it stands — the
          // edges move as each one clamps them (obstacleBoxes).
          const corners = [];
          for (let k = nextBoxInto(obsBox, obsN, 0, L, R, T, B); k < obsN; k = nextBoxInto(obsBox, obsN, k + 1, L, R, T, B)) {
            const o = obstacleRects[k];
            // A sign hanging from the line above is cut out of the mask exactly, by
            // its zone: as a neighbour it moved the mask's end past this line's own
            // first word, which showed its canvas copy under the redrawn one (R73).
            // Not one that stands beside this line's letters: it bounds the mask.
            if (o.cut && (o.bottom <= r2.top + h * 0.5 || o.top >= r2.top + h * 0.5)) continue;
            // Glyph art under this span's glyphs (a wavy underline) is cut out
            // of the mask exactly; clamped like text, its box — which reaches
            // up into the word — pulled the mask's END in, baring the canvas
            // copy of the word's last letter. Only art whose box reaches well
            // into the glyphs: a wordless run on the NEXT line (a symbol, a
            // dash) keeps the clamp that stops this mask above its top.
            if (o.art && o.art.top >= (r2.top + r2.bottom) / 2 && o.top < r2.bottom - h * 0.15) continue;
            // A protect zone whose own glyphs lie wholly on the line ABOVE or
            // BELOW: its padding reaches into this span's box, and the overlap
            // rule below then cut the mask SIDEWAYS — the canvas copy of the
            // first letters beside the redrawn ones ("ciphertext" under a kept
            // formula). Such a zone only ever bounds the mask vertically.
            if (o.core && o.core.bottom <= r2.top + 1) {
              T = Math.max(T, Math.min(o.bottom, r2.top - h * 0.05));
              continue;
            }
            if (o.core && o.core.top >= r2.bottom - 1) {
              B = Math.min(B, Math.max(o.top, r2.bottom + h * 0.15));
              continue;
            }
            // ...and one beside this span bounds it at the span's own end: the
            // margin kept round a formula took the last stem of the word before.
            const end = rect.left + (targetW || rect.width);
            if (o.core && o.core.left >= end - 1) {
              R = Math.min(R, Math.max(o.left, end));
              continue;
            }
            if (o.core && o.core.right <= rect.left + 1) {
              L = Math.max(L, Math.min(o.right, rect.left));
              continue;
            }
            const oTop = o.top + (o.slack || 0), oBottom = o.bottom - (o.slack || 0);
            // Obstacle reaches into the padding — pull the nearest padded edge
            // back to it, but never past the span's own glyph rect.
            if (o.left >= rect.right) R = Math.min(R, o.left);
            else if (o.right <= rect.left) L = Math.max(L, o.right);
            else if (o.top >= r2.bottom) B = Math.min(B, oTop);
            else if (o.bottom <= r2.top) T = Math.max(T, oBottom);
            else {
              // The obstacle overlaps the glyph rect itself (kerned or abutting
              // neighbours, slight measurement overlap — e.g. the big "C" of a
              // small-caps word next to a processed span). Pull the nearest
              // mask edge back to exclude the intersection, capped so we never
              // unmask most of our own glyphs: a small canvas peek of our own
              // duplicate beats whiting out kept text that exists ONLY on the
              // canvas.
              const cutL = o.right - L, cutR = R - o.left, cutT = o.bottom - T, cutB = B - o.top;
              const m = Math.min(cutL, cutR, cutT, cutB);
              // It stands on the line above or below, or is a rule under it, and only
              // the edge of its box is in this one's: cut out there. Pulled back from
              // it sideways, the mask bared the line's first letter (R73).
              if ((m === cutL || m === cutR) && !o.art && (o.bottom <= r2.top + h * 0.2 || o.top >= r2.bottom - h * 0.2)) {
                corners.push(o);
                continue;
              }
              // Vertical cuts are floored at the span's OWN glyph rect: a
              // protect zone (underline/frame padding) expanded into the line
              // above must not strip that line's mask off its own descenders —
              // the canvas lower halves would peek out as doubled/shifted
              // text. The protected ART itself always sits beyond the
              // expansion, so covering up to the glyph edge never touches it.
              if (m === cutL && cutL <= (R - L) * 0.4) L = o.right;
              else if (m === cutR && cutR <= (R - L) * 0.4) R = o.left;
              // Vertical cuts: a THIN obstacle is canvas line-art (a rule or
              // underline) — honor it exactly, a mask must never touch it.
              // A TALL obstacle is a protect zone or text rect whose padding
              // merely reaches into this line; floor the cut at the span's
              // own descender band (r2.bottom + 0.15h), else the canvas
              // lower halves peek out as doubled text (UC-Scheme P2/P3).
              else if (m === cutT && cutT <= (B - T) * 0.45) {
                T = o.bottom - o.top <= 5 ? oBottom : Math.min(o.bottom, Math.max(T, r2.top - h * 0.05));
              } else if (m === cutB && cutB <= (B - T) * 0.45) {
                B = o.bottom - o.top <= 5 ? oTop : Math.max(o.top, Math.min(B, r2.bottom + h * 0.15));
              }
            }
          }
          if (R - L <= 0 || B - T <= 0) continue;
          // The innermost coloured fill under the span (shadeRects): its mask
          // takes that colour where it lies on the fill, and stays paper white
          // where its padding reaches past the fill's edge.
          const scx = (rect.left + rect.right) / 2, scy = (r2.top + r2.bottom) / 2;
          const shade = shadeRects.length ? shadeRects.find((s) => scx >= s.left && scx <= s.right && scy >= s.top && scy <= s.bottom) : null;
          const box = (l, t, r, b, color = null) => {
            if (r - l <= 0 || b - t <= 0) return;
            const m = document.createElement("div");
            m.style.left = `${l - layerRect.left}px`;
            m.style.top = `${t - layerRect.top}px`;
            m.style.width = `${r - l}px`;
            m.style.height = `${b - t}px`;
            if (color) m.style.background = color;
            mask.append(m);
          };
          // The box less every kept run's descender band it reaches into.
          let pieces = [[L, T, R, B]];
          // A zone reaching down into THIS span's own line stops just inside the
          // top of its box, where its glyphs carry no ink: deeper, the cut bared
          // the tops of its own canvas capitals (a sliver beside a line's
          // first capital under a kept subscript). How far that is depends on the face
          // and the words: a fixed twentieth of the box cut the feet off a deep
          // subscript over a face with low ascenders (R73).
          let ownTop = r2.top + h * 0.05;
          for (let zk = nextZoneInto(zoneBox, zoneN, 0, L, R, T, B, rect.left, rect.left + (targetW || rect.width)); zk < zoneN; zk = nextZoneInto(zoneBox, zoneN, zk + 1, L, R, T, B, rect.left, rect.left + (targetW || rect.width))) {
            const z = descenderZones[zk];
            if (z.top >= r2.top || z.bottom <= ownTop) continue;
            const up = this.#inkAscent(`"${entry.pair.item?.fontName}"`, entry.pair.div.textContent);
            if (up !== null) ownTop = Math.max(ownTop, rect.top + ((entry.stated ?? this.#ascentRatio(entry.origFamily)) - up - 0.04) * entry.basePx);
            break;
          }
          const spanL = rect.left, spanR = rect.left + (targetW || rect.width);
          const cuts = [];
          const cutOut = (c) => {
            if (c.right <= L || c.left >= R || c.bottom <= T || c.top >= B || c.bottom <= c.top) return;
            cuts.push(c);
            pieces = pieces.flatMap(([l, t, r, b, up, down]) => {
              if (c.right <= l || c.left >= r || c.bottom <= t || c.top >= b) return [[l, t, r, b, up, down]];
              const zt = Math.max(t, c.top), zb = Math.min(b, c.bottom);
              // Empty pieces are dropped HERE: a zero- or negative-width one still
              // "intersects" the next zone and splits again, 4x per zone — a line
              // of many kept runs hung the page for over a minute.
              // (`up`, `down`: another piece begins at that edge — see below.)
              const u = zt > t || up, d = zb < b || down;
              return [[l, t, r, zt, up, false], [l, zb, r, b, false, down], [l, zt, Math.min(r, c.left), zb, u, d], [Math.max(l, c.right), zt, r, zb, u, d]]
                .filter(([pl, pt, pr, pb]) => pr > pl && pb > pt);
            });
          };
          // Where this line's letters end: round ones dip under the baseline.
          const feetAt = rect.top + ((entry.stated ?? this.#ascentRatio(entry.origFamily)) + 0.035) * entry.basePx + 0.5;
          for (const o of corners) {
            const thin = o.bottom - o.top <= 6; // a rule: exactly
            if (o.bottom <= r2.top + h * 0.2) cutOut({ left: o.left, right: o.right, top: o.top, bottom: thin ? o.bottom - (o.slack || 0) : Math.min(o.bottom, ownTop) });
            else cutOut({ left: o.left, right: o.right, top: thin ? o.top + (o.slack || 0) : Math.max(o.top, feetAt), bottom: o.bottom });
          }
          for (let zk = nextZoneInto(zoneBox, zoneN, 0, L, R, T, B, spanL, spanR); zk < zoneN; zk = nextZoneInto(zoneBox, zoneN, zk + 1, L, R, T, B, spanL, spanR)) {
            const zone = descenderZones[zk];
            // (Not a glyph BESIDE this span on its own line, whose box, a substitute
            // face's, only begins higher: it is cut out down its whole height, up to
            // this span's own box, below. Taken for the line above's, a script L
            // lost the ends of its strokes, R73.)
            const beside = zone.own && zone.bottom > r2.top + h * 0.5 && (zone.own.right <= rect.left + 1 || zone.own.left >= spanR - 1);
            let z = zone.top < r2.top && !beside ? { ...zone, bottom: Math.min(zone.bottom, ownTop) } : zone;
            // A glyph-art cut never bares this span's own glyph core: a wave
            // runs below the word, and a wordless run sitting ON the words (a
            // hidden copy's dashes) must not open their canvas copy.
            if (zone.art && z.top < r2.top + h * 0.7) z = { ...z, top: r2.top + h * 0.7 };
            // A kept glyph's sideways overhang stops at this span's own glyph
            // box when the glyph sits beside it on the line, never short of
            // the kept glyph's own edge. A descender band's cut stops so only
            // above the span's baseline, where its letters are: below it a
            // kept subscript's tail sweeps back, and is cut in full.
            const zs = [z];
            const base = r2.top + h * 0.75;
            if (zone.own && z.top < (zone.own.tail ? base : z.bottom)) {
              // (An accent of the glyph beside it, at the end of this span, is out
              // of its layout — tuckAccent — but in its width: the letters end where
              // that glyph begins. Cut as if they ran under it, the bracket before an
              // "x̄" showed its canvas copy too, R73.)
              const gL = rect.left;
              let gR = rect.left + (targetW || rect.width);
              if (entry.accent && zone.own.left < gR && zone.own.left > gR - h * 0.8) gR = Math.max(gL, zone.own.left);
              let up = null;
              if (zone.own.left >= gR - 1 && z.left < gR) up = { ...z, left: Math.min(gR, zone.own.left) };
              else if (zone.own.right <= gL + 1 && z.right > gL) up = { ...z, right: Math.max(gL, zone.own.right) };
              if (up && zone.own.tail) zs.splice(0, 1, { ...up, bottom: Math.min(z.bottom, base) }, { ...z, top: base });
              else if (up) zs.splice(0, 1, up);
              // Under the middle of the line stands a glyph of the NEXT one, a
              // numerator or a bar: its box begins at this line's feet, and a
              // sliver of them showed. No ink of it is over this baseline (R73).
              else if (!zone.own.tail && z.top > r2.top + h * 0.5 && z.bottom > r2.bottom) {
                // (A pixel more, where that box is still blank: on a fraction of one
                // the feet showed as pale specks at some zooms.)
                const feet = Math.max(feetAt, Math.min(feetAt + 0.75, z.top + (z.bottom - z.top) * 0.1));
                if (feet > z.top && feet < z.bottom) zs.splice(0, 1, { ...z, top: feet });
              }
            }
            for (const c of zs) cutOut(c);
          }
          const paint = (l, t, r, b) => {
            // No shade; or the innermost fill under the span is paper (a
            // white box inside a grey panel, recorded so the panel's colour
            // does not win); or this piece — cut around a kept run — lies
            // off the shade, where the clamps below would reach past it
            // (R55 review): paper white, exactly the piece.
            if (!shade || !shade.color) { box(l, t, r, b); return; }
            const il = Math.max(l, shade.left), it = Math.max(t, shade.top), ir = Math.min(r, shade.right), ib = Math.min(b, shade.bottom);
            if (il >= ir || it >= ib) { box(l, t, r, b); return; }
            box(il, it, ir, ib, shade.color);
            box(l, t, r, it); box(l, ib, r, b); box(l, it, il, ib); box(ir, it, r, ib);
          };
          for (const [l, t, r, b, up, down] of pieces) {
            // A side piece reaches a pixel into the one above and below it: edge
            // to edge on a fraction of a pixel, each covers part of it and the
            // canvas showed through, a dashed hairline along the feet of the line
            // (R73). Here, not in the cut: pieces that overlap are all split by
            // the next cut, and many cuts made thousands. Never into another cut:
            // beside one the seam is covered up to it, or the hairline ran on
            // along the rest of the line.
            const y0 = up ? Math.max(T, t - 1) : t, y1 = down ? Math.min(B, b + 1) : b;
            const near = up || down ? cuts.filter((c) => c.right > l && c.left < r && c.bottom > y0 && c.top < y1) : [];
            if (!near.length) { paint(l, y0, r, y1); continue; }
            paint(l, t, r, b);
            for (const [from, to] of [[y0, Math.min(b, t + 1)], [Math.max(t, b - 1), y1]]) {
              if (from >= t && to <= b) continue; // no piece at this edge
              let x = l;
              for (const c of near.filter((q) => q.bottom > from && q.top < to).sort((p, q) => p.left - q.left)) {
                if (c.left > x) paint(x, from, c.left, to);
                x = Math.max(x, c.right);
              }
              if (x < r) paint(x, from, r, to);
            }
          }
        }
        // Width pass: restore the span's pristine rendered width (the font swap
        // and bolding change the natural width). Preferred correction is
        // word-spacing — glyphs keep their natural shapes and the line reads
        // naturally; spans with too few spaces (or needing too much per-space
        // correction) fall back to scaling the --scale-x custom property. PDF.js
        // composes the span transform as
        // rotate(--rotate) scaleX(--scale-x) scale(--min-font-size-inv); only
        // the custom property may be adjusted — writing style.transform would
        // wipe the other parts.
        //
        // Both corrections are kept SCALE-INVARIANT so they survive a zoom /
        // window move / DPI change that re-lays-out the text layer at a new
        // scale (PDF.js scales each span's font-size): --scale-x is already
        // dimensionless, and word-spacing is written in `em` (relative to the
        // font size) rather than px, so the gap scales with the text. A px gap
        // would stay fixed while the glyphs grew/shrank, collapsing the spacing.
        // The correction targets targetW — the item's true canvas width from
        // the PDF geometry — NOT the pristine DOM width. In Chrome the text
        // layer can lay out before the embedded FontFace is usable: PDF.js
        // measures the span in the css fallback face and bakes a stale
        // --scale-x (e.g. 0.94), which then shrinks the REAL face's glyphs 6%
        // once it applies — every processed word rendered compressed, canvas
        // ghosts peeking around inline math (Edge has the face ready at
        // layout time, so it never showed). Normalizing to --scale-x:1 +
        // word-spacing against targetW erases the stale scale: glyphs render
        // at their natural advances (matching the canvas letters) and the
        // spaces absorb the justification surplus, exactly like the canvas.
        const baseSpacingEm = FONT_BASE_WORD_SPACING[mode] ?? 0;
        for (const { pair, rect, rect2, targetW, fontPx: measuredFontPx } of batch) {
          const span = pair.div;
          const newWidth = (rect2 || span.getBoundingClientRect()).width;
          if (!(newWidth > 0)) continue;
          const prevScale =
            parseFloat(span.style.getPropertyValue("--scale-x")) || 1;
          const natural = newWidth / prevScale;
          const spaces = (span.textContent.match(/ /g) || []).length;
          // A face's base word-spacing widens every space, so a span that
          // has spaces is never already at its width with it (below).
          if (Math.abs(natural - targetW) <= 0.5 && !(baseSpacingEm > 0 && spaces >= 1)) {
            if (prevScale !== 1) span.style.setProperty("--scale-x", 1);
            if (baseSpacingEm > 0) span.style.wordSpacing = `${baseSpacingEm}em`;
            continue;
          }
          // The two directions are NOT symmetric.
          //
          // A POSITIVE correction is justification surplus: the PDF set this
          // line wider than the glyphs need, exactly as the canvas does it, by
          // opening the spaces. Word-spacing reproduces that, glyph shapes
          // untouched, and it may stretch far.
          //
          // A NEGATIVE correction means our text is WIDER than the original --
          // which is what a bundled reading face is, systematically, at the
          // same point size. Spending that on word-spacing eats the inter-word
          // gaps themselves, and they are the one piece of horizontal space a
          // reader actually reads. When using bundled reading fonts, we NEVER
          // trim spaces negatively (minTrim >= 0): inter-word gaps remain wide,
          // open, and legible, while width shrink goes to --scale-x.
          //
          // A face's base word-spacing (FONT_BASE_WORD_SPACING) is the FLOOR of
          // that widening, not an addition on top of the fit: added after it,
          // uncounted in `carried`, it ran every span 0.04em per space past
          // its canvas width — Literata's processed "C" opening a faked
          // small-caps word ("C"+"ORE" at the end of a prose span) overlapped
          // the kept "ORE" (R66). Counted here, the spaces open by at least
          // the base and --scale-x takes back what that costs.
          if (spaces >= 1) {
            const raw = (targetW - natural) / spaces;
            const fontPx = measuredFontPx || rect.height;
            // (A document's face with a WIDE space gives that back first: its words
            // stood apart by the PDF's own positions, and with the space's full
            // width kept the letters were squeezed by a tenth — R73, a private
            // paper. Down to TRIMMED_SPACE_EM, no closer than most faces print.)
            const ownSpace = isBundled || raw >= 0 ? null : embeddedSpaceEm(span);
            const minTrim = isBundled ? baseSpacingEm * fontPx
              : Math.min(rect.height * -MAX_SPACE_TRIM, ownSpace === null ? 0 : (TRIMMED_SPACE_EM - ownSpace) * fontPx);
            let perSpace = Math.min(rect.height * MAX_SPACE_STRETCH, Math.max(minTrim, raw));
            // A bundled face squeezed hard to its line (--scale-x well under 1)
            // squeezes its spaces with it: (space + spacing) x scale came to
            // 0.1996 em on one line of one face, under the 0.20 a word break
            // needs (matrix-fonts, v1.4.8 alike). Where the rendered gap would
            // fall under MIN_WORD_GAP_EM the spacing is raised to hold it there;
            // the glyphs give up the difference. Solved exactly: with N the
            // natural width, T the target, k spaces, f the font size and s the
            // spacing, (space + s) T / (N + s f k) = gap.
            // The document's own face too: bolder first letters take their width
            // out of the spaces, and on a line TeX had already set tight the words
            // all but touched (R73, a public paper). Only so far as costs the
            // glyphs EMBEDDED_SQUEEZE of their width. (A run of two or three words
            // between formulas too, "is reweighted as"; not a token and a sign.)
            if (fontPx > 0 && targetW > 0 && (isBundled || raw < 0 || spaces >= 3 || /[A-Za-zÀ-ɏ]{2}[.,;:]? [A-Za-zÀ-ɏ]{2}/.test(span.textContent))) {
              const spEm = isBundled ? spaceEmOf(span, mode) : embeddedSpaceEm(span);
              if (spEm > 0 || (!isBundled && spEm === 0)) {
                const carried0 = natural + perSpace * spaces;
                const gapEm = (spEm + perSpace / fontPx) * (targetW / carried0);
                const den = targetW - MIN_WORD_GAP_EM * fontPx * spaces;
                if (gapEm < MIN_WORD_GAP_EM && den > 0) {
                  const sEm = (MIN_WORD_GAP_EM * natural - spEm * targetW) / den;
                  if (sEm * fontPx > perSpace && sEm < 0.5) perSpace = isBundled ? sEm * fontPx : Math.max(perSpace, Math.min(sEm * fontPx, (targetW / EMBEDDED_SQUEEZE - natural) / spaces));
                }
              }
            }
            const totalSpacingEm = perSpace / fontPx;
            if (Math.abs(totalSpacingEm) > 0.001) {
              span.style.wordSpacing = `${totalSpacingEm.toFixed(4)}em`;
            } else {
              span.style.wordSpacing = "";
            }
            const carried = natural + perSpace * spaces;
            span.style.setProperty(
              "--scale-x",
              Math.abs(carried - targetW) <= 0.5 ? 1 : targetW / carried,
            );
          } else {
            if (baseSpacingEm > 0) span.style.wordSpacing = `${baseSpacingEm}em`;
            span.style.setProperty("--scale-x", targetW / natural);
          }
        }
        // The mixed spans' colour pass is left to the start of the next idle
        // period (paintRuns above), when nothing has been written since the
        // frame laid the batch out.
        if (inkRuns) for (const e of batch) if (e.mixedInk) runsDue.push(e.pair.div);
        if (runsDue.length) this.#runsDue.set(pageNumber, paintRuns);
        this.#spanMs = (performance.now() - tBatch) / (end - i);
        i = end;
        if (deadline && i < pairs.length &&
            (performance.now() - tCallback >= BATCH_MS * 0.6 || deadline.timeRemaining() < this.#batchBudget(Math.min(MIN_CHUNK, pairs.length - i)))) {
          // Sooner than the other waits when no idle period comes: a batch is
          // a third the size it was, and at 200 ms apiece on a saturated main
          // thread a page took three times as long to finish.
          requestIdleCallback(work, { timeout: BATCH_WAIT_MS });
          return;
        }
      }
      // The last batch's runs, in an idle period of their own.
      if (runsDue.length) {
        if (deadline && !holder.runsYielded) {
          holder.runsYielded = true;
          requestIdleCallback(work, { timeout: 200 });
          return;
        }
        paintRuns();
      }
      this.#pending.delete(pageNumber);
      if (timing) (globalThis.__fxTiming ??= []).push({ ...timing, total: Math.round(performance.now() - timing.t0) }); // test introspection
      holder.resolve();
    };

    // Measure only with the real faces: if the embedded fonts are still
    // loading (the Chrome race above), geometry reads would see the fallback.
    if (timing) timing.classify = Math.round(performance.now() - timing.t0);
    // A bundled reading face is asked for first (#bundledFacesReady), so the
    // pass measures it and not the fallback, and used first in a task of its
    // own (#warmFace), not in the pass's first batch.
    const kick = () => requestIdleCallback(work, { timeout: 200 });
    if (typeof document !== "undefined" && document.fonts?.ready) {
      this.#bundledFacesReady().then(() => document.fonts.ready).then(() => this.#warmFace()).then(kick, kick);
    } else {
      kick();
    }
    return holder.promise;
  }
}
