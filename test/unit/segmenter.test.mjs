import { test } from "node:test";
import assert from "node:assert/strict";
import {
  segment,
  syllableBoundaries,
  emphasisLength,
  emphasizeParts,
} from "../../extension/viewer/typography/segmenter.mjs";

const FRACTION = { emphasisMode: "fraction" };

test("emphasizeParts leaves a list label and a statistic's variable plain (R55)", () => {
  const parts = (text) => emphasizeParts(text, FRACTION, 0, null).parts;
  const label = parts("(a) the vertices are adjacent");
  assert.deepEqual(label.slice(0, 3).map((p) => [p.text, p.bold]), [["(", false], ["a", false], [")", false]], "the a of (a) is a label");
  assert.ok(label.some((p) => p.bold), "the words after it are emphasised");
  const stat = parts("located manually (n = 617) and df = 2, p < 0.001");
  for (const v of ["n", "df", "p"]) assert.equal(stat.find((p) => p.text === v)?.bold, false, `${v} before a relation is a variable`);
  assert.equal(parts("a value and an item").find((p) => p.text === "a")?.bold, true, "the article a is still a word");
});

test("emphasizeParts: bracketed years beside names are prose, not arithmetic (R73)", () => {
  assert.ok(emphasizeParts("[1936], and Post [1936].", FRACTION, 0, null)?.parts.some((p) => p.bold), "a line of two cited years");
  assert.equal(emphasizeParts("x[1936] = 1936 + 12", FRACTION, 0, null), null, "an index stays arithmetic");
});

test("emphasizeParts: a grouped number is one quantity, and a drawn underscore's tail no word (R73)", () => {
  assert.ok(emphasizeParts(", counting 12,345,678", FRACTION, 0, null)?.parts.some((p) => p.bold));
  assert.equal(emphasizeParts("max 1,000 + 2,000 = 3,000", FRACTION, 0, null), null, "a sum stays arithmetic");
  const bold = (t) => emphasizeParts(t, FRACTION, 0, null).parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(!bold("the layers res4 x and res5 x are shared").includes("x"));
  assert.ok(bold("in 2016 a paper").includes("a"));
});

test("segment covers input exactly", () => {
  const text = "The quick brown-fox, jumps (over) 12 dogs.";
  const joined = segment(text).map((s) => s.text).join("");
  assert.equal(joined, text);
});

test("segment marks words vs punctuation", () => {
  const segs = segment("Hello, world!");
  const words = segs.filter((s) => s.isWord).map((s) => s.text);
  assert.deepEqual(words, ["Hello", "world"]);
});

test("syllableBoundaries yields cumulative syllable ends", () => {
  assert.deepEqual(syllableBoundaries("comprehension"), [3, 7, 9, 13]);
  assert.deepEqual(syllableBoundaries("reading"), [4, 6, 7]);
  assert.deepEqual(syllableBoundaries("the"), [3]);
});

test("emphasisLength dynamic (default): whole syllables up to half the word", () => {
  // "comprehension" (13, half=7): syllables end at 3,7,9,13 → 7 ("compreh")
  assert.equal(emphasisLength("comprehension"), 7);
  // "reading" (7, half=4): 4 fits exactly ("read")
  assert.equal(emphasisLength("reading"), 4);
  // short words: first syllable exceeds half → capped at half
  assert.equal(emphasisLength("the"), 2);
  assert.equal(emphasisLength("to"), 1);
  assert.equal(emphasisLength("a"), 1);
  // never more than half (rounded up), even for very long words
  assert.ok(emphasisLength("internationalization") <= 10);
});

test("emphasisLength fraction mode", () => {
  assert.equal(emphasisLength("a", FRACTION), 1);
  assert.equal(emphasisLength("to", FRACTION), 1); // round(2*0.4)=1
  assert.equal(emphasisLength("the", FRACTION), 1); // round(1.2)=1
  assert.equal(emphasisLength("word", FRACTION), 2); // round(1.6)=2
  assert.equal(emphasisLength("reading", FRACTION), 3); // round(2.8)=3
});

test("emphasisLength never bolds the whole multi-char word", () => {
  assert.equal(emphasisLength("ab", { emphasisMode: "fraction", fraction: 1 }), 1);
  assert.equal(emphasisLength("abcdef", { emphasisMode: "fraction", fraction: 1 }), 5);
  assert.equal(emphasisLength("ab"), 1);
});

test("emphasisLength syllable mode: exactly the first syllable", () => {
  assert.equal(emphasisLength("comprehension", { emphasisMode: "syllable" }), 3);
  assert.equal(emphasisLength("reading", { emphasisMode: "syllable" }), 4);
  // legacy boolean still maps to syllable mode
  assert.equal(emphasisLength("comprehension", { smartSyllable: true }), 3);
  // never the whole word
  assert.equal(emphasisLength("the", { emphasisMode: "syllable" }), 2);
});

test("URLs, DOIs, and emails are never emphasized", () => {
  const url = emphasizeParts("code at https://github.com/SyNSec-den/5GBaseChecker today");
  const urlBold = url.parts.filter((p) => p.bold).map((p) => p.text);
  assert.deepEqual(urlBold, ["co", "a", "tod"]); // code, at, today only
  const email = emphasizeParts("contact yilud@psu.edu for details");
  const emailBold = email.parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(!emailBold.some((t) => /yilud|psu|edu/.test(t)));
  const braced = emphasizeParts("authors {kjt5562, abdullah.ishtiaq, yiludong, hussain1}@psu.edu wrote this");
  const bracedBold = braced.parts.filter((p) => p.bold).map((p) => p.text);
  assert.deepEqual(bracedBold, ["aut", "wro", "th"]); // authors, wrote, this only
  const doi = emphasizeParts("the published version is available at doi.org/10.1145/3576915 online");
  assert.ok(!doi.parts.some((p) => p.bold && /doi|org/.test(p.text)));
  // round-trip safety with links present
  assert.equal(url.parts.map((p) => p.text).join(""), "code at https://github.com/SyNSec-den/5GBaseChecker today");
  // wrapped-URL continuation lines (no scheme, no spaces) are left whole
  assert.equal(emphasizeParts("com/SyNSec-den/5GBaseChecker."), null);
  assert.equal(emphasizeParts("ishtiaq@psu.edu"), null);
  assert.equal(emphasizeParts("path/v2"), null); // digit segment — URL-ish
  // ...but a slashed WORD PAIR is prose ("and/or", a wrapped
  // "input/output." continuation line), not a path fragment.
  const pair = emphasizeParts("input/output.");
  assert.ok(pair && pair.parts.some((p) => p.bold && p.text === "in"));
  const andor = emphasizeParts("and/or");
  assert.ok(andor && andor.parts.some((p) => p.bold));
});

test("non-Latin and mixed words are never emphasized", () => {
  const greek = emphasizeParts("the αβγ decay");
  assert.deepEqual(
    greek.parts.filter((p) => p.bold).map((p) => p.text),
    ["th", "dec"],
  );
  const mixed = emphasizeParts("see x2 and H2O here");
  const bolded = mixed.parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(!bolded.some((t) => /\d/.test(t)));
  assert.ok(bolded.includes("se")); // "see"
});

test("emphasizeParts splits words into bold prefix + rest", () => {
  const { parts } = emphasizeParts("reading guide", FRACTION);
  assert.deepEqual(parts, [
    { text: "rea", bold: true },
    { text: "ding", bold: false },
    { text: " ", bold: false },
    { text: "gu", bold: true },
    { text: "ide", bold: false },
  ]);
});

test("emphasizeParts round-trips text", () => {
  const text = "Attention is all you need (Vaswani et al., 2017).";
  const { parts } = emphasizeParts(text);
  assert.equal(parts.map((p) => p.text).join(""), text);
});

test("emphasizeParts skips math-heavy spans", () => {
  assert.equal(emphasizeParts("x = 3.14 * (a+b)/2"), null);
  assert.equal(emphasizeParts("∑ αi → ∞"), null);
  assert.equal(emphasizeParts("[2, 1, 0]"), null);
  assert.equal(emphasizeParts("0.0  0.2  0.4"), null);
});

test("emphasizeParts does not skip spans containing only or mostly citations", () => {
  const c1 = emphasizeParts("[25], [27]–[30], [32]–[35].");
  assert.notEqual(c1, null);
  assert.equal(c1.parts.map((p) => p.text).join(""), "[25], [27]–[30], [32]–[35].");
  assert.equal(c1.parts.some((p) => p.bold), false);

  const c2 = emphasizeParts("modeling [12], [15], [21], [23], [26], [30]–[32], [38]. Wang et");
  assert.notEqual(c2, null);
  assert.equal(c2.parts.map((p) => p.text).join(""), "modeling [12], [15], [21], [23], [26], [30]–[32], [38]. Wang et");

  const c3 = emphasizeParts("[25]");
  assert.notEqual(c3, null);
  assert.equal(c3.parts.map((p) => p.text).join(""), "[25]");
});

test("emphasizeParts saccade interval skips words across spans", () => {
  const first = emphasizeParts("one two", { saccade: 2 }, 0);
  const second = emphasizeParts("three four", { saccade: 2 }, first.wordIndex);
  const boldWords = [...first.parts, ...second.parts]
    .filter((p) => p.bold)
    .map((p) => p.text);
  assert.deepEqual(boldWords, ["on", "thr"]); // words 0 and 2
});

test("emphasizeParts: an address whose underscore the text layer lost is left whole (R55)", () => {
  // "ab_cd@example.org, efgh_ij@example.org" reached the segmenter as
  // "ab cd@example.org, efgh ij@example.org" (the underscore drawn as a rule
  // has no character), and "ab" and "efgh" were emphasised as words.
  const line = "ab cd@example.org, efgh ij@example.org, klm@lab.example.org";
  const { parts } = emphasizeParts(line, FRACTION);
  assert.equal(parts.filter((p) => p.bold).length, 0, "nothing in a contact line is a word to emphasise");
  assert.equal(parts.map((p) => p.text).join(""), line);
  // One address in prose keeps the word before it: "write to" is prose.
  const prose = "please write to bob@example.org today";
  const bold = emphasizeParts(prose, FRACTION).parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(bold.some((t) => "write".startsWith(t)), "the verb before a lone address is still emphasised");
  assert.ok(!bold.some((t) => "bob@example.org".startsWith(t)), "the address is not");
});

test("emphasizeParts leaves numbers unbolded", () => {
  const { parts } = emphasizeParts("in 2017 we");
  const bolded = parts.filter((p) => p.bold).map((p) => p.text);
  assert.deepEqual(bolded, ["i", "w"]);
});

test("ALL-CAPS words (acronyms) are never emphasized", () => {
  const { parts } = emphasizeParts("the NAS layer of AMF nodes");
  const bolded = parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(!bolded.some((t) => /^[A-Z]+$/.test(t) && t.length >= 2));
  assert.ok(bolded.includes("th")); // "the" still emphasized
  assert.ok(bolded.includes("lay")); // "layer" still emphasized
  // single-letter words and Capitalized words keep their emphasis
  const cap = emphasizeParts("Reading Guide");
  assert.ok(cap.parts.some((p) => p.bold));
});

test("the ending of a number is no word of its own (R73)", () => {
  for (const t of ["the release 7.25's notes", "the release 7.25’s notes"]) {
    const { parts } = emphasizeParts(t);
    assert.ok(!parts.some((p) => p.bold && p.text === "s"), t);
    assert.ok(parts.some((p) => p.bold && p.text.startsWith("no")), t);
  }
});

test("an acronym with a possessive or plural ending is the same label (R59)", () => {
  const { parts } = emphasizeParts("the API’s design on GPUs and the CPU's cache");
  const bolded = parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(!bolded.some((t) => /^[A-Z]{2,}/.test(t)), JSON.stringify(bolded));
  assert.ok(bolded.includes("des")); // "design" still emphasized
  // a plain word that merely starts with capitals, or a one-letter word with an s, is not an acronym
  const mixed = emphasizeParts("As the DNS-based path");
  assert.ok(mixed.parts.some((p) => p.bold && p.text === "A"));
});

test("a capital the next span continues in capitals is a label, read whole (R67)", () => {
  // Faked small caps: the full-height capital ends this span, its reduced
  // capitals open the next ("P" + "ROBE"). Read whole, the word is capitals.
  const sc = emphasizeParts("Then we ran P", {}, 0, { tail: "ROBE" });
  const bolded = sc.parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(!bolded.includes("P"), JSON.stringify(bolded));
  assert.ok(bolded.includes("Th") && bolded.includes("w")); // the prose before it keeps its emphasis
  assert.equal(sc.parts.map((p) => p.text).join(""), "Then we ran P");
  // A capital continued in lowercase is an ordinary word split by a font change.
  const word = emphasizeParts("as noted by T", {}, 0, { tail: "here" });
  assert.ok(word.parts.some((p) => p.bold && p.text === "T"));
  // With no continuation, a one-letter word and a sentence-opening capital keep theirs.
  const plain = emphasizeParts("I saw a C");
  const plainBold = plain.parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(["I", "a", "C"].every((w) => plainBold.includes(w)), JSON.stringify(plainBold));
  // A continuation only applies to the LAST word.
  const mid = emphasizeParts("A note", {}, 0, { tail: "S" });
  assert.ok(mid.parts.some((p) => p.bold && p.text === "A"));
  // ...and can only ever release: an acronym that is a label on its own stays
  // one when a kept lowercase subscript continues the span ("UE" + "i").
  for (const [text, tail, label] of [["the key of UE", "i", "UE"], ["sent by the AMF", "j", "AMF"]]) {
    const sub = emphasizeParts(text, {}, 0, { tail });
    const subBold = sub.parts.filter((p) => p.bold).map((p) => p.text);
    assert.ok(!subBold.some((t) => label.startsWith(t) && t.length >= 2) && !subBold.includes(label), JSON.stringify(subBold));
    assert.ok(sub.parts.some((p) => !p.bold && p.text === label), JSON.stringify(sub.parts));
  }
  // The mirror from the head side (R68): a possessive or plural opening the
  // span after a kept small-caps tail is that label's ending, not a word —
  // the "s" stays plain, the prose after it keeps its emphasis.
  for (const text of ["’s private key", "'s private key", "s private key"]) {
    const poss = emphasizeParts(text, {}, 0, { head: "ROBE" });
    const possBold = poss.parts.filter((p) => p.bold).map((p) => p.text);
    assert.ok(poss.parts.some((p) => !p.bold && p.text.endsWith("s")) && !possBold.includes("s"), `${text}: ${JSON.stringify(poss.parts)}`);
    assert.ok(possBold.includes("priv") && possBold.includes("ke"), `${text}: ${JSON.stringify(possBold)}`);
    assert.equal(poss.parts.map((p) => p.text).join(""), text);
    assert.equal(poss.wordIndex, 2, "the ending is not counted as a word");
  }
  // The same holds after a processed lowercase word ("user" + "’s key"): one
  // word, one bold run, sized on the span that began it.
  const own = emphasizeParts("’s key", {}, 0, { head: "user" });
  assert.deepEqual(own.parts.filter((p) => p.bold).map((p) => p.text), ["ke"]);
  // Without a join, or with a space before the first word, nothing carried
  // over: a span opening on a real word keeps its prefix.
  assert.ok(emphasizeParts("’s key").parts.some((p) => p.bold && p.text === "s"));
  assert.ok(emphasizeParts("’ some key", {}, 0, { head: "ROBE" }).parts.some((p) => p.bold && p.text === "so"));
  assert.ok(emphasizeParts("private key", {}, 0, { head: "" }).parts.some((p) => p.bold && p.text === "priv"));
});

test('emphasisMode "none" bolds nothing but keeps the text intact', () => {
  const text = "reading with a swapped font only";
  const { parts } = emphasizeParts(text, { emphasisMode: "none" });
  assert.ok(parts.every((p) => !p.bold));
  assert.equal(parts.map((p) => p.text).join(""), text);
});

test("emphasizeParts leaves a run-in lead's words plain when it shares the span with its sentence", () => {
  const text = "Sample Trace Synthesis. To widen the set further we add more.";
  const lead = "Sample Trace Synthesis.".length;
  const bold = (r) => { let o = 0; const out = []; for (const p of r.parts) { if (p.bold) out.push(o); o += p.text.length; } return out; };
  const plain = emphasizeParts(text, FRACTION);
  const led = emphasizeParts(text, FRACTION, 0, { lead });
  assert.ok(bold(plain).some((o) => o < lead));
  assert.ok(bold(led).length > 0 && bold(led).every((o) => o >= lead));
  assert.equal(led.parts.map((p) => p.text).join(""), text);
});

test("emphasizeParts leaves an operator's name in an inline formula plain", () => {
  const boldWords = (text) => { const r = emphasizeParts(text, FRACTION); const out = []; let w = ""; let b = false; for (const p of r.parts) { if (/^\s+$/.test(p.text)) { if (b) out.push(w); w = ""; b = false; } else { w += p.text; b = b || p.bold; } } if (b) out.push(w); return out.join("|"); };
  assert.ok(!/log|exp/.test(boldWords("a bound of log log n rounds and exp(x) growth")));
  // "max" and "min" only on their bracket: in prose they are words.
  assert.ok(!/ma/.test(boldWords("the unit applies f(x) = max(0, x) here")));
  assert.ok(/ma/.test(boldWords("the max of these")));
  assert.ok(/log/.test(boldWords("we keep a log of every event")));
  assert.ok(/rank/.test(boldWords("we rank the candidates by score")));
});

test("emphasizeParts: an operator's name before its argument stays plain, elsewhere it is a word (R73)", () => {
  const bold = (join) => emphasizeParts("the sets are small, with diam", FRACTION, 0, join).parts.filter((p) => p.bold).map((p) => p.text);
  assert.ok(!bold({ operator: true }).some((b) => "diam".startsWith(b)));
  assert.ok(bold({ operator: true }).length >= 3, "the words before it keep theirs");
  assert.ok(bold(null).some((b) => "diam".startsWith(b)));
});
