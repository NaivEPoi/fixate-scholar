// Pure word segmentation + emphasis-point computation. No DOM, no Chrome APIs,
// so it runs under `node --test` as-is.
//
// The emphasis length is a user-configurable fraction of the word (default 0.4),
// optionally capped at the end of the first syllable ("smart mode"). It is NOT
// the fixed fractional table associated with the patented method — see TRADEMARKS.md.

import { findCitations, findInternalRefs } from "../references/parser.mjs";

const WORD_SEGMENTER = new Intl.Segmenter("en", { granularity: "word" });

const VOWELS = /[aeiouyàâäéèêëîïôöùûüAEIOUY]/;

// TeX composes an accented letter from two glyphs, and a PDF text layer keeps
// them apart: "naïve" arrives as "na" + "¨" + "ıve" (dotless i), "Martín" as
// "Mart" + "´" + "ın". These are the accent glyphs, spacing and combining.
const ACCENTS = "\u00a8\u00b4\u0060\u00af\u00b8\u02c6\u02c7\u02d8\u02d9\u02da\u02db\u02dc\u02dd\u0300-\u036f";
const ACCENT_ONLY = new RegExp(`^[${ACCENTS}]+$`);
// Typographic ligatures: ONE character in the text layer, two or three letters
// on the page. pdfTeX and friends emit these codepoints for the f-ligatures, so
// "efficient" can arrive as "eﬃcient" - 7 characters for 9 letters.
//
// They live in Alphabetic Presentation Forms, outside the Latin range below, so
// until R25 every word carrying one failed PLAIN_WORD and was left with NO
// emphasis at all: measured at 62 of 63 such words on one public paper, against
// 2259/2262 for words without one. Whether a document is affected is purely a
// matter of how its producer encoded the ligature, which is why this was
// invisible on the arXiv/USENIX papers and plain on the Computer Modern one.
const LIGATURES = {
  "\ufb00": "ff",
  "\ufb01": "fi",
  "\ufb02": "fl",
  "\ufb03": "ffi",
  "\ufb04": "ffl",
  "\ufb05": "st",
  "\ufb06": "st",
};
const LIGATURE_RANGE = "\ufb00-\ufb06";
const expandLigatures = (word) =>
  word.replace(new RegExp(`[${LIGATURE_RANGE}]`, "g"), (c) => LIGATURES[c]);

/**
 * Convert a prefix length measured in LETTERS into a count of CHARACTERS of
 * `word` - the two differ exactly when a ligature is involved.
 *
 * A ligature that straddles the boundary is taken whole: it is a single glyph,
 * so there is no way to emphasize half of it, and including it keeps the prefix
 * at least as long as asked rather than silently shorter.
 */
function charsForLetters(word, letters) {
  let chars = 0;
  let seen = 0;
  for (const ch of word) {
    if (seen >= letters) break;
    const width = LIGATURES[ch]?.length ?? 1;
    // A ligature straddling the target: take it only if that lands NEARER the
    // asked-for length than stopping short does. Always taking it emphasized
    // four letters of "oﬃce" where "office" gets two.
    if (
      seen + width > letters &&
      chars > 0 &&
      seen + width - letters > letters - seen
    ) {
      break;
    }
    seen += width;
    chars++;
  }
  return Math.max(1, chars);
}

// A plain Latin word, accent glyphs and ligatures included. It must still
// carry a real letter, so a stray accent run on its own is never emphasized.
const PLAIN_WORD = new RegExp(
  `^[A-Za-zÀ-\u024f'\u2019\\-${LIGATURE_RANGE}${ACCENTS}]+$`,
);

function stripCitationsAndRefs(text) {
  const ranges = [...findCitations(text), ...findInternalRefs(text)];
  if (!ranges.length) return text;
  const chars = text.split("");
  for (const r of ranges) {
    const end = Math.min(r.end, chars.length);
    for (let i = Math.max(0, r.start); i < end; i++) {
      chars[i] = " ";
    }
  }
  return chars.join("");
}

// Spans dominated by digits and operators (equations, axis labels) are left
// alone — bolding fragments of math reads as noise. Ordinary prose containing
// a year or page number must still pass. Citations (e.g. "[25]", "[27]–[30]")
// and in-paper references are stripped first so their digits are not miscounted
// as math characters.
// ...and a sentence's tail LISTING equation references — "in (3), (4),
// (7), and (8)." — is prose: its parenthesised numbers are references, not
// arithmetic, and a function word between them says so. Only with such a
// word (lowercase, whole) are the "(12)" groups set aside, and only free-
// standing ones: "x(1)" is a function applied, and stays counted (R64, a
// private paper).
const FUNCTION_WORD_LC = /(?<!\p{L})(?:the|of|and|or|to|in|is|are|for|with|by|as|on|at|from|that|see)(?!\p{L})/u;
// ...and years in brackets after the authors' names, "[1936], and Post [1936]."
// (R73): the first of them has its name on the line above.
const YEAR_REF = /(?<![\p{L}\d)\]])\[(?:1[89]|20)\d\d[a-z]?(?:,\s*(?:1[89]|20)\d\d[a-z]?)*\]/gu;
// ...and a quantity written with its thousands apart, ", <word> 1,234,567"
// (R73, a private paper): one number, not eight signs, beside a word.
const GROUPED = /(?<![\p{L}\d.,])\d{1,3}(?:,\d{3})+(?![\d,]*\d|\p{L})/gu;
const EQ_REF = /(?<![\p{L}\d)\]])\(\d{1,3}[a-z]?\)/gu;
const MATHY = (text) => {
  let clean = stripCitationsAndRefs(text);
  if (FUNCTION_WORD_LC.test(clean)) clean = clean.replace(EQ_REF, " ").replace(YEAR_REF, " ");
  if (/(?<!\p{L})\p{Ll}{4,}(?!\p{L})/u.test(clean) && !/[=+*/^<>|\\∑∏∫√±×÷≤≥≈≠]/.test(clean)) clean = clean.replace(GROUPED, "0");
  const letters = (clean.match(/\p{L}/gu) || []).length;
  const mathChars = (clean.match(/[\d=+*/^<>|\\∑∏∫√∞±×÷∈∉∀∃≤≥≈≠⊂⊃∪∩→←↔]/gu) || []).length;
  return mathChars > letters;
};

/**
 * Split text into segments, marking which are emphasizable words.
 * Returns [{text, isWord}] covering the input exactly (concatenation-safe).
 */
export function segment(text) {
  const raw = [];
  for (const s of WORD_SEGMENTER.segment(text)) {
    raw.push({ text: s.segment, isWord: s.isWordLike === true });
  }
  // Weld a split accented letter back together. Without this the segmenter
  // reports "na", "¨" and "ıve" as three tokens, and the emphasis pass bolds
  // a prefix of each — "naïve" rendered with two bold runs inside one word.
  // Concatenation-safety is preserved: only the token boundaries move.
  const out = [];
  let openAccent = false;
  for (const seg of raw) {
    const prev = out.at(-1);
    if (prev?.isWord && ACCENT_ONLY.test(seg.text)) {
      prev.text += seg.text;
      openAccent = true;
      continue;
    }
    if (openAccent && prev?.isWord && seg.isWord) {
      prev.text += seg.text;
      openAccent = false;
      continue;
    }
    openAccent = false;
    out.push({ text: seg.text, isWord: seg.isWord });
  }
  return out;
}

/**
 * Cumulative syllable end positions, by a naive but stable heuristic: each
 * syllable is consonants + a vowel cluster + at most one trailing consonant.
 */
export function syllableBoundaries(word) {
  const ends = [];
  let i = 0;
  while (i < word.length) {
    let j = i;
    while (j < word.length && !VOWELS.test(word[j])) j++;
    while (j < word.length && VOWELS.test(word[j])) j++;
    if (j < word.length && !VOWELS.test(word[j])) j++;
    if (j === i) break; // no progress (shouldn't happen) — bail out
    ends.push(j);
    i = j;
  }
  return ends;
}

/**
 * Number of leading characters to embolden for `word`, by emphasis mode:
 *  - "dynamic" (default): whole syllables, as many as fit in half the word
 *    (rounded up) — longer words get several syllables, never more than half.
 *  - "syllable": exactly the first syllable.
 *  - "fraction": `fraction` (0..1) of the word length, rounded, min 1.
 * Always at least 1 character and never the whole word.
 */
export function emphasisLength(word, opts = {}) {
  const { fraction = 0.4 } = opts;
  const mode = opts.emphasisMode ?? (opts.smartSyllable ? "syllable" : "dynamic");
  const letters = word.length;
  if (letters === 0) return 0;
  if (letters === 1) return 1;
  let n;
  if (mode === "fraction") {
    n = Math.max(1, Math.round(letters * fraction));
  } else {
    const ends = syllableBoundaries(word);
    const first = ends[0] ?? letters;
    if (mode === "syllable") {
      n = Math.max(1, first);
    } else {
      const half = Math.ceil(letters / 2);
      const fitting = ends.filter((e) => e <= half);
      n = fitting.length ? fitting.at(-1) : Math.min(first, half);
      n = Math.max(1, n);
    }
  }
  return Math.min(n, letters - 1 || 1);
}

// Character ranges that must never be emphasized: URLs, DOIs, emails —
// including brace-grouped academic address lists like {a, b.c, d}@psu.edu.
const LINKLIKE =
  /(?:https?:\/\/|www\.|doi\.org\/|ftp:\/\/)[^\s]+|\{[^{}]*\}@[^\s@]+\.[A-Za-z]{2,}|[^\s@{}]+@[^\s@]+\.[A-Za-z]{2,}/g;

function linkRanges(text) {
  const ranges = [];
  for (const m of text.matchAll(LINKLIKE)) {
    ranges.push([m.index, m.index + m[0].length]);
  }
  return ranges;
}

/**
 * Convert a text-layer string into a list of parts:
 *   {text, bold: true|false}
 * wordIndex/saccade: only every Nth word gets emphasis (saccade=1 → all).
 * Returns null when the text shouldn't be touched at all (math-heavy spans).
 * The running word counter is returned so callers can thread it across spans.
 *
 * `join` stitches a word that PDF.js split across spans (a font change inside
 * a word: TeX accent composition, an italic math letter). `join.head` is the
 * part of this span's FIRST word that already appeared at the end of the
 * previous span — it is a continuation, so it gets no emphasis of its own and
 * does not advance the word counter. `join.tail` is the part of this span's
 * LAST word that continues into the next span — the prefix is sized against
 * the whole word, not the fragment.
 */
/** Text emphasizeParts leaves whole: mathematics, or a piece of a wrapped address. */
export function leftWhole(text) {
  if (!text || MATHY(text)) return true;
  // A space-free fragment containing a path/address separator is the
  // continuation of a wrapped URL or email — leave it whole. EXCEPT the
  // slashed-word-pair prose pattern ("and/or", "read/write",
  // "input/output."): exactly two plain words around ONE slash, with
  // optional sentence punctuation, is text, not a path.
  const frag = text.trim();
  return /^\S+$/.test(frag) && /[/@]/.test(frag) &&
    !/^[A-Za-zÀ-ɏ'’-]+\/[A-Za-zÀ-ɏ'’-]+[.,;:]?$/.test(frag);
}
const MATH_OPERATOR = /^(?:log|ln|exp|sin|cos|tan|arg|argmax|argmin|max|min|sup|lim|det|dim|ker|sgn|diag|rank|poly|polylog)$/;
export function emphasizeParts(text, opts = {}, startWordIndex = 0, join = {}) {
  if (leftWhole(text)) return null;
  const { saccade = 1 } = opts;
  // Font-only mode: the span is still processed (masked + re-rendered, so a
  // bundled reading face applies), but nothing is emphasized.
  const noEmphasis = opts.emphasisMode === "none";
  const links = linkRanges(text);
  // An author block's addresses with their underscores lost: the text layer
  // carries no character for an underscore drawn as a rule, so "ab_cd@…"
  // reads "ab cd@…" and the orphaned local part was emphasised as a word
  // (R55, a private paper's contact line). With two or more addresses in
  // the span, a plain lowercase word right before an address is its lost
  // local part — in prose, "write to bob@x.org" has one address.
  if (links.length >= 2) {
    for (const r of links) {
      const m = /(?:^|[\s,;])([a-z0-9][a-z0-9.-]*) $/.exec(text.slice(0, r[0]));
      if (m) r[0] -= m[1].length + 1;
    }
  }
  const parts = [];
  let wordIndex = startWordIndex;
  let offset = 0;
  const segs = segment(text);
  // A join only applies when the fragment really is at the span's edge: a
  // leading space means the word did not carry over. An apostrophe does not:
  // the word segmenter splits a span opening "’s" into "’" and "s", so the
  // possessive of a word the previous span ended was counted as a word of its
  // own and its "s" went bold — after a processed word ("user" + "’s", a
  // second bold run in one word) and after a kept small-caps tail (a lone
  // bold "s" behind plain small caps, R68, a private paper). The engine's
  // join reads the apostrophe as a word character, so the head is there.
  // A run-in lead sharing the span with its sentence (join.lead characters):
  // a heading is not emphasised, the sentence after it is.
  const leadChars = join?.lead || 0;
  const firstWord = segs.findIndex((x) => x.isWord);
  const lastWord = segs.length - 1;
  const headJoin =
    join?.head && firstWord >= 0 && segs.slice(0, firstWord).every((x) => /^['’]+$/.test(x.text));
  const tailJoin = join?.tail && segs[lastWord]?.isWord ? join.tail : "";
  for (const [segIndex, seg] of segs.entries()) {
    const start = offset;
    offset += seg.text.length;
    // Only plain Latin words get emphasis: Greek letters, math symbols,
    // identifiers with digits, URLs/emails, etc. are kept exactly as the
    // author set them. ALL-CAPS words (acronyms — "NAS", "AMF", "USENIX")
    // are labels, not prose: a bolded prefix reads as noise, so they keep
    // their uniform weight — with a possessive or plural ending too ("API's",
    // "GPUs"), which is the same label with a suffix, not a word (R59).
    const inLink = links.some(([a, b]) => start < b && offset > a);
    // A letter that is a LABEL or a VARIABLE, not a word (R55): the "a" of a
    // list's "(a)", and the "n", "p", "df" of a statistic ("(n = 617)",
    // "p < 0.001", "df = 2") — one or two letters with a relation sign right
    // after them. Bold on the first letter of such a thing reads as noise.
    const prevText = segs[segIndex - 1]?.text ?? "";
    const after = segs.slice(segIndex + 1, segIndex + 3).map((x) => x.text).join("");
    const enumerator = seg.text.length === 1 && prevText.endsWith("(") && after.startsWith(")");
    const variable = seg.text.length <= 2 && /^\s*[=<>≤≥≠]/.test(after);
    // The tail of an identifier whose underscore is a drawn rule, and so no
    // character: "conv2_x" reads "conv2 x", and its x went bold (R73).
    // ...and the ending of a number: "7.25's" (the segmenter ends the number at its apostrophe).
    const orphan = /^[b-hj-z]$/.test(seg.text) && /[A-Za-z]\d+ $/.test(text.slice(Math.max(0, start - 12), start)) ||
      seg.text === "s" && /\d['’]$/.test(text.slice(0, start));
    // An operator's name set in the text face inside an inline formula
    // ("exp(", "log log n"): the name directly on its bracket, or doubled.
    const opName = MATH_OPERATOR.test(seg.text) &&
      (after.startsWith("(") || MATH_OPERATOR.test(segs[segIndex + 2]?.text ?? "") && /^\s$/.test(segs[segIndex + 1]?.text ?? "") ||
        MATH_OPERATOR.test(segs[segIndex - 2]?.text ?? "") && /^\s$/.test(prevText)) ||
      // ...or the span's last word, and the engine saw its argument after it.
      !!join?.operator && segs.slice(segIndex + 1).every((x) => !x.text.trim());
    // The capitals test reads the word as READ: a span's last word that the
    // next span continues (`join.tail`) is measured with that continuation.
    // A faked small-caps word is a full-height capital ending one span and
    // its reduced capitals opening the next, which the engine keeps as a
    // fragment; alone, the capital was a one-letter word and went bold in
    // front of plain small caps (R67, a public paper's system name). Read
    // whole it is all capitals, a label like any acronym. The continuation
    // can only ever RELEASE: an acronym that is a label on its own stays one
    // when a kept lowercase subscript follows it (R67's visual step, two
    // spans of a private paper — the acronym read with its index was no
    // longer capitals and went bold whole).
    const asRead = segIndex === lastWord && tailJoin ? seg.text + tailJoin : seg.text;
    const CAPITALS = /^[A-ZÀ-Þ]{2,}(?:['’]?s)?$/;
    if (
      noEmphasis ||
      !seg.isWord ||
      start < leadChars ||
      inLink ||
      !PLAIN_WORD.test(seg.text) ||
      CAPITALS.test(seg.text) || CAPITALS.test(asRead) ||
      enumerator || variable || opName || orphan
    ) {
      parts.push({ text: seg.text, bold: false });
      continue;
    }
    // Continuation of a word the previous span began: already counted there,
    // and its emphasis (if any) was applied there.
    if (headJoin && segIndex === firstWord) {
      parts.push({ text: seg.text, bold: false });
      continue;
    }
    const isTarget = saccade <= 1 || wordIndex % saccade === 0;
    wordIndex++;
    if (!isTarget) {
      parts.push({ text: seg.text, bold: false });
      continue;
    }
    const whole = segIndex === lastWord ? seg.text + tailJoin : seg.text;
    // The prefix is a fraction of the word as READ, so it is measured on the
    // letters, not the characters: a ligature is one character standing for two
    // or three, and sizing against the raw string would short the prefix on
    // every word containing one. Words without a ligature take the identical
    // path they always did - expandLigatures is a no-op on them, so no existing
    // count moves.
    const letters = expandLigatures(whole);
    let n =
      letters === whole
        ? Math.min(emphasisLength(whole, opts), seg.text.length)
        : Math.min(
            charsForLetters(whole, emphasisLength(letters, opts)),
            seg.text.length,
          );
    // Never end the prefix on an accent glyph: the accent paints over the
    // NEXT letter, which is not bolded, so a bold accent sits on a light stem.
    while (n > 1 && ACCENT_ONLY.test(seg.text[n - 1])) n--;
    if (n > 0) parts.push({ text: seg.text.slice(0, n), bold: true });
    if (n < seg.text.length) parts.push({ text: seg.text.slice(n), bold: false });
  }
  return { parts, wordIndex };
}
