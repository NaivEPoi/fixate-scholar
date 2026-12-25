// Pure heuristics that turn extracted lines into a reference list and map
// in-text citation keys onto entries. No DOM, no Chrome APIs (unit-testable).

// The bibliography's heading, as the templates set it: English in its
// variants, and the headings of German, French, Spanish, Portuguese, Italian,
// Japanese and Chinese papers (R55: a Japanese journal's 参考文献 parsed
// nothing, and its citations stayed black). Optional section label before it,
// an optional colon or Japanese bracket pair around it.
const HEADING = /^(?:[ivxlcdm]+[.\s]+|\d+[.\s]+|[A-Z][.\s]+)?【?(references|references and notes|notes and references|references cited|reference list|list of references|bibliography|works cited|literature cited|cited literature|literature|literatur|literaturverzeichnis|quellen|quellenverzeichnis|schrifttum|r[ée]f[ée]rences|r[ée]f[ée]rences bibliographiques|bibliographie|referencias|referencias bibliogr[áa]ficas|bibliograf[íi]a|refer[êe]ncias|riferimenti bibliografici|riferimenti|参考文献|引用文献|参照文献|參考文獻|参考资料|文献)】?\s*:?\s*$/i;
const SECTION_AFTER = /^(?:[A-Z\d]+[.\s]+)?(appendix|appendices|acknowledg|supplementary|author contributions|funding|conflicts? of interest)/i;
const NUMERIC_MARKER = /^\[(\d{1,3})\]\s*/;
const DOTTED_MARKER = /^(\d{1,3})\.\s+(?=\D)/;
// BibTeX "alpha" style: author-initials + 2-digit year, optionally a "+" for
// many-author entries and a trailing disambiguator letter — "[WL92]",
// "[SRC07]", "[GHI+21]", "[Bla09a]". Must start with a capital (so a genuine
// numeric marker like "[7]" or a plain word in brackets doesn't match) and
// end in exactly two digits (so it can't swallow an ordinary bracketed word).
// ...or no year at all: amsalpha-style initials ("[P]", "[RY]", "[BCD]") label
// a bibliography too (R55, a mathematics paper), and its citations stayed
// black. Three such lines make a list; one bracketed word does not.
// ...and the labels an author writes by hand (a mathematics paper's "[B-Em]",
// "[C-Chu 2]", "[H 10]"): a second capitalised part after a hyphen, and an
// ordinal after a space. ALPHA_CITE_KEY below is the same grammar.
const ALPHA_MARKER = /^\[([A-Z][A-Za-z]{0,6}(?:-[A-Z][A-Za-z]{0,5})?\+?(?:\d{2}[a-z]?| \d{1,2})?)\]\s*/;
const YEAR = /\b(19|20)\d{2}[a-z]?\b/;

/**
 * @param lines output of extractor.mjs (reading order)
 * @returns {entries: Array<{label:string|null, number:number|null, raw:string,
 *           title:string, page:number, y:number}>} or empty list
 */
export function parseReferenceSections(lines) {
  const sections = findReferenceSections(lines).map((s) => ({
    ...s,
    entries: entriesFromBody(s.body),
  }));
  if (globalThis.__fxDebug) {
    globalThis.__fxRefDebug = { ...(globalThis.__fxRefDebug ?? {}), sections: sections.length }; // test introspection
  }
  return sections;
}

/**
 * Every section's entries in one flat list, each tagged with its `section`
 * index. Document order matters: a bare "[3]" with no page context resolves to
 * the FIRST section holding a [3], which is the article's own list rather than
 * a supplement's — callers that know the citing page should narrow the pool by
 * section first (citations.mjs #entriesForPage).
 */
export function parseReferences(lines) {
  const out = [];
  const sections = parseReferenceSections(lines);
  for (let i = 0; i < sections.length; i++) {
    for (const e of sections[i].entries) out.push({ ...e, section: i });
  }
  return out;
}

/** Entries out of ONE section's body lines. */
function entriesFromBody(body) {
  if (body.length < 2) return [];

  const numericStarts = body.filter((l) => NUMERIC_MARKER.test(l.text)).length;
  const dottedStarts = body.filter((l) => DOTTED_MARKER.test(l.text)).length;
  const alphaStarts = body.filter((l) => ALPHA_MARKER.test(l.text)).length;

  let groups;
  let mode;
  if (numericStarts >= 3) { groups = splitByMarker(body, NUMERIC_MARKER); mode = "numeric"; }
  else if (dottedStarts >= 3) { groups = splitByMarker(body, DOTTED_MARKER); mode = "dotted"; }
  else if (alphaStarts >= 3) { groups = splitByMarker(body, ALPHA_MARKER); mode = "alpha"; }
  else { groups = splitByIndent(body); mode = "indent"; }

  const entries = groups
    .map((g) => buildEntry(g))
    // A NUMBERED entry ("[7] RFC 9110, page 106.") is a real reference
    // however short — the length gate only guards the marker-less indent/
    // year-grouping mode, where stray fragments can form spurious groups.
    .filter((e) => e && (e.number !== null || e.raw.length > 20));
  if (globalThis.__fxDebug) {
    globalThis.__fxRefDebug = { bodyLen: body.length, numericStarts, dottedStarts, mode, groups: groups.length, entries: entries.length }; // test introspection
  }
  return entries;
}

function findHeadingIndexes(lines) {
  // Every genuine "References" heading in the document, in reading order.
  // Plural because one PDF can hold more than one bibliography: a journal
  // proof carries the article and then its supplementary material, each with
  // its own reference list, and a thesis chapter collection does the same.
  //
  // "References" may also appear in the TOC or body.
  // But in a two-sided book/report template the section title is ALSO set as
  // a running head on every page of the section (top margin, alternating
  // left/right), repeating right up to the section's own last page — a naive
  // last-match search locks onto THAT copy, on the final page, and reads the
  // whole bibliography before it as ordinary prose (only the handful of
  // entries after the last running head got parsed).
  //
  // A running head is pinned to the SAME y on every page it appears on (it's
  // set once in the page template); a true section heading is not — even
  // when it also happens to sit near a page's top margin (a chapter-opening
  // page with blank space above the title), its y is whatever the title's own
  // layout put it at, distinct from the header's fixed slot. So: cluster
  // HEADING matches by y, and treat a cluster spanning 3+ distinct pages as
  // the running head, not the heading itself. (Can't reuse the page-edge
  // text-repetition helpers below for this — those key on normalized TEXT
  // only, so the once-per-document heading, which case-folds to the exact
  // same string as the header, would false-positive as a repeat too.)
  const matches = [];
  for (let i = 0; i < lines.length; i++) if (HEADING.test(lines[i].text)) matches.push(i);
  if (!matches.length) return [];
  const byY = new Map();
  for (const i of matches) {
    const y = Math.round(lines[i].y);
    if (!byY.has(y)) byY.set(y, new Set());
    byY.get(y).add(lines[i].page);
  }
  const runningY = new Set([...byY].filter(([, pages]) => pages.size >= 3).map(([y]) => y));
  const real = matches.filter((i) => !runningY.has(Math.round(lines[i].y)));
  // Every match looks like a running head — fall back to the old behavior
  // (the last one) rather than losing the bibliography entirely.
  return real.length ? real : matches.slice(-1);
}

/**
 * Where the article's body begins: the Abstract heading. Everything before
 * it (branding/cover pages, title, authors, emails) is front matter that
 * should be left as set. Null when the document has no Abstract.
 */
export function findContentStart(lines) {
  // The heading alone on its line ("Abstract", "ABSTRACT", "Abstract."), or
  // run into the text as IEEE sets it ("Abstract—We …") and as a colon
  // does ("Abstract: We …"): the run-in form was never found, so an IEEE
  // paper's title block, author line and e-mail addresses were body prose
  // to the engine, and two author names of seven were emphasised (R62, a
  // private paper). A line that merely opens with the word ("Abstract
  // syntax trees …") does not qualify.
  const line = lines.find((l) => l.page <= 5 && /^abstract(?:\s*[.:—–-]|$)/i.test(l.text));
  if (line) return { page: line.page, y: line.y, h: line.h };
  // No heading at all: a Physical Review article sets its abstract straight
  // under the title block, whose last line is the dates in parentheses —
  // "(Received … ; published …)", or a preprint's "(Dated: …)". Without a
  // start, its title, collaboration line and dates were body prose (a public
  // paper). The start is just under that line, which is front matter itself.
  const dated = lines.find((l) => l.page === 1 && /^\((?:Received|Dated)\b[^)]*(?:19|20)\d{2}/.test(l.text.trim()));
  return dated ? { page: 1, y: dated.y - dated.h * 0.7, h: dated.h } : null;
}

/**
 * The References heading line plus every line of the bibliography body
 * (stopping at the next section, e.g. an appendix). These lines carry
 * geometry (page, x..endX, y, h), so callers can leave exactly this region
 * untouched while appendices after it are still processed.
 */
/** Normalized line text for running-head matching: digits (the page number)
 *  dropped, whitespace collapsed, case-folded. */
const normHead = (t) =>
  t.replace(/\d+/g, " ").replace(/\s+/g, " ").trim().toLowerCase();

/**
 * Per page: the y of the topmost and bottommost line. A running head or foot is
 * always the FIRST or LAST line on its page, and that is what separates it from
 * content that merely repeats.
 */
function pageEdges(lines) {
  const edges = new Map();
  for (const l of lines) {
    let e = edges.get(l.page);
    if (!e) edges.set(l.page, (e = { top: l.y, bot: l.y }));
    if (l.y > e.top) e.top = l.y;
    if (l.y < e.bot) e.bot = l.y;
  }
  return edges;
}

/**
 * Is this line the topmost or bottommost on its page? The tolerance is half a
 * line height — enough for a head and its page number to sit on baselines that
 * differ by a hair, and NOT enough to admit the next line in (at a full line
 * height the last entry line of a reference page counted as a foot, which is
 * the very thing this is meant to distinguish).
 */
function atPageEdge(l, edges) {
  const e = edges.get(l.page);
  if (!e) return false;
  const slack = (l.h || 9) * 0.5;
  return l.y >= e.top - slack || l.y <= e.bot + slack;
}

/**
 * Running heads and feet — page furniture, not content.
 *
 * A bare page number, or a short MARGIN line whose text (page number aside)
 * repeats on three or more pages: "P. W. SHOR", "FACTORING WITH A QUANTUM
 * COMPUTER", a journal's volume line. Conference templates print none, which is
 * why this never came up on the corpus; a journal/preprint template prints them
 * on EVERY page, including the bibliography's continuation pages, and sets them
 * at BODY size while the bibliography itself is set smaller. findReferencesBody's
 * heading-size test then read the next page's running head as the start of a new
 * section and cut the bibliography off at the page break (Shor quant-ph/9508027:
 * 26 body lines and 9 entries instead of ~60, and the reference pages after the
 * first were emphasized as body prose).
 */
function runningHeadTexts(lines, edges) {
  const pages = new Map();
  for (const l of lines) {
    // Only MARGIN lines can establish a running head. Without this, a phrase
    // that recurs in the bibliography itself qualified: on ACL's five-page
    // reference list, "Software Engineering" (an italic journal name at the end
    // of an entry) and "pages 1251–1263. IEEE." (digits stripped → "pages .
    // IEEE.") each appear on three or more pages, so those lines were skipped
    // as furniture, got no box in the region the engine leaves alone, and were
    // emphasized inside the reference list.
    if (!atPageEdge(l, edges)) continue;
    const t = normHead(l.text ?? "");
    if (t.length < 3 || t.length > 60) continue;
    if (!pages.has(t)) pages.set(t, new Set());
    pages.get(t).add(l.page);
  }
  const out = new Set();
  for (const [t, ps] of pages) if (ps.size >= 3) out.add(t);
  return out;
}

/**
 * Running heads and feet as GEOMETRY, for the typography engine to leave alone.
 *
 * The engine's own defence is a margin cut — the outer 6% of the page — which
 * only reaches a ONE-LINE head. A three-line running head (an acmart-style title
 * block repeated at the top of every odd page) hangs well below that band, is set
 * at or under body size, and carries no other signal, so it was emphasized as
 * body prose. Repetition across pages is the signal that identifies it, and only
 * a document-wide pass (this one) can see it.
 *
 * A line qualifies when it sits in the top/bottom band of its page AND its
 * digit-stripped text recurs on three or more pages (or it is a bare page
 * number). Body text does not repeat verbatim on three pages, so the band can be
 * generous: it is the repetition that decides.
 *
 * @returns {Map<number, Array<{x0,x1,y0,y1}>>} boxes per page (PDF coordinates)
 */
export function findFurniture(lines) {
  const edges = pageEdges(lines);
  const inBand = (l) => {
    const e = edges.get(l.page);
    if (!e) return false;
    const m = Math.max((l.h || 9) * 1.2, (e.top - e.bot) * 0.08);
    return l.y >= e.top - m || l.y <= e.bot + m;
  };
  // Two ledgers. VERBATIM repetition is the safe signal and carries no length
  // limit — a three-line title block repeats word for word. Digit-stripped
  // repetition is needed for a head that embeds its page number ("Journal Name,
  // Vol. 5, No. 3"), but it also makes two DIFFERENT body lines look identical
  // when a number is all that separates them, so it is allowed only for short
  // lines, where a page number is the plausible difference.
  const exact = new Map();
  const stripped = new Map();
  const add = (map, key, page) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(page);
  };
  for (const l of lines) {
    if (!inBand(l)) continue;
    const raw = (l.text ?? "").trim();
    if (raw.length >= 3 && raw.length <= 120) add(exact, raw.toLowerCase(), l.page);
    const t = normHead(raw);
    if (t.length >= 3 && raw.length <= 40) add(stripped, t, l.page);
  }
  const repeats = (map, key) => (map.get(key)?.size ?? 0) >= 3;
  const boxes = new Map();
  for (const l of lines) {
    if (!inBand(l)) continue;
    const raw = (l.text ?? "").trim();
    // A digits-only line is a page number only when it is the EXTREME line on
    // its page. Inside the band it is usually a math subscript: the extractor
    // emits "1" and "2" as their own lines under a formula, and treating those
    // as page numbers put a furniture box around a single character — the body
    // line beside it then started inside the box's slack and lost its emphasis
    // (IEEE journal p6, "…is not known to the PKG…").
    const isPageNumber = /^\d{1,4}$/.test(raw) && atPageEdge(l, edges);
    // Repeated text must be WORDS. A repeated symbol/digit fragment (a
    // subscript pair, "(·)") is formula debris, not a running head.
    const hasLetter = /\p{L}/u.test(raw);
    if (
      !isPageNumber &&
      !(hasLetter && repeats(exact, raw.toLowerCase())) &&
      !(hasLetter && raw.length <= 40 && repeats(stripped, normHead(raw)))
    ) {
      continue;
    }
    const pad = (l.h || 9) * 0.7;
    if (!boxes.has(l.page)) boxes.set(l.page, []);
    boxes.get(l.page).push({
      x0: l.x - 2,
      x1: (l.endX ?? l.x + 1000) + 2,
      y0: l.y - pad,
      y1: l.y + pad,
    });
  }
  return boxes;
}

export function findReferenceSections(lines) {
  const starts = findHeadingIndexes(lines);
  const sections = [];
  for (const start of starts) {
    const body = sectionBody(lines, start);
    // Two lines is the floor for a bibliography; below it the "heading" is a
    // cross-reference in prose ("see the references"), not a section.
    if (body.length >= 2) sections.push({ heading: lines[start], body });
  }
  // No heading anywhere: REVTeX (Physical Review) sets its bibliography under
  // a rule with no title, as "[1] …" straight after the text, and two such
  // papers had every citation unresolved (R55). The list is found by its own
  // shape instead, and its first line stands in for the heading: the same
  // page and position, so the region and the running-head logic above it
  // work unchanged, with no text of its own.
  if (!sections.length) {
    const first = numberedRunStart(lines);
    if (first >= 0) {
      const heading = { ...lines[first], text: "", synthetic: true };
      const body = sectionBody(lines, first - 1, heading, first);
      if (body.length >= 2) sections.push({ heading, body });
    }
  }
  return sections;
}

/**
 * A roster printed after the bibliography: a collaboration's members and
 * their institutions, pages of names and addresses with no heading and no
 * sentence. Most of its lines are kept by the engine's own rules (a name with
 * its superscript, a numbered address), but the ones with neither — an
 * address's second line, a run of "van …" surnames — were emphasised as
 * prose, a line here and a line there over five pages (a public paper).
 *
 * Returned: every line after the last section's first entry that is not in
 * its body, when what follows the list is such a roster — thirty lines or
 * more, four in five of them made of capitalised words and initials. An
 * appendix is sentences, and returns nothing.
 */
export function rosterAfter(lines, sections) {
  const sec = sections.at(-1);
  const lastLine = sec?.body.at(-1);
  if (!lastLine) return [];
  const end = lines.indexOf(lastLine);
  if (end < 0) return [];
  const nameLike = (t) => {
    const words = t.match(/\p{L}[\p{L}.’'-]*/gu) ?? [];
    if (words.length < 2) return true;
    return words.filter((w) => /^\p{Lu}/u.test(w)).length >= words.length * 0.6;
  };
  const tail = lines.slice(end + 1).filter((l) => l.text.trim().length >= 12);
  if (tail.length < 30 || tail.filter((l) => nameLike(l.text)).length < tail.length * 0.8) return [];
  const inBody = new Set(sec.body);
  const start = lines.indexOf(sec.body[0]);
  return lines.slice(start).filter((l) => !inBody.has(l));
}

/**
 * The first line of a bibliography set WITHOUT a heading: a "[1]" line in the
 * document's second half followed, within a few lines each, by "[2]" and
 * "[3]" at the same size — or earlier, followed so by every number to "[8]".
 * An enumerated list in the body is excluded by the
 * position; a list of figures or a numbered proof by the markers' order and
 * closeness; a single bracketed number in prose by needing three. -1 if none.
 */
function numberedRunStart(lines) {
  const n = lines.length;
  // The second half is counted in lines, and a collaboration paper prints its
  // members and their institutions AFTER the list — six pages of them behind
  // a list that starts on page nine of sixteen, so its "[1]" fell in the first
  // half and all 215 citations went unresolved. Before the half a list still
  // qualifies, by a run no enumerated list in the text reaches: "[1]" to
  // "[8]", in order and each within a few lines of the last.
  const half = Math.floor(n / 2);
  for (let i = Math.floor(n * 0.15); i < n; i++) {
    const m = NUMERIC_MARKER.exec(lines[i].text);
    if (!m || m[1] !== "1") continue;
    const need = i >= half ? 3 : 8;
    const h = lines[i].h;
    let want = 2;
    let last = i;
    for (let j = i + 1; j < n && j <= last + 8 && want <= need; j++) {
      const mm = NUMERIC_MARKER.exec(lines[j].text);
      if (!mm) continue;
      if (Number(mm[1]) !== want || Math.abs(lines[j].h - h) > h * 0.15) break;
      want++;
      last = j;
    }
    if (want > need) return i;
  }
  return -1;
}

/**
 * The PRIMARY reference section — the longest one, which is the article's own
 * whenever a supplement's shorter list follows it. Callers that can only act on
 * one bibliography (and every existing test) use this; callers that must cover
 * the whole document — the region the typography engine leaves alone, and the
 * entry pool citations resolve against — use findReferenceSections instead.
 */
export function findReferencesBody(lines) {
  const sections = findReferenceSections(lines);
  if (!sections.length) return { heading: null, body: [] };
  let best = sections[0];
  for (const s of sections) if (s.body.length >= best.body.length) best = s;
  return best;
}

/** Body lines of the section whose heading is at `start` — or, for a list
 *  without one, under `heading` from line `first` on. */
function sectionBody(lines, start, heading = lines[start], first = start + 1) {
  const edges = pageEdges(lines);
  const heads = runningHeadTexts(lines, edges);
  const isFurniture = (l) => {
    const t = (l.text ?? "").trim();
    if (!atPageEdge(l, edges)) return false; // furniture lives in the margins
    return /^\d{1,4}$/.test(t) || heads.has(normHead(t));
  };
  // A following section may not say "appendix" (some templates use bare
  // "B Title" appendix headings), so also stop at any heading-sized line: at
  // least as large as the References heading itself and clearly larger than
  // the entries.
  const entryH = lines[first]?.h ?? heading.h;
  // …and heading-sized is not a boundary either when the bibliography plainly
  // RESUMES after it. A two-column reference list is routinely interrupted by
  // a float: a figure or table pinned to the top of the next column carries a
  // caption set at BODY size, which is larger than the entries and at least as
  // large as the "References" heading, so the size test read it as the next
  // section and cut the list off — on a paper whose bibliography starts at the
  // foot of the left column, that left a body of two lines and one entry, and
  // 101 of its 104 citations resolved to nothing. A real section boundary is
  // followed by prose; an interruption is followed by more entry markers at
  // entry size. Look for those (a bounded scan — a caption plus its float's
  // stray labels, not a whole page).
  const resumesAfter = (i) => {
    for (let j = i + 1; j < Math.min(lines.length, i + 16); j++) {
      const l = lines[j];
      if (SECTION_AFTER.test(l.text) || HEADING.test(l.text)) return false;
      const marker =
        NUMERIC_MARKER.test(l.text) ||
        DOTTED_MARKER.test(l.text) ||
        ALPHA_MARKER.test(l.text);
      if (marker && Math.abs(l.h - entryH) <= entryH * 0.15) return true;
    }
    return false;
  };
  const body = [];
  // A section heading inside the list is an interruption when the entries
  // resume right after it: REVTeX balances its last page so the text's final
  // lines and the acknowledgments sit at the top of the right column, above
  // the bibliography's continuation, and the extractor's column order puts
  // them between "[22]" and "[23]" (R55). The lines up to the next entry
  // marker are left out; what stays is the list.
  // ...and only when the numbering carries on: "[23]" after "[22]". An
  // appendix that opens with a bracketed number of its own ends the list as
  // it always did.
  const numberOf = (t) => { const m = NUMERIC_MARKER.exec(t) || DOTTED_MARKER.exec(t); return m ? Number(m[1]) : null; };
  const continuesAfter = (i, lastNum) => {
    if (lastNum === null) return false;
    for (let j = i + 1; j < Math.min(lines.length, i + 16); j++) {
      const l = lines[j];
      if (SECTION_AFTER.test(l.text) || HEADING.test(l.text)) return false;
      const num = numberOf(l.text);
      if (num !== null) return num === lastNum + 1 && Math.abs(l.h - entryH) <= entryH * 0.15;
    }
    return false;
  };
  let toMarker = false;
  let lastNum = null;
  for (let i = first; i < lines.length; i++) {
    const line = lines[i];
    // Furniture is neither a section boundary nor bibliography content: step
    // over it so a page break inside the reference list does not end the body.
    if (isFurniture(line)) continue;
    if (SECTION_AFTER.test(line.text) || HEADING.test(line.text)) {
      if (continuesAfter(i, lastNum)) { toMarker = true; continue; }
      break;
    }
    if (toMarker) {
      if (numberOf(line.text) === lastNum + 1) toMarker = false;
      else continue;
    }
    const num = numberOf(line.text);
    if (num !== null) lastNum = num;
    // Text set LARGER than the entries, a full line of it, inside a numbered
    // list: not an entry's own line. A collaboration paper prints its member
    // list after the bibliography at a size between the entries' and a
    // heading's (10.5 on 9.5), across the page under the list's two columns —
    // so in column order it sits between one entry and the next, and after the
    // last. Where the numbering carries on further down, the lines up to it
    // are left out; where it does not, the list has ended.
    if (lastNum !== null && num === null && line.h >= entryH * 1.08 && line.h < entryH * 1.15 && line.text.trim().length >= 30) {
      let resumes = false;
      for (let j = i + 1; j < Math.min(lines.length, i + 400) && !resumes; j++) {
        resumes = numberOf(lines[j].text) === lastNum + 1 && Math.abs(lines[j].h - entryH) <= entryH * 0.15;
      }
      if (!resumes) break;
      toMarker = true;
      continue;
    }
    // Heading-SIZED alone is not enough: a stray oversized glyph (a lone
    // quotation mark split onto its own line by the font-size line rule)
    // must not end the bibliography — a real section heading carries at
    // least two characters including a letter or digit.
    if (
      line.h >= heading.h * 0.9 &&
      line.h >= entryH * 1.15 &&
      line.text.trim().length >= 2 &&
      /[\p{L}\p{N}]/u.test(line.text)
    ) {
      if (resumesAfter(i)) continue; // an interrupting float, not a new section
      break;
    }
    body.push(line);
  }
  return body;
}

function splitByMarker(body, marker) {
  const groups = [];
  let cur = null;
  for (const line of body) {
    if (marker.test(line.text)) {
      cur = [line];
      groups.push(cur);
    } else if (cur) {
      cur.push(line);
    }
  }
  return groups;
}

/** Hanging indent: entry-initial lines sit at the column's left margin. */
function splitByIndent(body) {
  const margins = new Map();
  for (const l of body) {
    const key = `${l.page}:${l.column}:${Math.round(l.x)}`;
    margins.set(key, (margins.get(key) || 0) + 1);
  }
  // Left margin per page+column = smallest x that occurs more than once.
  const leftMargin = new Map();
  for (const l of body) {
    const col = `${l.page}:${l.column}`;
    const x = Math.round(l.x);
    if (margins.get(`${col}:${x}`) < 2) continue;
    if (!leftMargin.has(col) || x < leftMargin.get(col)) leftMargin.set(col, x);
  }
  const groups = [];
  let cur = null;
  let sawIndent = false;
  for (const l of body) {
    const margin = leftMargin.get(`${l.page}:${l.column}`);
    const atMargin = margin === undefined || Math.round(l.x) <= margin + 2;
    if (!atMargin) sawIndent = true;
    if (atMargin || !cur) {
      cur = [l];
      groups.push(cur);
    } else {
      cur.push(l);
    }
  }
  // No hanging indent at all → margin splitting produced one line per group;
  // fall back to year-boundary grouping (entry ends after it contains a year).
  if (!sawIndent) {
    const merged = [];
    let acc = null;
    // Each line is tested once (a year cannot span the join): re-joining the
    // entry per line was quadratic when no line closed it.
    let sawYear = false;
    for (const l of body) {
      if (!acc) {
        acc = [l];
        sawYear = false;
      } else {
        acc.push(l);
      }
      sawYear ||= YEAR.test(l.text);
      if (sawYear && /[.”"]\s*$/.test(l.text)) {
        merged.push(acc);
        acc = null;
      }
    }
    if (acc) merged.push(acc);
    return merged;
  }
  return groups;
}

/**
 * The year an entry is cited by. Not simply the first year-shaped number:
 * a style that ends its entries with the year prints the volume and pages
 * before it ("6:1971-80, 2010" - the entry was filed under 1971), and one that
 * disambiguates an author's years prints the conference's date before its own
 * ("September 12-15, 2016, 2016a" - filed under 2016, so "(... 2016a)" in the
 * text resolved to nothing). A year carrying its letter is the citation's own
 * year; otherwise the first one that is not part of a page or volume range;
 * otherwise the first, as before.
 */
function entryYear(raw) {
  const all = [...raw.matchAll(new RegExp(YEAR.source, "g"))];
  if (!all.length) return null;
  const lettered = all.find((m) => /[a-z]$/.test(m[0]));
  if (lettered) return lettered[0];
  const DASH = "[\\u2010-\\u2015\\u2212-]";
  const inRange = (m) =>
    new RegExp(`(?::|\\bpp?\\.|\\d\\s?${DASH})\\s?$`).test(raw.slice(Math.max(0, m.index - 6), m.index)) ||
    new RegExp(`^\\s?${DASH}{1,2}\\s?\\d`).test(raw.slice(m.index + m[0].length, m.index + m[0].length + 4));
  return (all.find((m) => !inRange(m)) ?? all[0])[0];
}

function buildEntry(group) {
  if (!group?.length) return null;
  const first = group[0];
  let raw = group.map((l) => l.text).join(" ").replace(/\s+/g, " ").trim();
  // De-hyphenate line breaks: "infor- mation" -> "information".
  raw = raw.replace(/(\p{Ll})- (\p{Ll})/gu, "$1$2");
  let number = null;
  let alphaKey = null;
  let m = NUMERIC_MARKER.exec(raw) || DOTTED_MARKER.exec(raw);
  if (m) {
    number = parseInt(m[1], 10);
    raw = raw.slice(m[0].length).trim();
  } else if ((m = ALPHA_MARKER.exec(raw))) {
    alphaKey = m[1];
    raw = raw.slice(m[0].length).trim();
  }
  // The first author's SURNAME. In an APA-style list ("Doe, J. (2019)") that is
  // the first capitalized word, which is all the old one-regex heuristic could
  // ever return — but a numeric/alpha bibliography sets the given name first
  // ("Martín Abadi and Cédric Fournet"), where the same regex returns the GIVEN
  // name ("Martín", or "Mart" once the PDF's accent composition splits it).
  // That name is what disambiguates a reference lookup, so it has to be right.
  const authors = guessAuthors(raw);
  const surname =
    firstAuthorSurname(authors) ??
    /\p{Lu}[\p{L}'’-]+/u.exec(raw)?.[0] ??
    null;
  const year = entryYear(raw);
  const doi =
    /\b10\.\d{4,9}\/[^\s"',;]+/.exec(raw)?.[0].replace(/[).,;]+$/, "") ?? null;
  return {
    number,
    label: number !== null ? String(number) : alphaKey ?? (surname && year ? `${surname}-${year}` : null),
    surname,
    year,
    doi,
    raw,
    authors,
    title: guessTitle(raw),
    page: first.page,
    y: first.y + first.h,
  };
}

// Where one entry's AUTHOR BLOCK ends and its TITLE begins. Five shapes, each
// with its own delimiter, tried in order; the last is a generic sentence split.
//
// Quoted title: `A. Author, “Title,” in Proc. …`
const QUOTED_TITLE = /[“"]([^”"]{8,320})[”"]/;
// LNCS/Springer: `Surname, I., Surname, I.: Title. In: Venue`. The author list
// is surname+initials pairs (or "et al.") and ends at a COLON, which no other
// shape here does — so this guard cannot swallow a numeric entry whose TITLE
// happens to contain a colon ("BERT: Pre-training of …"). Tried before APA
// because an LNCS entry ending in a DOI ("… (2005). https://doi.org/10.1007/x")
// satisfies the APA pattern, whose answer was the title "https://doi".
const LNCS =
  /^(?:(?:\p{Ll}{2,4}\s+)?\p{Lu}[\p{L}'’-]+,\s*(?:\p{Lu}\.\s*)+(?:,\s*)?|et\s+al\.\s*,?\s*)+:\s*(.{8,220}?)(?=\.\s|$)/u;
// APA: `… (2020). Title. Venue …`
const APA_PERIOD = /\(\s*(?:19|20)\d{2}[a-z]?\s*\)\.\s*([^.]{8,200})\./;
// …but only when what follows the year is a TITLE. The ACM Reference Format
// puts its parenthesised year AFTER the title and follows it with the preprint
// id — "… Software Radio. (2016). arXiv:1607.05171 [cs.CR]" — where this
// pattern's answer is "arXiv:1607" (the capture cannot span a period, and
// there is one inside the identifier). Two words is the test: an identifier is
// one token, and the shortest real titles ("Applied cryptography") are two.
const TWO_WORDS = /\p{L}[\p{L}'’-]*\s+\S*\p{L}/u;
// The same author-year form punctuated with COMMAS — "L. M. Adleman (1994),
// Algorithmic number theory, in Proceedings of …" (older LaTeX article
// bibliographies). It has no sentence period anywhere, so the generic split
// cannot see a title at all and the whole entry became the Scholar query. The
// title runs to the venue, which announces itself as ", in …", ", pp. …",
// ", preprint", or an abbreviated journal name (", Phys. Rev. Lett.").
const APA_COMMA =
  /\(\s*(?:19|20)\d{2}[a-z]?\s*\)\s*,\s*(.{8,220}?)(?=,\s+(?:in|In|pp?\.|preprint|vol\.|volume)\b|,\s+\p{Lu}[\p{L}]{0,9}\.|\.\s|$)/u;
// A parenthesised year is not always the author-year delimiter: the ACM
// Reference Format ends with one ("… Applications 32, 2 (2009), 315–323."), and
// what follows it there is the PAGE RANGE. A title contains a word; a page range
// does not, and the sentence split reads the ACM form correctly.
const TITLE_SHAPED = /\p{L}{4}/u;
// Numeric style: `Authors. Title. Venue, year.` The author block is the
// comma/initial-heavy first sentence and the title is the next one. The
// lookbehind requires two word chars, so "A. Vaswani" initials don't split a
// sentence while "et al." does.
//
// The lookahead is what a title may START with, and a capital is not the only
// thing: "5GReasoner: …", "5G SUCI-Catchers: …" begin with a digit, and a
// bibliography that keeps BibTeX casing braces begins with one ("{DoLTEst}:
// In-depth downlink negative testing"). Neither used to split, so the sentence
// AFTER the title — the venue — became the title, and those papers could not be
// looked up at all. A digit run of one to three is a title like "5G…"; four is
// the year of an ACM-format entry ("… Bertino. 2019. 5GReasoner: …"), which
// must NOT split there or the title becomes "2019."
//
// A square bracket is deliberately NOT in that set: IEEE-style entries mark
// their link with one ("Smart home control on one app. [Online]. Available:
// https://…"), and splitting there makes "[Online]" the title — measured on
// six entries of one private paper, where the unsplit entry had been right.
//
// Two guards on the sentence end itself:
//   - Not inside a URL. A wrapped link reaches the parser with a space in it
//     ("Available: https://www. 3gpp.org/dynareport/33501.htm"), and "www."
//     then reads as the end of a sentence — making the rest of the URL the
//     title of a 3GPP specification.
//   - A title ending in "?" or "!" is followed by the style's own period
//     ("Still catching them all?. In Proceedings of…"), and one word character
//     plus two marks is still a sentence end.
// (A closing brace or paren may sit between the last word and the period —
// "…trade-offs in {PIR}. In 30th USENIX…" — and that is still a sentence end.)
const SENTENCE_SPLIT =
  /(?<!(?:https?:\/\/|www\.)\S{0,30})(?<=\w{2}[)}\]"”]?[.?!]{1,2})\s+(?=[A-Z“"{]|\d{1,3}\p{L})/u;

/**
 * Is this sentence a title, or the identifiers that some styles put between
 * the author and the title?
 *
 * "3GPP. TS 33.331 version 17.2.0 . 2022. 5G NR; Radio Resource Control (RRC);
 * Protocol specification" has THREE sentences before the title, and taking the
 * one right after the authors gives "TS 33.331 version 17.2.0 . 2022". Two
 * words of three letters or more is the test: a spec id and a year have one at
 * most, and the shortest real titles ("Applied cryptography") have two. They
 * are counted, not required to be adjacent — "Applied pi calculus" has a
 * two-letter word between its two.
 */
const readsLikeTitle = (s) => (s.match(/\p{L}{3,}/gu) ?? []).length >= 2;

/**
 * A sentence that announces where the work appeared, or how to reach it —
 * never the work's title. Reached when the author block and the title are one
 * sentence (authors ending in an initial: "…and Sakimura, N. JSON Web
 * Signature (JWS). Technical report, RFC Editor…"), where the sentence AFTER
 * the authors is the venue and picking it loses the title entirely.
 *
 * A bare "In" is deliberately not here — "In search of an understandable
 * consensus algorithm" is a title — so only the venue forms that actually
 * follow it are listed.
 */
const VENUE_START =
  /^(?:in\s+(?:proc\b|proceedings\b|the\s+proceedings\b|\d+(?:st|nd|rd|th)\b|acm\b|ieee\b|usenix\b|advances\b|lecture\s+notes\b|hardware\b)|proc\.|proceedings\b|technical\s+(?:report|specification)\b|tech\.?\s*rep\.?\b|rfc\s*\d|arxiv[:\s]|available\b|\[online\]|ieee\s+std\b|pages?\b|pp\.\s|vol\.\s|volume\s+\d|released\b|accessed\b|version\s+\d|preprint\b|(?:master'?s?|phd|doctoral)\s+thesis)/i;

const trimEdge = (s) => s.replace(/[,.;]\s*$/, "").trim();

/** {authors, title} for one entry — ONE decision, so guessAuthors and
 *  guessTitle can never disagree about where the author block ends. `authors`
 *  is null when no shape matched (there is nothing to separate). */
function splitEntry(raw) {
  const quoted = QUOTED_TITLE.exec(raw);
  if (quoted) {
    const head = trimEdge(raw.slice(0, quoted.index));
    return { authors: head.length >= 2 ? head : null, title: trimEdge(quoted[1]) };
  }
  const lncs = LNCS.exec(raw);
  if (lncs) {
    return { authors: raw.slice(0, raw.indexOf(":")).trim(), title: trimEdge(lncs[1]) };
  }
  const apa = APA_PERIOD.exec(raw);
  if (apa && TWO_WORDS.test(apa[1])) {
    // The year parenthesis is the delimiter, so a trailing period belongs to
    // the last initial ("Doe, J.") and is kept.
    return {
      authors: raw.slice(0, apa.index).trim().replace(/[,;]\s*$/, ""),
      title: apa[1],
    };
  }
  const apaComma = APA_COMMA.exec(raw);
  if (apaComma && TITLE_SHAPED.test(apaComma[1])) {
    return {
      authors: raw.slice(0, apaComma.index).trim().replace(/[,;]\s*$/, ""),
      title: trimEdge(apaComma[1]),
    };
  }
  const sentences = raw.split(SENTENCE_SPLIT);
  if (sentences.length >= 2) {
    // The first sentence after the authors that reads as a title, not as the
    // identifiers a few styles put in between (a spec number, a bare year).
    // Everything skipped stays with the authors, so `authors` and `title`
    // still describe the same cut.
    // No qualifying sentence means the title is not a sentence of its own (it
    // shares one with the authors), and the whole entry — the catch-all below
    // — carries it where a venue sentence would not.
    let i = 1;
    while (
      i < sentences.length &&
      !(readsLikeTitle(trimEdge(sentences[i])) && !VENUE_START.test(trimEdge(sentences[i])))
    ) {
      i++;
    }
    const candidate = i < sentences.length ? trimEdge(sentences[i]) : "";
    if (candidate.length >= 8 && candidate.length <= 250) {
      return { authors: trimEdge(sentences.slice(0, i).join(" ")), title: candidate };
    }
  }
  return { authors: null, title: raw.slice(0, 150) };
}

/** Best-effort title for the Scholar query; falls back to the raw entry. */
export function guessTitle(raw) {
  return splitEntry(raw).title;
}

/** The run of names before the title, or null when no shape matched. */
export function guessAuthors(raw) {
  return splitEntry(raw).authors;
}

/**
 * The first author's surname, for either convention:
 *   "Doe, J., & Smith, A."        → Doe   (surname first, initials after it)
 *   "Martín Abadi and C. Fournet" → Abadi (given name first, surname last)
 * One rule covers both: cut at the first " and "/"&"/";"/"," — whatever that
 * leaves is a single name, surname-only in the first form and given-name-first
 * in the second — then take its last multi-letter capitalized token. Initials
 * ("A.") are one letter and never win; a lowercase nobiliary particle ("van
 * Emde Boas" → Boas) is skipped exactly as findCitations skips it, so the
 * entry and the citation key agree.
 */
export function firstAuthorSurname(authors) {
  if (!authors) return null;
  const head = authors.split(/\s+(?:and|&)\s+|[,;]/)[0];
  return head.match(/\p{Lu}[\p{L}'’-]+/gu)?.at(-1) ?? null;
}

/**
 * The parsed entry's author block as BibTeX's " and "-separated list.
 *
 * Two conventions, and the separator differs: a SURNAME-FIRST list puts a comma
 * inside each name ("Doe, J., & Smith, A."), so only "and"/"&"/";" may split it
 * — splitting on commas would cut every name in half. A given-name-first list
 * ("Syed Rafiul Hussain, Imtiaz Karim, and Elisa Bertino") separates names WITH
 * commas. The test for the first form is a comma followed by initials that END
 * the name; "A. Vaswani, N. Shazeer" has its initials at the START of the next
 * name and is correctly read as the second form.
 */
export function bibAuthors(authors) {
  if (!authors) return null;
  const surnameFirst = /,\s*(?:\p{Lu}\.\s*)+(?=,|;|&|$)/u.test(authors);
  // In the surname-first form the ONLY comma that separates two names is the
  // one right after a run of initials; every other comma is inside a name.
  const sep = surnameFirst
    ? /\s*(?:;|&|\band\b)\s*|(?<=\p{Lu}\.)\s*,\s*/u
    : /\s*(?:,|;|&|\band\b)\s*/;
  const names = authors
    .split(sep)
    .map((n) => (n ?? "").trim().replace(/[,;]+$/, "").replace(/(\p{Ll})\.$/u, "$1"))
    .filter((n) => n && !/^et\s+al$/i.test(n));
  return names.length ? names.join(" and ") : null;
}

// In-paper references: pointers to the document's own figures, tables,
// sections, equations, algorithms, and appendices.
// Supports:
// - Singular and plural forms ("Figure 1", "Figures 1 and 2", "Tables VI, VII and VIII")
// - Arabic numbers, ranges, and subfigures ("Figure 1(a)", "Fig. 2b", "Section 3.1-3.4",
//   with the whole of a dotted range covered — "3.1-3.4", not "3.1-3")
// - Roman numerals, including the ones with no "I" in them ("Table V", "Table XV",
//   "Table XX", "Table XL") as well as "Table II" and "Section III-E"
// - Parenthesized equation numbers ("Eq. (1)", "Equations (1)-(3)")
// - Capital letter appendices ("Appendix A", "Appendices A and B")
// The trailing letter only counts as a subsection suffix ("Section 2a") when
// it is NOT itself followed by another letter. Text-layer spans correspond to
// PDF-authored LINES, and a justified line's wrap point carries no space
// character in either the outgoing or incoming span — "...Chapter 2" / "pro-
// vides..." joins as "...Chapter 2provides...". Without this guard the bare
// `[a-z]?` swallowed the next word's first letter as a fake suffix ("2p"),
// leaving that single letter colored as part of the reference and the rest
// of the word an abrupt, oddly-colored orphan.
// An abbreviated leader takes its period or a space ("Fig. 3", "fig 3"), not
// a number straight after it: "fig1", "fig3.ps" are file names (R55, a
// Word-template paper's instructions). The statement kinds a paper numbers
// (Remark, Proposition, Corollary, Example, Assumption, …) are leaders like
// Theorem and Lemma (R55: "Remark 2", "Proposition 3.1", "Assumptions 7 and
// 14" stayed black beside red theorems); capitalised only, since "for
// example 3" and "the remark" are prose.
const REF_LEADER =
  "(?:[Ff]igures?|[Ff]igs?(?:\\.|(?=\\s))|[Tt]ables?|[Tt]abs?(?:\\.|(?=\\s))|[Aa]lgorithms?|[Aa]lgs?(?:\\.|(?=\\s))|[Ll]istings?|[Ss]ections?|[Ss]ecs?(?:\\.|(?=\\s))|§{1,2}|[Aa]ppendices|[Aa]ppendix|[Aa]pps?(?:\\.|(?=\\s))|[Ee]quations?|[Ee]qs?(?:\\.|(?=\\s))|[Cc]hapters?|[Tt]heorems?|[Ll]emmas?|[Dd]efinitions?|[Cc]laims?|Remarks?|Propositions?|Corollar(?:y|ies)|Examples?|Assumptions?|Conjectures?|Observations?|Facts?|Exercises?|Hypothes[ie]s|Propert(?:y|ies)|Notations?|Reductions?|Steps?)";
// A run of Roman-numeral letters, not a canonical Roman numeral. The canonical
// form (M{0,4}(CM|CD|D?C{0,3})(XC|XL|L?X{0,3})(IX|IV|V?I{1,3})) ended in a group
// that REQUIRED an "I", so every numeral without one — V, X, XV, XX, XXV, XL —
// failed it. Single letters were covered by REF_ALPHA below and so looked fine;
// "Table XV" and "Section XX" matched nothing at all and went uncoloured.
// Making that last group optional instead would let the whole numeral match the
// empty string, which after a leader would colour a bare "Table ". A bounded
// run cannot do either, and the mandatory leader in front is what keeps it from
// claiming ordinary capitalised words.
// REVTeX names a subsection by its section's numeral and a letter apart
// ("Sec. II B"): the letter rides with the numeral when a period, comma or
// the line's end follows it; "Section II A new method" keeps its "A" (R55).
// (An appendix lettered C or D reads as a numeral too, and has subsections:
// "Section C.1" was coloured up to its point — R73. Two capitals after the
// hyphen are a name's, unless they are numerals too: "algorithms CL-ABC" is no
// reference, "Tables II-IV" is one.)
const REF_ROMAN = "(?:(?<=[a-zA-Z~])|\\b)[IVXLCDM]{1,8}(?:\\b(?:\\.\\d+)+)?(?!-(?![IVXLCDM]+\\b)[A-Z]{2})(?:-[A-Za-z\\d]+(?:\\.\\d+)*)?\\b(?:\\s[A-H](?=[.,;:)]|\\s*$))?";
// The right-hand side of a range is a number in its own right: without the
// trailing `(?:\.\d+)*` the match of "Section 3.1-3.4" stopped at "3.1-3",
// colouring the reference up to the middle of its own second number and
// leaving ".4" behind as an orphan.
const REF_NUM =
  "\\d+(?:\\.\\d+)*(?:-[A-Za-z\\d]+(?:\\.\\d+)*)?(?:\\([a-z\\d]+\\)|[a-z](?![a-zA-Z]))?";
const REF_PAREN_NUM = "\\(\\d+(?:\\.\\d+)*[a-z]?\\)";
const REF_ALPHA = "(?:(?<=[a-zA-Z~])|\\b)[A-Z]\\b(?:\\.\\d+)*";
const REF_ITEM = "(?:" + REF_PAREN_NUM + "|" + REF_NUM + "|" + REF_ROMAN + "|" + REF_ALPHA + ")";
/** A line ending in a reference's leader word — "…as we saw in the proof of
 *  Theorem" — whose number begins the next line. The engine keeps a bare
 *  number on the canvas (it has no letter), and the colour rule, which paints
 *  a reference whole or not at all, then left the leader black too (R53's
 *  "Listing / 2"); a number right after such a line is body text (R55). */
export const REF_LEADER_END = new RegExp("(?:\\b|(?<=[a-z])(?=[A-Z])|(?=§))" + REF_LEADER + "\\s*$");
/** The number (or letter) that may begin a line continuing such a leader. */
export const REF_ITEM_START = new RegExp("^" + REF_ITEM + "(?![A-Za-z])");
const REF_SEP = "(?:\\s*(?:[–—\\u2212\\u2015-]|--|to)\\s*|\\s*,\\s*(?:and\\s+|&\\s*)?|\\s+and\\s+|\\s*&\\s*)";

// The leader must start at a word boundary, so "Section 4" is a reference and
// the "sec" of "consecutive" is not. That test cannot hold for `§`: a word
// boundary sits between a word and a non-word character, and in "see §4.2"
// BOTH the space and the `§` are non-word — there is no boundary between them,
// so `\b` fails and the whole section-symbol form never matched. `§` was in
// REF_LEADER from the start and silently never fired: "§4.2", "§§4.2-4.3",
// "described in §5" and "(see §4.2)" all came back unmatched and uncoloured,
// while the spelled-out "Section 4.2" beside them coloured fine.
//
// `§` needs no boundary test of its own — it cannot occur inside a word the
// way "sec" can — so a plain lookahead is the whole fix.
const INTERNAL_REF = new RegExp(
  "(?:\\b|(?<=[a-z])(?=[A-Z])|(?=§))" + REF_LEADER + "\\s*~?\\s*" + REF_ITEM + "(?:" + REF_SEP + REF_ITEM + ")*",
  "g"
);

// A section sign after a statute or code name points into the LAW, not the
// paper: "47 CFR § 15.407(k)", "18 U.S.C. § 1030", "Cal. Civ. Code § 1798"
// were coloured as in-paper references (R55, an IEEE paper citing the FCC
// rules). The title number and the source's abbreviation stand right before
// the sign, on the same line or the one above.
const LEGAL_BEFORE = /(?:\d\s*(?:C\.?\s?F\.?\s?R\.?|U\.?\s?S\.?\s?C\.?)|\bCode)\s*$/;

// After a leader in the singular a bare comma ends the reference: "Of the 23 in
// Table 2, 18 are new", "in Figure 5, P" + "LAIN" (a name in faked small caps)
// painted the next number, or the name's capital, as a second table or figure
// (R73). A list there has its "and" ("Table 2, 3 and 4"), or stands whole in
// brackets ("(Eq. 2, 3)", "(Figure 5, B)").
const SINGULAR_LEADER = /^(?!§)[A-Za-z]*[A-Za-rt-z]\.?\s*~?\s*(?=[\dA-Z(])/;
const COMMA_LIST = /^([^,]*[^,\s])\s*,(?!.*(?:\band\b|&))/s;

/** Character ranges of in-paper references in a text string. */
export function findInternalRefs(text) {
  const out = [];
  for (const m of text.matchAll(INTERNAL_REF)) {
    if (m[0].startsWith("§") && LEGAL_BEFORE.test(text.slice(Math.max(0, m.index - 24), m.index))) continue;
    let end = m.index + m[0].length;
    if (SINGULAR_LEADER.test(m[0]) && !/^\s*[)\]]/.test(text.slice(end, end + 4))) end = m.index + (COMMA_LIST.exec(m[0])?.[1].length ?? m[0].length);
    out.push({ start: m.index, end });
  }
  return out;
}

/**
 * findInternalRefs over text assembled from text-layer lines joined by "\n",
 * seeing through a line-end hyphen: "Fig-\nure 6" is "Figure 6" broken over
 * two lines, and neither half is a reference on its own, so it was left
 * uncoloured. A break is closed up only between a letter and a LOWERCASE
 * letter — a hyphenated word's continuation — so "self-\nContained" and
 * "Table-\n2" stay as written. Ranges are in `text`'s own offsets and cover
 * both halves, the hyphen included.
 */
export function findInternalRefsAcrossBreaks(text) {
  let flat = "";
  const at = []; // flat offset -> text offset
  const gaps = []; // text ranges dropped between a hyphen and its word's continuation
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "-" && /[A-Za-z]/.test(text[i - 1] ?? "")) {
      // ...seeing through up to three SHORT lines between the hyphen and
      // the continuation: the scripts of a formula beside the line, which
      // the reading order lays between "Appen-" and "dix B." (R63, a
      // private paper). The break before the continuation is a soft one;
      // the intervening lines may follow hard breaks.
      // An intervening line never opens lowercase: that is the
      // continuation itself ("Algo-" / "rithm 2." was skipped as one).
      // ...unless it is ONE lowercase letter: a subscript ("p" set over its
      // "t", twice in the formula on the line above "Fig-" / "ure 1" — a
      // public paper, ICCV layout). No hyphenation leaves a single letter
      // for the next line, so that is never the continuation.
      // After a CAPITAL only the very next line counts: the hyphen of a
      // lettered section range ends in one, and the short lines after it were
      // seen through to the next paragraph's words (R73).
      const m = (/[A-Z]/.test(text[i - 1]) ? /^\n(?=[a-z])/ : /^(?:\u0000?\n(?:(?![a-z])[^\n\u0000]{0,8}|[a-z](?=\n))){0,3}\n(?=[a-z])/).exec(text.slice(i + 1));
      if (m) {
        if (m[0].length > 1) gaps.push([i + 1, i + 1 + m[0].length]);
        i += m[0].length; // drop the hyphen, the breaks and the short lines
        continue;
      }
    }
    at.push(i);
    flat += text[i];
  }
  return findInternalRefs(flat).map((r) => {
    const out = { start: at[r.start], end: at[r.end - 1] + 1 };
    const inside = gaps.filter(([a, b]) => a >= out.start && b <= out.end);
    if (inside.length) out.gaps = inside;
    return out;
  });
}

// A numeric citation bracket: a number list, optionally followed by a single
// locator into the cited work — "[9, §5.2.2.1]", "[24, Section 5.2]",
// "[26, Lemma 1]", "[58, §4.2, NOTE 2]". Only the leading number LIST is
// captured (group 1) for resolution; the locator is consumed so the whole
// bracket becomes one clickable/colored citation. The locator must begin with
// §/¶/p./pp. or a capital word so ordinary prose "[9, and ...]" is not swept up.
// `\[\s*`: a paper sets "[ 1, 2]" with a space inside the bracket (R55, a
// physics instrumentation paper); the number list is still the citation.
const NUMERIC_CITE =
  /\[\s*(\d{1,3}(?:\s*[,;–—-]\s*\d{1,3})*)(?:\s*,\s*(?:§|¶|pp?\.|[A-Z])[^\]]{0,55})?\]/g;
// A numeric citation range written across separate brackets: "[6]-[11]",
// "[6]–[11]", "[6] - [11]", "[6]--[11]".
const NUMERIC_BRACKET_RANGE =
  /\[\s*(\d{1,3})\s*\]\s*(?:[–—\u2212\u2015-]|--)\s*\[\s*(\d{1,3})(?:\s*,\s*(?:§|¶|pp?\.|[A-Z])[^\]]{0,55})?\s*\]/g;
// A page/section locator, defined ONCE and used both by the citation regex —
// which decides whether a parenthetical is a citation at all — and by the
// grouping below, which decides who the locator belongs to. They used to carry
// separate notions of the same thing, and every divergence was a defect: the
// regex accepted only digits after "p.", so "(Smith 2019, p. ix)" and
// "(Smith 2019, § 4)" matched NOTHING and produced no card at all, while the
// grouping accepted shapes the regex would never deliver.
//
// Roman numerals are lowercase-only and the prefix is case-sensitive, on
// purpose. Written case-insensitively with the numerals folded into one
// character class, "P. Dix" parses as a locator — "P." as the page mark and
// "Dix" as roman numerals — so an APA initial swallowed the citation after it.
// Front matter is paginated "p. ix", never "P. IX".
const LOC_PREFIX = "(?:pp?\\.|§{1,2}|¶)";
// Ranges count on BOTH sides of the alternation: front matter is cited
// "pp. ix-xii" as readily as "pp. 3-4", and a roman numeral without the range
// made that whole parenthetical fail to be a citation.
const LOC_NUM =
  "(?:\\d+(?:[.\\-\\u2013\\u2014]\\d+)*|[ivxlcdm]+(?:[-\\u2013\\u2014][ivxlcdm]+)*)";
const LOC_BODY = `${LOC_PREFIX}\\s*${LOC_NUM}`;
// A locator may list further pages after its mark — "pp. 12, 14" is ONE
// locator, not a locator followed by a stray number. This is the shape BOTH
// the citation grammar and the scanner must use: they diverged once before,
// and when only the scanner learned the list form, "(Smith 2019, pp. 12, 14)"
// stopped matching the grammar at all and the whole parenthetical went
// uncited. One name for one shape is the guard against repeating that.
const LOC_LIST = `${LOC_BODY}(?:\\s*,\\s*${LOC_NUM})*`;
// Compiled once, anchored, for the scanner's per-token test. It was being
// built inside the scan loop, which recompiles the same pattern for every
// token of every citation on every page.
const LOC_LIST_AT = new RegExp(`^${LOC_LIST}`);
// An undated work is a legitimate member of a citation list even though it can
// never key a card, and the list grammar has to admit one. It did not, and the
// consequence was out of all proportion: in "(Jones 2020; Smith n.d.)" the
// trailing segment matched no alternative, so the WHOLE parenthetical failed to
// be a citation and the perfectly good Jones 2020 was lost with it. A shape
// this regex does not know should cost its own segment, never its neighbours.
const UNDATED_SEG = "[^();]*?(?:n\\.\\s*d\\.|in press|forthcoming)";
// Just the parenthetical. Everything about its INTERNAL shape is the scanner's
// job now, and trying to describe that shape here was both wrong and dangerous.
//
// Wrong, because the grammar gate-kept the whole parenthetical: any segment it
// could not describe — an undated work, a roman page range, a comma page list —
// cost every citation beside it, not just itself. Each of those was reported as
// a separate defect and fixed by adding another alternative.
//
// Dangerous, because those alternatives were a star over branches that all
// began with a lazy `[^();]*?`, so a parenthetical the pattern ultimately
// REJECTS can be partitioned exponentially many ways. Measured on the shipped
// v1.2.x pattern: 122 characters took 7ms, 218 took 4.9 SECONDS, and 264 did
// not finish. The input is body text from whatever PDF the reader opens, so
// that is a hang, not a slow path. Adding an alternative made it worse, which
// is the shape of the whole problem.
//
// A bounded negated class with no nested quantifier cannot backtrack like that.
// The year test below, and the scanner's own refusal to key anything without a
// surname, are what decide whether this is a citation at all.
const AUTHOR_YEAR_CITE = /\(([^()]{2,160})\)/g;

// NARRATIVE author-year (natbib \citet): the author names are running PROSE and
// only the year is bracketed — "Church [1936]", "Vergis et al. [1986]",
// "van Emde Boas [1990]", "Benioff [1980, 1982a]", "Bennett (1973)". Neither
// pattern above can see these: NUMERIC_CITE takes 1-3-digit entry numbers (a
// 4-digit year never matches), and AUTHOR_YEAR_CITE needs the AUTHOR inside the
// parentheses. On a paper written this way nothing was linked at all (Shor
// quant-ph/9508027 — 0 citations, while its 64 references parsed fine).
//
// The name run accepts initials ("L. M. Adleman"), lowercase nobiliary
// particles ("van Emde Boas"), "et al." and "and" — but nothing else, so
// ordinary prose cannot grow into it: a lowercase word ends the run, and the
// year bracket must follow immediately.
// A name may carry its accents as separate marks — "Kujanp¨a¨a" when the PDF
// composes ä from a spacing diaeresis and the letter (R55): marks and the
// spacing accents are letters of the name.
const CITE_NAME = "\\p{Lu}[\\p{L}\\p{M}¨´ˆ˜'’-]*\\.?";
// A name compared without its accents, however the PDF composed them — a
// spacing diaeresis before the letter ("Kujanp¨a¨a"), a combining mark,
// or the precomposed letter in the bibliography (R55).
const foldName = (s) => (s || "").normalize("NFD").replace(/[\p{M}¨´ˆ˜]/gu, "");
const CITE_PARTICLE = "(?:van|von|de[nrl]?|del|della|di|da|ter|ten)";
// natbib compresses one author's years to "(2021b,c)": a bare letter after
// the comma is the previous year with that suffix (R55).
const CITE_YEARS = "(?:19|20)\\d{2}[a-z]?(?:\\s*[,;]\\s*(?:(?:19|20)\\d{2}[a-z]?|[a-z]))*";
// The name starts at a WORD start (the lookbehind): without it every
// capital in a run was a start position and the greedy name class ran to
// the run's end before the year failed, O(n²) — a span of forty thousand
// capitals, one text operator in a hostile PDF, held the viewer's thread
// for six seconds, and a few hundred thousand held it for minutes (R55
// security review). With it the same input scans in a millisecond.
// The run of further names is bounded for the same reason: over thousands of
// capitalised words with no punctuation, every word start scanned to the end.
// ...or right after an elided particle of one letter and an apostrophe
// ("d’Ascoli et al. (2021)", "l’Ecuyer (1999)"), itself at a word start:
// the only start such a name has, and the word-start rule alone lost it
// (R55 review). "xd'Aspremont (2008)" still matches nothing.
const NARRATIVE_CITE = new RegExp(
  `(?:(?<![\\p{L}\\p{M}¨´ˆ˜'’-])|(?<=(?<![\\p{L}\\p{M}])[dDlL]['’]))((?:${CITE_PARTICLE}\\s+)?${CITE_NAME}(?:\\s+(?:et\\s+al\\.?|and|&|${CITE_PARTICLE}|${CITE_NAME})){0,40})\\s*[[(](${CITE_YEARS})[\\])]`,
  "gu",
);
// Words that look like a surname but introduce a NUMBER, not an author.
const NOT_A_SURNAME = /^(Table|Figure|Fig|Section|Sec|Eq|Equation|Chapter|Appendix|Algorithm|Theorem|Lemma|Definition|Part|Step|Line|No|Vol|Ref)$/i;
// Words that open the SENTENCE a narrative citation stands in, capital and all:
// "Later van Hasselt (2010)", "In Church [1936]" took the word into the name
// and coloured it with the citation (R73). Only before a further name.
const CITE_SENTENCE_LEAD = new RegExp(
  `^(?:(?:After|Also|Although|And|As|Because|Before|Both|But|By|Earlier|Early|Finally|Following|For|From|Hence|Here|How|However|If|In|Indeed|Instead|Later|Like|More|Most|Moreover|Next|Notably|Now|Or|Per|Previously|Recently|See|Similarly|Since|So|Subsequently|That|The|Then|These|This|Though|Thus|To|Unlike|Until|Using|What|When|Where|Whereas|While|With|Work|Yet)\\s+)+(?=\\p{Lu}|${CITE_PARTICLE}\\s)`,
  "u",
);
// ...and those of them that are nobody's name, wherever they stand: a heading's
// capitals run on into the sentence under it, "3.1 Training the Model" and
// "Unlike Peters et al. (2018a)" (R73, a public paper).
const CITE_SENTENCE_INNER = /^.*\s(?:After|Although|Because|Before|Finally|Following|Hence|However|Indeed|Instead|Moreover|Notably|Previously|Recently|Similarly|Since|Subsequently|Though|Thus|Unlike|Until|Whereas|While)\s+(?=\p{Lu})/su;
// A page/section locator printed BETWEEN author-year citations, which
// AUTHOR_YEAR_CITE admits: "(Smith 2019, p. 12; Jones 2020)". It belongs to the
// citation before it, unlike every other yearless piece, which belongs to the
// citation after it.
// The number part accepts ROMAN numerals as well as arabic: front matter is
// paginated "p. ix", and leaving those out put "(Smith 2019, p. ix; Jones
// 2020)" back in exactly the failure the arabic case was fixed for — Smith's
// locator inside Jones's span, opening Jones's card. The `pp.`/`§`/`¶` prefix
// is what keeps this from matching an ordinary author token, so widening the
// digits costs nothing.
const CITE_LOCATOR = new RegExp(`^\\s*${LOC_BODY}\\s*$`);
// An undated citation — APA's "n.d.", and the "in press"/"forthcoming" forms.
// AUTHOR_YEAR_CITE needs a 4-digit year, so one of these can never key a card
// of its own; what it must NOT do is act as the author prefix of the citation
// AFTER it. "(Smith n.d.; Jones 2020)" did exactly that, inventing the key
// Smith-2020 for a work nobody cited and losing Jones-2020 altogether.
const UNDATED = /(?:\bn\.\s*d\.|\bin press|\bforthcoming)/i;
// The same markers anchored at a scan position.
const UNDATED_TOKEN = /^(?:n\.\s*d\.|in press|forthcoming)/i;
// Capitalised words that OPEN a parenthetical without being anybody's surname.
// "(See Smith 2019)" took the first capitalised word and produced the key
// "See-2019" — a reference that cannot exist, so the card never resolved.
const CITE_PREFIX = /^(?:See|Cf|Compare|Also|But|And|In|E\.g|I\.e|Viz|Following|After|Per|From|Adapted|Reproduced|Source|Data|Note|Based)$/i;

// BibTeX "alpha"-style citation keys in brackets, matching ALPHA_MARKER's
// entry labels — "[WL92]", "[SRC07, SRK10]", "[GHI+21]". Ends in exactly two
// digits (an optional disambiguator letter after) so it can't swallow an
// ordinary bracketed word or a numeric list (NUMERIC_CITE already owns those).
// ...and, since R55, a label with no year ("[P]", "[RY]"), matching the
// year-less ALPHA_MARKER; such a key colours only when an entry carries it.
const ALPHA_CITE_KEY = "[A-Z][A-Za-z]{0,6}(?:-[A-Z][A-Za-z]{0,5})?\\+?(?:\\d{2}[a-z]?| \\d{1,2})?";
const ALPHA_CITE = new RegExp(
  `\\[(${ALPHA_CITE_KEY}(?:\\s*,\\s*${ALPHA_CITE_KEY})*)(?:\\s*,\\s*(?:§|¶|pp?\\.|Section|Theorem|Lemma|Chapter|Prop)[^\\]]{0,55})?\\]`,
  "g",
);

/**
 * Find citation-like substrings in a text-layer span's text.
 *
 * `keySpans` locates the individual keys of a multi-key citation inside the
 * match — "[4, 12]" yields a span over "4" and one over "12" — so the
 * annotator can give each cited reference its own hit-target and pointing at
 * "12" opens the card for [12] rather than the citation's first card. Only
 * keys the document actually PRINTS get a span: the implied middle of a range
 * ("[6-11]") has no glyphs of its own, and the characters no key claims (the
 * brackets, the separators, a locator, an author run) stay with the citation
 * as a whole.
 *
 * @param {string} text
 * @param {{ includeIndexed?: boolean }} [options]
 * @returns Array<{start: number, end: number, keys: string[],
 *   keySpans: Array<{key: string, start: number, end: number}>,
 *   precededByIdentifier?: boolean}>
 */
export function findCitations(text, options = {}) {
  const out = [];
  for (const m of text.matchAll(NUMERIC_CITE)) {
    const precededByIdentifier = m.index > 0 && /[\p{L}\p{N}_$\]]/u.test(text[m.index - 1]);
    if (!options.includeIndexed && precededByIdentifier) continue;
    const { keys, spans } = expandNumericList(m[1], m.index + m[0].indexOf(m[1]));
    // Bibliographies number from [1]: a bracketed list containing 0 is math
    // (a vector/matrix row like "[2, 1, 0]"), not a citation.
    if (keys.includes("0")) continue;
    if (keys.length) out.push({ start: m.index, end: m.index + m[0].length, keys, keySpans: spans, precededByIdentifier });
  }
  for (const m of text.matchAll(NUMERIC_BRACKET_RANGE)) {
    const precededByIdentifier = m.index > 0 && /[\p{L}\p{N}_$\]]/u.test(text[m.index - 1]);
    if (!options.includeIndexed && precededByIdentifier) continue;
    const a = parseInt(m[1], 10);
    const b = parseInt(m[2], 10);
    if (a === 0 || b === 0 || a >= b) continue;
    const keys = [];
    for (let n = a; n <= Math.min(b, a + 25); n++) keys.push(String(n));
    // "[6]-[11]" prints exactly two numbers; they are the only two the reader
    // can point at, and the second one only when the range wasn't truncated.
    const aAt = m.index + m[0].indexOf(m[1]);
    // The second key sits inside the SECOND bracket, so it is located FROM
    // that bracket rather than by searching the match backwards. This match
    // may carry a locator, and a locator can repeat the number: in
    // "[6]-[11, p. 11]" a `lastIndexOf` lands on the page number, putting
    // [11]'s hit-target on "p. 11" instead of on the key — pointing at "[11"
    // then opened [6]'s card, which is the very defect per-key targets exist
    // to prevent (R45).
    const secondBracket = m[0].indexOf("[", m[0].indexOf("]"));
    const bAt = m.index + m[0].indexOf(m[2], secondBracket);
    const spans = [{ key: m[1], start: aAt, end: aAt + m[1].length }];
    if (keys.at(-1) === m[2]) spans.push({ key: m[2], start: bAt, end: bAt + m[2].length });
    if (keys.length) out.push({ start: m.index, end: m.index + m[0].length, keys, keySpans: spans, precededByIdentifier });
  }
  for (const m of text.matchAll(AUTHOR_YEAR_CITE)) {
    // A parenthetical with no year cannot hold an author-year citation, and
    // this is where that used to be enforced — inside the pattern, at the cost
    // above. One linear test replaces it.
    if (!YEAR.test(m[1])) continue;
    const keys = [];
    const spans = [];
    // Each separated citation is a reference of its own, and the run of text it
    // was written as is what the reader points at: "(Smith 2020; Jones 2021)"
    // hovers as two different cards, one per name.
    //
    // This SCANS the parenthetical rather than cutting it on separators and
    // repairing the cuts. The cutting approach was rewritten four times in a
    // row, each repair creating the next defect, because a separator does not
    // mean one thing: "," ends a citation in "(Smith 2019, Jones 2020)", joins
    // authors in "(Smith, Jones & Roe 2019)", introduces a year in APA's
    // "(Smith et al., 2020)", and continues a page list in "pp. 12, 14". No
    // rule over the pieces can recover what the comma meant, because the
    // pieces are what the comma destroyed. Three shapes it could never express:
    // a second year for one author "(Smith 2019, 2020)", a comma page list,
    // and a narrative prefix "(See Smith 2019)", which yielded the key
    // "See-2019" for a reference that cannot exist.
    //
    // So: walk the text once, classify each token, and let a citation end only
    // where the evidence says it does.
    const base = m.index + m[0].indexOf(m[1]);
    const inner = m[1];
    const cites = []; // { at, end, year, surname }
    let cur = null; // the citation being built
    let prev = null; // the last completed one, for a locator that trails it
    let pos = 0;
    // A citation closes at the START of whatever follows it, so the gap in
    // between would otherwise land inside its hit-target. Walk back over it: a
    // target that begins on the space before a word is one the reader can hit
    // without pointing at anything.
    const closeOn = (i) => {
      if (!cur) return;
      let e = i;
      while (e > cur.at && /\s/.test(inner[e - 1])) e--;
      cur.end = e;
      prev = cur;
      cur = null;
    };
    while (pos < inner.length) {
      const rest = inner.slice(pos);
      const ws = /^\s+/.exec(rest);
      if (ws) { pos += ws[0].length; continue; }

      // A semicolon is unambiguous: it always ends the citation.
      if (rest[0] === ";") { closeOn(pos); pos += 1; continue; }

      // A locator belongs to the citation it follows, and swallows any comma
      // list of further pages so "pp. 12, 14" stays one locator rather than
      // leaking "14" into the next citation.
      const loc = LOC_LIST_AT.exec(rest);
      if (loc) {
        // `prev` as well as `cur`, because the comma that introduced the
        // locator has usually just closed the citation it belongs to.
        const owner = cur ?? prev;
        if (owner) owner.end = pos + loc[0].length;
        pos += loc[0].length;
        continue;
      }

      const und = UNDATED_TOKEN.exec(rest);
      if (und) {
        // Cannot key a card, but it IS a citation's date slot: it closes the
        // author run so the next name starts its own citation instead of being
        // read as more of this one.
        closeOn(pos + und[0].length);
        pos += und[0].length;
        continue;
      }

      const yr = /^(?:19|20)\d{2}[a-z]?\b/.exec(rest);
      if (yr) {
        const year = yr[0];
        if (cur && !cur.year) {
          cur.year = year;
          cur.end = pos + year.length;
        } else {
          // A year with no author of its own belongs to the author before it:
          // "(Smith 2019, 2020)" cites two works by one author, and splitting
          // on the comma dropped the second entirely.
          const owner = cur ?? prev;
          if (owner?.surname) {
            const extra = { at: pos, end: pos + year.length, year, surname: owner.surname };
            cites.push(extra);
            // It becomes the citation a trailing locator belongs to: in
            // "(Smith 2019, 2020, p. 15)" the page is the 2020 work's, and
            // leaving `prev` on the 2019 entry stretched THAT one's
            // hit-target over the locator instead.
            prev = extra;
          }
        }
        pos += year.length;
        continue;
      }

      // A comma only ENDS something once the citation it belongs to is
      // complete; before that it is punctuation inside an author list.
      if (rest[0] === "," || rest[0] === "&") {
        if (cur?.year) closeOn(pos);
        pos += 1;
        continue;
      }

      const word = /^[^\s,;&]+/.exec(rest)[0];
      if (cur?.year) closeOn(pos); // a new name after a complete citation
      const bare = word.replace(/[.,]+$/, "");
      // An INITIAL is not a surname. APA prints "P. Dix, 2020", and taking the
      // first capitalised token made the key "P-2020", which resolves to
      // nothing. Initials still belong to the citation's run — they just never
      // name it.
      const isInitial = /^\p{Lu}$/u.test(bare);
      const isName = /^\p{Lu}[\p{L}\p{M}¨´ˆ˜'’-]*$/u.test(bare) && !NOT_A_SURNAME.test(bare); // marks and spacing accents: a name's own (R55)
      if (isName && !CITE_PREFIX.test(bare)) {
        if (!cur) {
          cur = { at: pos, end: pos + word.length, year: null, surname: isInitial ? null : bare };
          cites.push(cur);
        } else {
          cur.end = pos + word.length;
          if (!cur.surname && !isInitial) cur.surname = bare;
        }
      } else if (cur) {
        cur.end = pos + word.length; // a connector inside the run ("et al.")
      }
      pos += word.length;
    }
    for (const c of cites) {
      if (!c.year || !c.surname) continue;
      const key = `${c.surname}-${c.year}`;
      keys.push(key);
      spans.push({ key, start: base + c.at, end: base + c.end });
    }
    if (keys.length) out.push({ start: m.index, end: m.index + m[0].length, keys, keySpans: spans });
  }
  for (const m of text.matchAll(ALPHA_CITE)) {
    const precededByIdentifier = m.index > 0 && /[\p{L}\p{N}_$\]]/u.test(text[m.index - 1]);
    if (!options.includeIndexed && precededByIdentifier) continue;
    const keys = m[1].split(/\s*,\s*/).map((k) => k.trim()).filter(Boolean);
    const spans = [];
    let at = m.index + m[0].indexOf(m[1]);
    for (const part of m[1].split(",")) {
      const partStart = at;
      at += part.length + 1;
      const key = part.trim();
      if (!key) continue;
      const keyAt = partStart + part.indexOf(key);
      spans.push({ key, start: keyAt, end: keyAt + key.length });
    }
    if (keys.length) out.push({ start: m.index, end: m.index + m[0].length, keys, keySpans: spans, precededByIdentifier });
  }
  for (const m of text.matchAll(NARRATIVE_CITE)) {
    // The surname is the LAST multi-letter capitalized token of the run, so
    // initials are skipped ("L. M. Adleman" → Adleman) and a particle name
    // keeps its head word ("van Emde Boas" → Boas, which resolveCitation still
    // matches against the entry text).
    const surname = (m[1].match(/\p{Lu}[\p{L}'’-]{1,}/gu) ?? []).at(-1);
    if (!surname || NOT_A_SURNAME.test(surname)) continue;
    // "Benioff [1980, 1982a]" cites two papers by one author: each YEAR is the
    // part that distinguishes them, so each year is its own hit-target and the
    // name run in front stays with the citation as a whole.
    const keys = [];
    const spans = [];
    let at = m.index + m[0].lastIndexOf(m[2]);
    let lastYear = "";
    for (const part of m[2].split(/[,;]/)) {
      const partStart = at;
      at += part.length + 1;
      let y = part.trim();
      if (!y) continue;
      // "2021b, c": the bare suffix is that year's.
      if (/^[a-z]$/.test(y) && lastYear) y = lastYear + y;
      lastYear = y.slice(0, 4);
      const key = `${surname}-${y}`;
      keys.push(key);
      const yAt = partStart + part.indexOf(y);
      spans.push({ key, start: yAt, end: yAt + y.length });
    }
    const inner = CITE_SENTENCE_INNER.exec(m[1])?.[0].length ?? 0;
    const lead = inner + (CITE_SENTENCE_LEAD.exec(m[1].slice(inner))?.[0].length ?? 0);
    if (keys.length) out.push({ start: m.index + lead, end: m.index + m[0].length, keys, keySpans: spans });
  }
  out.sort((a, b) => a.start - b.start || (b.end - b.start) - (a.end - a.start));
  // Drop overlaps: the annotator wraps each range in the span's text, so two
  // ranges covering the same characters would nest and corrupt the markup.
  // Earliest (then longest) wins.
  const kept = [];
  for (const c of out) {
    const prev = kept.at(-1);
    if (prev && c.start < prev.end) {
      if (c.end - c.start > prev.end - prev.start) kept[kept.length - 1] = c;
      continue;
    }
    kept.push(c);
  }
  return kept;
}

/**
 * The keys of a numeric citation list, and where each PRINTED one sits.
 *
 * `base` is the offset of `list` within the page text, so the spans come back
 * in the same coordinates as the citation's own start/end. A range contributes
 * every key it covers but only two spans: its endpoints are the only numbers
 * the page actually shows.
 */
function expandNumericList(list, base = 0) {
  const keys = [];
  const spans = [];
  let at = base;
  for (const part of list.split(/[,;]/)) {
    const partStart = at;
    at += part.length + 1; // the separator the split consumed
    const range = /^\s*(\d{1,3})\s*(?:[–—\u2212\u2015-]|--)\s*(\d{1,3})\s*$/.exec(part);
    if (range) {
      const [a, b] = [parseInt(range[1], 10), parseInt(range[2], 10)];
      const last = Math.min(b, a + 25);
      for (let n = a; n <= last; n++) keys.push(String(n));
      if (a > last) continue;
      const aAt = partStart + part.indexOf(range[1]);
      spans.push({ key: range[1], start: aAt, end: aAt + range[1].length });
      // A truncated range ("[1-300]") never reaches the number it prints at
      // the far end, so that number is not one of the keys and must not claim
      // a hit-target of its own.
      if (last === b && range[2] !== range[1]) {
        const bAt = partStart + part.lastIndexOf(range[2]);
        spans.push({ key: range[2], start: bAt, end: bAt + range[2].length });
      }
    } else {
      const n = /^\s*(\d{1,3})\s*$/.exec(part);
      if (n) {
        keys.push(n[1]);
        const nAt = partStart + part.indexOf(n[1]);
        spans.push({ key: n[1], start: nAt, end: nAt + n[1].length });
      }
    }
  }
  return { keys, spans };
}

/** Map citation keys to entries. Returns the matched entries (may be empty). */
export function resolveCitation(keys, entries) {
  const found = [];
  for (const key of keys) {
    if (/^\d+$/.test(key)) {
      const e = entries.find((x) => x.number === parseInt(key, 10));
      if (e) found.push(e);
    } else if (entries.some((x) => x.label === key)) {
      // Alpha-style key ("WL92"): matches an ALPHA_MARKER entry's own label
      // directly — it's not a synthesized surname-year pair to split apart.
      found.push(entries.find((x) => x.label === key));
    } else {
      // Split on the LAST hyphen — a hyphenated surname ("Ben-Or-1994") would
      // otherwise yield surname "Ben", year "Or".
      const cut = key.lastIndexOf("-");
      const surname = key.slice(0, cut);
      const year = key.slice(cut + 1);
      const e =
        entries.find((x) => foldName(x.surname) === foldName(surname) && x.year === year) ||
        entries.find(
          (x) => x.year === year && foldName(x.raw.slice(0, 80)).includes(foldName(surname)),
        );
      if (e) found.push(e);
    }
  }
  return [...new Set(found)];
}
