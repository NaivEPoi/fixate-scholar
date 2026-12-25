# Testing FixateScholar — guide for humans and future LLMs

FixateScholar makes academic-PDF **body text** easier to read by emphasizing the
leading syllables of words ("guided reading"), rendered from PDF.js's text layer
in the document's own embedded font, with the duplicate canvas glyphs masked.
Everything that is **not** running body text (titles, headings, figures, tables,
captions, equations, code, math, front matter, the bibliography) must be left on
the canvas untouched. Citations and in-paper references get clickable/colored
affordances but no typography.

Testing therefore has two halves:
1. **Automated checks** — fast, run after every change (Section 2).
2. **Visual review** — per page, per figure/table, verify the engine processed
   exactly what it should (Sections 4–5). Resumable; logged in `REVIEW_LOG.md`.

The **implementation rules** in Section 3 are the source of truth for "should
this be processed?" — review everything against them.

---

## 0. Environment & gotchas (READ FIRST — most "it didn't work" is here)

- **Both browsers are automatable — and rendering bugs CAN be browser-specific,
  so verify fixes in BOTH.**
  - **Edge** still honours `--load-extension` + `--disable-extensions-except`
    and allows direct `/json/new?<viewerUrl>` navigation.
  - **Browser and repo paths are never hardcoded in a script.** `test/lib/env.mjs`
    resolves everything: repo locations derive from its own file position (so a
    clone works from any directory), and browser binaries are auto-detected from
    a per-platform candidate list. Override with `FX_EDGE`, `FX_CHROME`, or
    `FX_BROWSER` (or the path argument a script already accepts) — an explicit
    value always wins, even if wrong, so a typo fails loudly instead of quietly
    launching a different browser. Import `browserPath`, `extensionDir`,
    `outDir`, `profileDir` from it rather than writing a literal path.
  - **Chrome ≥149** removed the `--load-extension` CLI path, but Chrome ≥126
    exposes the CDP command `Extensions.loadUnpacked` when started with
    `--enable-unsafe-extension-debugging` (+ a throwaway `--user-data-dir`).
    Connect a WebSocket to the BROWSER target (`/json/version`
    → `webSocketDebuggerUrl`), call `Extensions.loadUnpacked {path}`, then
    navigate a tab to a `.pdf` URL and let the DNR redirect open the viewer
    (Chrome still blocks DIRECT top-level navigation to viewer.html; Edge
    permits it). `test/chrome-xray.mjs` and `test/matrix-fonts.mjs` implement
    both browsers behind `--browser=chrome|edge`.
  - **Claude-in-Chrome / chrome.debugger-based tooling CANNOT drive the
    viewer** — another extension's `chrome-extension://` pages are off-limits
    to it (no scripting, no screenshots). Use the CDP harnesses instead.
  - **Edge's extension service worker sometimes wedges on a fresh profile**
    (SW evaluate hangs, DNR redirect never fires). Fall back to navigating the
    viewer URL directly, or wipe the throwaway profile dir and relaunch.
- **Kill zombie Edge between runs:** PowerShell
  `Get-Process msedge -ErrorAction SilentlyContinue | Stop-Process -Force`.
  Leftover instances cause "extension did not load" / port conflicts. (The user
  browses in Chrome, so killing Edge is safe — but never kill the user's Chrome.)
- **Real-DPI / zoom reproduction needs a HEADFUL window on the real display.**
  `--force-device-scale-factor=N` in headless does NOT reproduce the
  canvas-vs-DirectWrite-text baseline divergence; only a real headful window at
  the OS scaling (e.g. 175% → devicePixelRatio 1.75) does. Probes that support
  `--headful` open a real Edge window for this.
- **The user sees the FIRST processing pass.** Normal scroll-into-view = one
  `textlayerrendered` → one `processPage`, no re-process. Reproduce bugs in the
  first pass; a later scroll/zoom re-process can mask a transient differently.
- **Bash tool resets cwd between calls** — always
  `cd /c/misc/Claude_Workspace/fixate-scholar && …`.
- Each probe uses a per-pid debug port to avoid collisions; temp profiles in
  `%TEMP%\fx-*`; `rmSync` cleanup is wrapped in try/catch (Edge holds a lock).
- Screenshots/JSON go to `test/out/` (gitignored).

---

## 1. After EVERY change — the quick gate

```bash
cd /c/misc/Claude_Workspace/fixate-scholar
npm test                 # naming guard + vendored-PDF.js patch check + unit tests
                         # (segmenter/parser/extractor/copytext/fileparam/ligature/
                         # matching/sources/lookupcache/popup/fontclass).
node test/papers.mjs     # 8-paper corpus smoke test. MUST be 8/8 PASS, all checks true.
```

`papers.mjs` per-paper checks (all must be `true`):
`fontOk` (no fallback faces in processed text), `headingOk`/`headingClean`
(no heading is processed), `headerOk`/`footerOk` (running head/foot untouched),
`tableOk` (table probe spans untouched), `proseOk` (known body prose IS
processed), `refsOk`/`appendixOk` (bibliography untouched, appendix processed),
`linkOk` (figure/table jump links still clickable), `colorOk`
(citations blue `rgb(11,87,208)`, in-paper refs red `rgb(185,28,28)`).

If you touched links/CSP/DNR/rendering, also run the matching probe in Section 4.

**If you touched `#classifyBlocks`, masks, or the width/baseline passes, also
run the corpus-wide sweeps** (each loops all 12 papers; kill `msedge` between
papers):
```bash
node test/diag-dividers.mjs "<paper>"   # canvas rules/underlines/frames vs masks — masked MUST be 0 on every page (add --zoom=1.8 if you touched rule detection)
node test/audit.mjs "<paper>"           # classification issue classes — keepFallback/tableLeak/capProse ≈ 0
node test/diagnose.mjs "<paper>"        # whiteout MUST be 0; watch the peek total for regressions
node test/tables.mjs "<paper>"          # NO processed span inside a rule-bounded table zone, AND the same emphasis per span at page-fit/1.0/1.8 (exit 1 on offenders or zoom flips) — run this one whenever the engine reads the canvas differently
node test/skipline.mjs "<paper>"        # unprocessed PROSE lines — only front matter/refs/headings may appear
node test/refbold.mjs "<paper>"         # NO processed span inside the bibliography (exit 1 on offenders)
```

**If you touched `parser.mjs`'s reference-body detection or the extractor, run
`refbold.mjs`** — `papers.mjs`'s `refsOk` only looks for `[18] Name …` entry
OPENERS, so continuation lines, unnumbered bibliographies and lines the box list
never received all pass it.

### 1b. The release gate's DOM checks — one render, one zoom

The release gate runs fontkeep, whyskip, eqkeep, refcolor, tables and citepoint
over every page of every corpus document. Run one at a time, each renders every
document itself, and the render is almost the whole cost. `test/allprobes.mjs`
runs all six over ONE render of each document, at ONE zoom:

| checks | render |
|---|---|
| fontkeep, whyskip, eqkeep, refcolor, tables, citepoint | `--zoom` (1.0), 1400×2000 window, sidebar hidden, `__fxDebug` on before the engine runs; each page is read once every prose span is processed or carries its skip reason; citepoint runs LAST on each page (it clicks) and stops at `--max` multi-key citations like its harness |

The checks used to be split by zoom — fontkeep/whyskip at 1.8, the rest at the
default, tables at three zooms compared span by span — because the engine's
decisions moved with the zoom (R47). The input they moved with, the canvas
rules, now comes from one fixed-resolution render of each page whatever the
zoom (the engine's `#baselineRules`, R50), so one zoom stands for all of them:
100%, the resolution that render is made at. Whether the engine really is
zoom-independent is a question for `test/tables.mjs --zooms=page-fit,1.0,1.8`,
run when the engine's canvas reads change — not a stage of every gate.
`console.mjs` (reloads, toggles reading mode) cannot share a render and stays
a separate stage.

**This runner is the release gate** (from v1.3.0, which proved it against the
standalone harnesses — R50). The standalone harnesses stay: for one check on
one document, for bisecting a gate finding, and as the reference whenever the
runner, a probe module or the settle changes (below).

- **One copy of each check.** Its page probe and verdict live in
  `test/probes/<check>.mjs` (`probe(page, opts)`, `create()`, `add()`,
  `summarize()`); the standalone harness and `allprobes.mjs` both import it, and
  each check prints exactly its harness's lines under a `--- <check> ---`
  header. Adding a check to the runner means writing that module, never copying a
  probe — `refcolor.mjs` once kept its own copy of the parser's pattern, the copy
  carried the product's bug, and the check could not see the thing it existed for.
- **No blind passes.** A check that was asked for and measured nothing FAILS. A
  page the probe cannot read (no text layer however long it waits, or the probe
  threw) is re-read, then reported `NOT MEASURED`, and the run exits **75**: no
  verdict about the product, which the corpus sweep retries rather than scores.
  The standalone harnesses used to skip such a page in silence, which is how a
  document "passed" on 9 of its 16 pages.
- **A combined run must report what the standalone runs report.** After
  changing the runner, a probe module or the settle, run both over both corpora and
  compare them document by document and line by line, with no tolerance on the
  numbers — but against MORE THAN ONE standalone run. Two standalone runs of
  identical code do not always agree: a standalone harness skips a page it
  cannot read in silence (the same paper has come back with 6 pages measured in
  one run and 0 in the next, both "PASS"), and citepoint can read a page whose
  annotation is still arriving. A combined result that matches no standalone run
  of the same code is a finding (zoom, window, settle, coverage). Two fields are
  counts of hit-target elements rather than measurements and are not compared:
  citepoint's `hitTargets` and papers.mjs's `cites`.

The gate's harnesses talk to the browser through `test/lib/cdp.mjs` (the
diagnostic probes in §4 still carry their own): each call has a deadline, a closed socket rejects every call waiting on it, and a timeout names
the expression it was waiting on. Before it, a browser that went away left a
promise pending for ever and Node exited 13 ("unsettled top-level await") with
no error at all — which a sweep then reported as a product failure.

### 1c. The public corpus, a local copy, and a sweep of it

The public corpus is listed once, in `test/lib/corpus.mjs`: the fourteen
`core` papers, four `regress` ones kept for one past defect each, and sixteen
`wide` ones of other publishers' layouts (CVPR/ICCV, ICML, ICLR, LNCS, AAAI,
IEEE Computer Society, Physical Review Letters, NAACL, NeurIPS 2020, a
whitepaper, JMLR, a mathematics article). A new public paper is one line
there.

```bash
node test/sweep.mjs                         # allprobes --all over all 34, two at a time (~6 min)
node test/sweep.mjs --set=wide --par=2      # one set
node test/sweep.mjs --filter=cvpr,jmlr --script=test/dump-page.mjs -- --page=4 --find="Figure 3"
node test/sweep.mjs --fetch                 # only download what is missing
node test/sweep-diff.mjs <sweepA> <sweepB>  # what moved between two sweeps
```

- Each PDF is downloaded ONCE into `test/out/corpus/` (git-ignored) and
  served from 127.0.0.1 under its id, with byte ranges: a run measures the
  engine, not a host's availability, and a paper's id names its logs.
- `--script=` is any harness that takes `--url=`/`--label=`; everything after
  `--` goes to it. Logs land in `test/out/sweep/<run>/<id>.log` with a
  `summary.txt`; exit 75 (no verdict) is retried once.
- **`sweep-diff.mjs` is how an engine change is read**: per page, the whyskip
  reason counts that moved, and per document every check's totals. Sweep the
  tree before the change (a `git worktree` with `extension/vendor` copied in)
  and after, and read every line of the diff — a rule meant to move one line
  shows up as that line, and whatever else it moved shows up beside it.
- **The page's own "finished".** `allprobes.mjs` no longer waits on a clock
  when the page can say it is done: the engine marks a page's text layer
  `data-fx-pass="run"` when a pass starts and `"done"` when its last batch
  resolves, and the annotation pass adds `data-fx-ann="1"` once it has run
  over a finished page (a new pass clears both). Settled is that, the page's
  canvases finished, no font loading, and the counts unchanged 300 ms later.
  Without the signal (reading mode off, an old build) it falls back to the
  old wait — counts unchanged for 2.5 s after a 1.2–2.2 s floor — and
  `--settle=legacy` forces it. The run prints how many pages settled each
  way. **After changing the engine's pass scheduling, the annotation order or
  this wait, run a few documents both ways and `sweep-diff` them: no line may
  differ.** A new harness that waits for a page should read the same two
  attributes rather than add a sleep.
- `node test/dump-page.mjs --url= --page=N [--find=<regex> --near=px]
  [--probe="<caption or heading lead>"] [--joined=<regex>] [--traces]` —
  every span of a page with its box, size and `done` or the reason it was
  left; the engine's caption/heading traces for one lead; the annotator's
  reading-order text around a match; the page's rules. Read the mechanism
  here before touching a rule.
- `node test/refparse.mjs test/out/corpus [--unresolved] [--entries]` — the
  reference parser over the whole cached corpus with no browser, in under a
  minute.
- `node test/diag-perf.mjs --url= --cold [--throttle=4]` — `--throttle`
`node test/diag-perf.mjs --url=<pdf> --cold --pages=14 --dpr=1.5 --gpu` runs headless on the machine's GPU (no window; the GL renderer is printed): GPU-backed canvases at a display's pixel ratio, the closest to a real display short of `--headful`.
  slows the renderer's CPU (CDP), a slower machine's conditions; the per-page
  batch timings are always printed, and `--trace` says how much of the
  layout tree each long task had dirty.

---

## 2. Automated test inventory

| Command | What it verifies | Pass criteria |
|---|---|---|
| `npm test` | naming guard (trademarked 2-word brand absent) + vendored-PDF.js patch check + unit tests | `Naming guard passed`, a patch check that passes N/N for however many patches `scripts/pdfjs-patches.mjs` defines, and 0 failing unit tests. (Exact counts are deliberately not written here: they were 173/173 and 6/6 in this table long after the tree had 215 tests and 9 patches, which makes a correct run look wrong.) It also NOTES a missing `extension/vendor/words` — not a failure (the reader works), but the copy reflow's hyphen repair is running on the shape rules alone |
| `node scripts/check-vendor.mjs [--fix]` | every source edit in `scripts/pdfjs-patches.mjs` is present in `extension/vendor/pdfjs`. `extension/vendor/` is git-ignored, so a tree can arrive with only SOME patches applied and every other check stays green — that is how patch 5 went missing and drag-selection regressed to "I can only select the bolded part of a word" (R24-5). `--fix` re-applies the missing ones in place, no download | `Vendored PDF.js patch check passed (N/N)`; exit 1 naming the missing markers |
| `node test/papers.mjs` | full corpus classification + color + links | 8/8 PASS |
| `node test/verify-links.mjs` | hyperref borders suppressed in fx-on, links still clickable, masks track glyphs | `ALL LINK CHECKS PASSED` |
| `node test/diagnose.mjs <paper>` | rendering fidelity: true whiteout, mask peek, font fallback, skipped paragraphs, citation alignment, selectability | whiteout 0; peek low; fontBad 0; selBad 0 |
| `node test/audit.mjs <paper>` | classification issue classes | keepFallback 0; tableLeak 0; capProse 0; skipBody ≈ 0 |

| `node test/diag-dividers.mjs <paper> [--zoom=page-fit] [--control]` | table rules / box frames / underlines / separators vs masks (canvas dark-run scan + composite whiteness). Each rule is LOCATED in the composite (the darkest band-wide row within two base-canvas px) before it is scored — above ~1.5x the capped base canvas predicts a hairline's row ~3 px off. `--control` paints a white strip over each page's first rule: every such page must then report masked ≥ 1, which proves the zeros are not blindness | `masked=0` on every page (and, with `--control`, masked ≥ 1 on every page whose first horizontal rule lies inside the captured viewport). At zooms above page-fit some residual masked counts remain on the public corpus and are identical before and after R47 — unexplained, see R47 in REVIEW_FINDINGS.md; page-fit is the gate verdict |
| `node test/chrome-xray.mjs <paper> <page> [--browser=chrome\|edge] [--preset] [--zoom=N] [--find="text"] [--idle=S] [--shotonly] [--outline]` | REAL-Chrome/Edge captures: normal + x-ray + micro-marker shots, per-span width forensics, idle drift | visual; forensic `sx≈1`, `live == item.width×scale` |
| `node test/sweep.mjs --script=test/matrix-fonts.mjs -- --page=3` | the same matrix, headless, over every public paper (`matrix-fonts.mjs --url=<pdf> --page=N [--label=]` for one document): 18 combinations a paper, about 40 s each |
| `node test/matrix-fonts.mjs <paper> <page> [--browser=…]` | every fontMode × boldWeight combo live: width residual vs PDF item widths, jams and the narrowest rendered word gap, overlaps, computed `.fx-b` style | residual ≤ ~0.2px; jams 0 and `gapMin` ≥ ~0.15em (measured on the RENDERED space, after word-spacing and `--scale-x` — the old metric read the engine's own clamp and could not fire); overlaps 0; weight/stroke ramps monotonically. **Exit 1** on any combo with jams, narrow gaps or overlaps, and on measuring no combo at all (R41 — it used to print the table and exit 0 whatever was in it) |
| `node test/tables.mjs <paper> [--pages=A-B] [--zooms=page-fit,1.0,1.8] [--dump=<file>]` | ZOOM SWEEP (R47): each zoom in a fresh tab, and every span must carry the same number of `.fx-b` runs at every zoom (`TOTAL zoom flips: 0`; a changed processed-span total alone is not a failure). The oracle renders its own page at a fixed 4 px/pt, so its zones do not move with the zoom. `--zooms=page-fit` is the old single-zoom run; `--dump` writes the per-span rows for a before/after diff of an engine change. Also: no processed text inside tables: horizontal canvas rules chained (≥3 rules, ≥70% overlap, gap ≤15% page height) bound table interiors; flags `span[data-fx-done]` centered inside | `TOTAL offenders: 0` (exit 1 otherwise). Isolated rule PAIRS (underlined run-in leads) form no zone; full-width prose lines + their paragraph continuations are exempt. The former KNOWN NOISE (UC-Scheme p17, 3 prose lines around side-by-side screenshot frames) no longer reproduces — p17 forms 52 zones and reports 0 offenders both before and after the R22 word-count change, and `skipline` reports 0 unprocessed prose lines there. Confirm any NEW flag with a capture before touching the engine |
| `node test/refbold.mjs [paper] [--url= --label=]` | no emphasis ANYWHERE in the reference list. Recomputes the bibliography's extent from the parser — heading + body lines grouped per page and COLUMN, x bounds from the 5th/95th percentile of the column's line extents — and flags every `span[data-fx-done]` whose baseline falls inside. Checks the outcome, not the box mechanism: a reference line the box list never received still falls inside its column's box | `TOTAL emphasized bibliography spans: 0` (exit 1 otherwise). A document with no bibliography prints "no bibliography found" and exits 0 — that is a SKIP, not a pass, so read the line. Per-column grouping is essential: a per-page y band reads the prose beside a mid-column References heading as bibliography (82/31/100/45/47 false hits on five papers before it was fixed) |
| `node test/skipline.mjs <paper> [--pages=A-B]` | per column, prose lines (≥4 lowercase words) with no processed/kept span — catches single skipped lines that diagnose's ≥3-line runs miss (contentStart cut, script-window bleed) | only intentional skips: title-page front matter, bibliography pages, heading wrap lines. A REPORT, not a gate — it exits 0 regardless; `whyskip.mjs` is the one that fails on an unreasoned or trailing skip |
| `node test/figures.mjs <paper> [--pages=A-B]` | no processed text inside figures: the region between a "Figure N:" caption and the nearest running-prose line above it (per column, paragraph tails absorbed) is figure interior; flags `span[data-fx-done]` centered inside | `TOTAL offenders: 0` (exit 1 otherwise). Caption-below-figure layouts only; a figure text box spanning ≥72% of the column truncates the region (sensitivity loss, not a false flag) |
| `node test/citecolor.mjs <url> [--pages=A-B]` | every [N] citation inside a processed span carries an .fx-cite-c coloring wrap (numeric citations color even when the bibliography entry did not resolve). The `<url>` arg is REQUIRED — without it the viewer opens `?file=undefined` and the run false-greens as `cites=0 colored=0` | `TOTAL cites=N colored=N` with N > 0 |
| `node test/refparse.mjs <pdf\|dir\|url> [more…] [--lines=<regex>]` | reference parsing WITHOUT a browser: runs the shipping `extractor.mjs` + `parser.mjs` under Node (the vendored pdf.js build, DOM stubbed) and prints per paper the heading, body lines, entries, and how many in-text citations resolve. Takes files, whole directories, and URLs, so a 20-paper sweep is one command and a couple of minutes. `--lines=` dumps matching extracted lines with their geometry — `debug-refs.mjs`'s view without the browser | `ZERO`/`LOW ` flags in column 1 and the trailing tally. RESOLVED is the number to read: entry count alone looks healthy on a bibliography that was truncated. It is a REPORTING tool — behavior (hit-targets, native-link reconciliation) still belongs to `citeaudit.mjs` |
| `node test/citeaudit.mjs <url|--url=...> [--pages=A-B]` | citation BEHAVIOR: per numeric citation (incl. locator forms `[9, §5.2.2.1]`), (a) no ACTIVE native link overlaps it (a click must open our card, never scroll to the bibliography), (b) a hit-target covers it, (c) every cited number resolves against `__fxRefNums`. UNRESOLVED > 0 with contiguous refCount ⇒ suspect a truncated reference-body extraction (watermark/gutter) — or a paper genuinely citing beyond its own bibliography (stub cards handle it) | `TOTAL … jumpCites=0 noHit=0`, and **exit 1** on either (R41 — it used to exit 0 whatever it measured). `unresolved` stays advisory. Takes the document POSITIONALLY *or* as `--url=`: passing `--url=` used to make the flag itself the document, so PDF.js opened its built-in sample and the audit reported cleanly on the wrong file — examining zero citation brackets is now a failure, which catches exactly that |
| `node test/citepoint.mjs <url|--url=...> [--pages=A-B] [--max=N]` | which reference the POINTER opens: for every multi-key bracket (`[4, 12]`), each printed number is clicked at its own centre and the card that opens must be that number's. The class of defect no other citation check can see — `citeaudit` reports a citation covered by a hit-target and free of an active native link, which `[4, 12]` was while the 12 opened [4] (R42) | `TOTAL … wrongTarget=0 wrongCard=0`, and **exit 1** on either. A document with citation hit-targets but no multi-key bracket says `SKIP` and passes — that is a property a paper is entitled to have; a document where NO page carried a hit-target fails, so it cannot pass blind. `--max` caps the clicks (each one fires the card's lookup) |
| `node test/scholarcache.mjs record|replay|status <pdf|url>` | the Google Scholar source, measured WITHOUT asking Scholar twice. `record` fetches one page per reference at a readers pace (headful, cookies warmed by a visit first, jittered gaps, stops at the first refusal) and saves the raw pages under `local/scholar-cache/` — git-ignored in BOTH `.gitignore` and `.git/info/exclude`, so a recorded page cannot reach the repo by editing one file, and nothing derived from them is committed. `replay` runs the shipping parse + verification over those pages with NO network, which is the Scholar rungs hit rate, repeatable and offline. `--wait=<minutes>` polls until Scholar is answering again — it refuses an address for HOURS once it has decided to | `record`: pages saved, or an honest REFUSED and a stop. `replay`: the match percentage, and for each miss the top candidates with their scores |
| `node test/cachecheck.mjs` | one lookup per reference, EVER — by counting requests, with `fetch` replaced in the page by a counter serving synthetic API payloads, so it is deterministic and needs no network. Pins: a card three lookups cost ONE request; a second page load costs ZERO (the stored cache, not the page Map); a DOI in the entry resolves in one request with no search at all; a source that answers with only near-misses falls through to the next in exactly two requests; every source failing reports as UNAVAILABLE, is not stored, and is retried on a later load; a name-plus-link entry spends none | `ALL CHECKS PASSED` (13 checks) |
| `node test/optionscheck.mjs` | the options page loads (it imports `references/lookup-cache.mjs`), the stored lookup cache writes/reads a match, a remembered miss and a never-asked query as three distinct answers, and "Clear stored lookups" empties it — with the console silent | `ALL CHECKS PASSED` |
| `node test/parsediff.mjs run <json>` (once per side) then `node test/parsediff.mjs diff <a.json> <b.json>` | regression gate for any change to `parser.mjs`: runs the shipping extractor + parser over 14 public and (with `FX_PRIVATE_DIR`) 29 private documents and records every entry's TITLE and SURNAME, not just the counts — a change that leaves entry counts identical can still move the title on a hundred entries, and the title is what the Scholar lookup is. Private documents appear as `rvNN` aliases only | the diff lists every moved entry with both values; read each one. Counts (`entries`/`cites`/`resolved`) must not move at all unless the change is meant to move them |
| `node test/keyboard.mjs [--filter=5gcverif]` | citation cards by real key presses: one named tab stop per citation and none on the PDF's own link under it, a visible ring, Enter opens the card with the focus in it, the pager keeps the focus, Escape gives it back; a mouse click leaves Space scrolling. Both lookup switches are off, nothing is sent | `KEYBOARD … PASS`, exit 1 on any row |
| `node test/citelookup.mjs <pdf|url> [more…] [--limit=N] [--from=N] [--delay=ms] [--json=path] [--quiet]` / `--replay=<json>` | reference LOOKUP coverage: per bibliography entry, what the card gets back and FROM WHICH SOURCE — MATCH (verified, with the source and the rung trail) / NO-MATCH (the sources answered, none of it is this reference) / SKIPPED (a name-plus-link entry, never looked up) / UNAVAILABLE (nothing answered). Entries come from the shipping parser under Node; the lookup runs in an extension page. Ends with the source split and which rung answered, which is what the search ORDER is tuned on. Waits `--delay` (default 3s) between lookups ON PURPOSE: the product looks a reference up when a reader CLICKS it, so a run that fires them all at once measures the services burst limits instead of our coverage | the per-paper percentages, and `UNAVAILABLE=0`. A NO-MATCH on a real paper is a defect; on a specification, a tool or a web page it is correct |
| `node test/copytext.mjs <url> [--pages=A-B]` | copying a paragraph gives a PARAGRAPH. Selects a page's whole text layer, dispatches a synthetic `ClipboardEvent` carrying its own `DataTransfer` (so no OS clipboard is involved) and reads back what the handler wrote. LOSSLESS is the check that matters: strip whitespace and hyphens from the browser's own serialization and from ours, and the two strings must be IDENTICAL — reflowing may change only whitespace and delete hyphens. Also: fewer lines out than in, no word-hyphen left at a line end that the NEXT line continues in lowercase, and every compound hyphen present in the raw text still present after. `FX_SHOW=1` prints the flowed text | `COPY TEXT: PASS` (exit 1 otherwise). A dangling hyphen before a running foot, a caption, or the page's own last line is not a defect — the word continues outside the selection, which is why the check looks at what follows |
| `node test/highlights.mjs [url] [page]` | PDF.js highlight editor works with the overlay: a text highlight is created (drag retried — synthetic drags are flaky), the fx mask sits BELOW the highlight draw layer in `.canvasWrapper` (highlights show over PROCESSED text), the highlight saves (`/Highlight`+`/QuadPoints`) and survives save+reload (so it stores with the file and mirrors onto the original text when fx toggles off), and citation hit-targets are `pointer-events:none` while editing so a selection can start over a citation | `HIGHLIGHTS: PASS` (exit 0) |
| `node test/tabsync.mjs [--url=]` | settings across tabs: three font-mode changes from one tab while another is in the background; the background tab applies nothing while hidden and exactly one change, to the final value, when shown (every change used to be queued, and a background tab replayed each intermediate state) | `PASS — applied once, when shown, to the final value`; exit 1 on a replay |
| `node test/latexdiff.mjs --dark [--zooms=…] [--shot=<png>]` | prose in dark colours (forest green, maroon) with link-blue words inside one text item and black beside it: every piece of every word is drawn in the colour of the ink under it (R70) |
| `node test/latexdiff.mjs [--zooms=1,1.5,2,3] [--debug] [--pdf-out=<file>]` | revision markup on a synthetic latexdiff-style page it builds itself (invented words; black, deleted red with a stroked strike-out, added blue with a stroked underline, colours changing inside one text item, down to the page foot; dense enough that the pass yields between idle callbacks). Page 2 is checked at each zoom and, at 100% and 150%, while the viewer scrolls mid-pass: every processed span and coloured run is the colour of the canvas ink under it, and no mask covers a strike-out or underline bar where the canvas drew it (a capped canvas squeezes its content into a box a few px short of the page; a pass that resumes after a scroll must move its recorded geometry with the page). Run it whenever colour sampling, bar cuts or mask geometry change | `latexdiff: PASS` (exit 1 on any wrong colour or covered bar point) |
| `node test/baseline.mjs [url] [--page=N] [--scales=1,1.3,1.72] [--fonts=original,literata] [--dpr=2] [--at=0.1]` | redrawn words stand on the printed baseline: one region captured with reading mode on and off, each processed span's painted baseline read from both pictures, the median per face within one CSS pixel (the browser's own rounding). Run it after any change to seating, faces or margins, with a bundled font too | `BASELINE: PASS`, exit 1 on a face that is off, 2 when nothing was measured |
| `node test/seams.mjs --url=<pdf> [--pages=3,5\|--all] [--widths=1400,1217,1063] [--verbose] [--boxes] [--shots=<dir>]` | the printed page showing through the covers: the redrawn text is hidden and each processed line searched for rows of ink with paper right above and below, at three page widths (such a row shows at some zooms only). Two more rows: `BARE`, printed letters with no cover at all under the redrawn ones (a word that looks doubled), and `TAKEN`, ink a kept sign loses under a neighbour's cover (the page is photographed without the covers too). `--boxes` prints the covers around the first, `--shots=` keeps the pictures. **Run it over both corpora (`sweep.mjs --script=test/seams.mjs`) after any change to the mask cuts; look at the picture before calling a row of a dozen pixels a defect - a kept subscript's edge can read as one.** | `PASS seams …`, exit 1 on any row, on a page that did not settle, or when no processed line was seen |
| `node test/loadmatrix.mjs [--only=<text>] [--part=1/2] [--incognito] [--verbose]` | documents that are hard to load: a local server that behaves badly in one way per row (HTML at a `.pdf` address, a sign-in redirect, a bot check, a 503 that passes, byte ranges answered with the whole file, a redirect or a dropped connection, cookie, Referer and Sec-Fetch guards, long and odd addresses), each opened as a navigation in a headless browser, and what the tab ended on. Then flows: Back after a hand-over, the same address after signing in, a long bypass entry, `SCAN.PDF#page=2` from disk, no single-tab rule left behind. `--part=` splits it over two browsers. **Run it, plain and `--incognito`, after any change to the worker's rules or to `load-recovery.mjs`.** |
| `node test/native-button.mjs [pdf-url]` | the viewer's “native” button end-to-end, clicked: navigate → intercepted → fx-bypass-once → the tab lands on the original URL ONCE: a reload and a new tab are intercepted again, and nothing is written to sync bypassUrls (a lasting bypass is the user's own Options entry). http(s) uses a one-time DNR allow rule scoped to the tab; file:// a storage.session bypass. `--full-list` first fills bypassUrls to the 8 KB sync item cap, where the old persist-on-click failed silently. `--no-file-access <file-url>` turns “Allow access to file URLs” off (a store install's default — the harness's command-line install has it on, which hid the bug): the browser then refuses every extension navigation to file:, so the button must step BACK to the native view the popup left behind the viewer, and in a context-menu tab (nothing behind) explain the setting and link to it. Run it on a file name with an apostrophe too — `encodeURIComponent` leaves `'` and the browser escapes it, which once double-encoded the parameter so the file never loaded | `PASS — native once, intercepted again, nothing saved`; with `--no-file-access`, `PASS — no file access: back to the native view, or the setting explained` |
| `node test/coldstart.mjs [--ext=<extension dir>]` | a PDF that STARTS the browser (a link in a mail): the page is asked for before the extension's rules are in place and opens natively, and the worker loads it once more. Three addresses and a file on disk that must end in the viewer, a web page that must stay one, and a PDF whose address does not show it, a known limit. The browser installs a command-line extension anew at every start and so never sends it `onStartup`; the test sends that event itself | `COLDSTART: PASS`, exit 1 on any row |
| `node test/stale-worker.mjs [pdf-url]` | the background worker the browser kept from an earlier install (R53): it installs the extension with the worker's `fx-worker` handshake removed at a lower version, then puts the current files under the running browser (a pull into an unpacked checkout; the stored worker survives a restart AND a version bump too, measured once and recorded in R53) and checks that the “native” button names the old worker instead of acting through it (one note, a second click adds none) and that the note's Reload link installs the current worker, after which the button leaves the viewer. Every other harness runs a fresh profile, which is why none of them could see this | `PASS — the old worker is named, not used; its reload installs the current one` |
| `node test/refpreview.mjs [pdf-url] [--page=N] [--expect=link\|text]` | the hover preview of an in-paper reference (R55): from `--page` on, the first page with a coloured reference, hovered at its centre; the popup must show a `.fx-preview` with a rendered clip and a page number, found through the PDF's link (`--expect=link`) or the document's text (`--expect=text`), and hide when the pointer leaves | `PASS — the reference's target previewed on hover, and hid after` |
| `node test/stylemodes.mjs [url|template] [page]` | settings surface: dynamic+bundled font bolds AND preserves italic originals; emphasisMode “none” renders zero .fx-b with spans in the bundled face; none+original leaves the page pristine. Defaults to a body page of a template when given no args | `dynOk=true fontOnlyOk=true inertOk=true`, and `italicPreserved` either `true` or `n/a`. `n/a` means the page has NO italic-faced processed spans, so that check could not run — it is not a pass. No corpus paper has an italic TEXT face, so `n/a` is the normal result |
| `node test/diag-drag.mjs <paper> [--tag=] [--trace]` | REAL mouse-drag selection (R16 guard): the drag selects something; PDF.js's `.endOfContent` stays in the `.textLayer` MID-DRAG (its pointerup reset hides the bug, so it is sampled during the drag); every fully-covered span's text is in the selection (non-bold tails not lost); the copy event carries it; emphasis uses a property `::selection` honors. `--trace` prints the selection after each mouse step | `<paper>: PASS` (exit 1 otherwise). Dispatches at INTEGER viewport coords — fractional ones do not register as a drag at all (caret placed, never extended), which mimics a product bug |
| `node test/dump-stream.mjs <paper> <page> <left\|right\|full> [filter]` | the engine's-eye line/stream geometry (debug `#classifyBlocks`) | inspection |
| `node test/edgepairs.mjs --url= --label= [--zoom=1.0] [--pages=A-B] [--rows=14] [--column-edges]` | the TARGETED visual review: only the lines where the overlay goes wrong — the prose line before and after each heading (a section's last and first line), caption, table and equation, a caption's first and last line, and every line kept for vector art — as fx-on / fx-off strips on contact sheets (`test/out/edges/<label>/sheet-NN.png` + `.txt` with each strip's words). pagepairs.mjs's settle and restore rules; picks the lines from the engine's own `__fxDebug` reasons | each strip's halves differ only by emphasis; exit 75 if a page never settled |
| `node test/shot-region2.mjs <paper> <page> [--zoom=] [--find=] [--pad=N] [--url= --label=]` | fx-on vs fx-off matched captures of one region. `--find` bands one LINE; add `--pad=150` for a paragraph-sized region — the release gate's defect list (baseline drift, jammed spacing, a span in the wrong face, a whited-out word) needs neighbours to judge against. Every CDP call is bounded at 60s and a failed capture exits 1, so a corpus loop cannot silently stall or report a capture that never happened | images should differ only by emphasis |

Every harness with a PAPERS map also accepts `--url=<any PDF URL>` (e.g. a
local file:// path) for ad-hoc documents — used to verify against private
local corpora without naming them anywhere in the repo.

Two gotchas when sweeping a local corpus:

- A `file://` URL needs the extension's "Allow access to file URLs" toggle,
  which a freshly-created automation profile does NOT have. Serving the
  documents over `http://127.0.0.1` avoids the toggle entirely.
- Anything derived from a filename can leak it — `diag-drag.mjs` names its
  screenshot after the paper, so pass a neutral `--label=`. Serving the corpus
  under positional aliases keeps real names out of URLs and output alike.

Paper templates (the `<paper>` arg) — **five templates**, identified from the
PDFs themselves (page box, body size, leading, column extents, embedded fonts,
publisher boilerplate, heading style). Several are represented by more than one
paper: the parenthesized part of a label is that paper's COVERAGE VARIANT, not
another template. `FILTER` is a substring match, so `"USENIX"` runs all three
USENIX papers and `"IEEE"` both IEEE modes.

| Template | Variant | Identified by | Was |
|---|---|---|---|
| USENIX | `"USENIX (baseline)"` | 612x792, 10pt/12, cols 54–296 + 318–560, Nimbus Roman + Sans, `1 Introduction` heads; proceedings cover page | Two-column A |
| USENIX | `"USENIX (code + algorithms)"` | identical layout; LMMono code, algorithm listings, dense tables, appendix — the workhorse most probes default to | Two-column B |
| USENIX | `"USENIX (no cover page)"` | identical layout; front matter starts on page 1 | Two-column C |
| ACM acmart | `"ACM acmart (full)"` | 9pt/11, Linux Libertine/Biolinum, ACM Reference Format, CCS Concepts, ISBN/DOI | Two-column D |
| ACM acmart | `"ACM acmart (short)"` | identical layout, 6-page short paper | Two-column E |
| IEEE (IEEEtran) | `"IEEE conference (stamped)"` | cols 49–300 + 312–563, `Abstract—`, `Index Terms—`, `I. INTRODUCTION`, no running head; stamp overlay | Two-column F |
| IEEE (IEEEtran) | `"IEEE journal"` | same class in journal mode: `Member, IEEE` byline, running head with page number | arXiv (2502.04915) |
| NeurIPS | `"NeurIPS"` | own style file: single column Times, block 108–506, 10pt/11, NeurIPS footer | arXiv (1706.03762) |
| LaTeX article | `"LaTeX article (CM)"` | plain single column Computer Modern, block 116–496, running heads, no publisher boilerplate | (new in R19) |

Two papers of one template are kept when their CONTENT differs (code/algorithms,
cover page, paper length) — the rules key on structure, so content is what
actually varies the coverage. Hosting is NOT a template either: the last three
are arXiv preprints, each typeset in one of the above (their arXiv side stamp is
a separate hazard, covered either way). Plus `"5GCVerif"`, `"5GShield"`,
`"AFC-Diss"`, `"ACL"`, `"UC-Scheme"` (the `PAPERS` map at the top of each probe;
all but the arXiv ones are on yilud.me — enumerate new ones via
`https://yilud.me/sitemap.xml`).

Note the old `"arXiv"` key meant DIFFERENT papers in different harnesses
(2502.04915 in some, 1706.03762 in others) — a second reason it was a poor
label; the two names above split them. Findings entries written before this
rename use the old letter labels; the "Was" column is the mapping.

Classification debug: set `globalThis.__fxDebug = true` in the page BEFORE
processing → every skipped span gets `data-fx-why`, and the engine records
`globalThis.__fxBlkStats` (block-table triggers), `__fxAligned` (aligned-table
runs: seed/band/rows), and `__fxOverlap` (every overlap pair the hidden-text
resolver judged: `{page, a, b, fa, fb, ra, rb}` where `fa`/`fb` are the
ink-fit internals `{score, core, edges, edgeMin, pen, fc, lc, n, lr}` —
`lr: true` means the pair was judged from a capped-resolution canvas and the
page is marked for a re-process when its detail render lands).

---

## 3. Implementation rules — the source of truth for review

### PROCESS (emphasize: bold leading syllables, show text-layer span in the
embedded font at original size, mask the canvas duplicate):
- Running **body text / prose paragraphs** at the dominant body font size.
- **In-text references that open prose** ("Figure 5 shows…", "Table 8 lists…",
  "Algorithm 1 in Appendix A.") — these are sentences, not captions (`REF_PROSE`).
- **Appendix prose** after the bibliography region.
- Dense **prose lists** (bulleted/numbered) — ≥4 lowercase words/line.
- A body paragraph with a **run-in heading** ("Minimizing duplicate states. We…")
  → process the body, skip only the leading bold/heading run.

### DO NOT PROCESS (leave on the canvas, original font, no mask):
- **Paper title, authors, affiliations, emails** — all front matter before the
  Abstract heading.
- **Section / subsection headings** — numbered ("3.1 …", "IV. …", "9.2.3 …"),
  label-led, bold, or larger-than-body; in any font (incl. italic/regular IEEE).
- **Figure/table captions** ("Figure N:", "Table N.", "Algorithm N …") plus their
  multi-line continuation, AND the figure/table body in the block above.
- **Table cells** — rows with ≥3 wide column gaps (but NOT justified prose, which
  is spared by the ≥4-lowercase-words-per-line rule).
- **Figure labels, axis labels, displayed equations.**
- **Figure-size text** — any span below 0.7 of the document's body height
  (`SMALL_TEXT`): a vector figure's labels, a plot's axes, the code or the
  annotated panel inside a figure. The smallest prose convention (footnotes,
  table notes) sits at 0.75–0.8 of body; below 0.7 both corpora carried only
  figure material (`test/diag-sizes.mjs`).
- **The rest of a word the block pass kept.** PDF.js splits a word at every
  font change (TeX composes an accented letter from two glyphs); a piece joined
  to a piece kept as a heading, run-in lead or table cell is kept with it.
- **A line with vector art drawn on it** — a circled step number (①) or a
  boxed label drawn as a path, a coloured highlight behind a phrase. The text
  layer has only the digit or letter; masking the span erased the art. Read from
  the operator list (`vector-art.mjs`): painted, clipped paths up to 2.5 line
  heights tall; rules, clip-only paths, white fills and annotations excluded.
- **Pseudocode / algorithm listings** (line-number/`Require:`/keyword leads).
- **Math / symbol / monospace / small-caps / bold-display fonts**; any span with
  no Latin letter (subscripts, operators, bracketed numbers, version strings);
  any single-character span. These stay on the canvas in the document's own face.
- **Sub/superscripts of math symbols** — Latin-letter fragments like the
  "out"/"in"/"dev" under γ/S/M: any span BOTH well below body size
  (`height < dominant×0.8`) AND ≤4 trimmed characters. The whole math cluster
  stays on the canvas (processing a fragment ghosts it off its glyph and its
  mask nicks the parent symbol). Footnote/appendix small text is unaffected —
  its spans are full words/lines.
- **Tables with prose-like cells** (aligned-gap detection): cell boundaries keep
  a common gap INTERVAL across ≥3 rows (running intersection — cells fill to
  different widths); justified prose stretches spaces at VARYING positions and
  never forms such a band. Wrapped cell lines / full cells extend a run at most
  2 rows past the last strong row; on two-column pages the gutter gap is never
  a band and skips are segment-bounded at the gutter.
- **Rows of a ruled table** — any line centred between ≥3 chained horizontal
  rules. A wordy full-width line there stays processed as prose between two
  framed blocks, unless a vertical rule runs through its middle: that is a
  row of cells. Solid rules only — a dashed vertical border is missed (the
  horizontal rule scan has the same limit).
- **Bibliography / references region** (appendices after it ARE processed).
- **Running headers/footers, page numbers, left/right margins, arXiv watermarks.**
- **Off-size text** (smaller or larger than body) with little prose (footnotes,
  sub/superscript rows).

### ANNOTATE (overlay affordance, NOT typography):
- **Citations** `[N]` / `(Author Year)` → text colored strong **blue**
  (`#0b57d0`); the WHOLE `[N]` (brackets + number) is one clickable hit-target
  that opens the reference card; the PDF's native scroll-to-bibliography link is
  neutralized (its wrapping `section.linkAnnotation` gets `pointer-events:none`).
- **In-paper references** "Figure 3", "Table 9", "Section 5", "Eq. 2" → colored
  strong **red** (`#b91c1c`); the native in-document jump link is PRESERVED.
  NOT inside a citation: a locator ("[9, §5.2]", "[24, Section 3]") points into
  the CITED work and stays the citation's blue. Matched across a line-end
  hyphen ("Fig-" / "ure 3") and in a span with no word ("(§3.5),"). Coloured
  WHOLE OR NOT AT ALL, in processed text only: a reference running into a
  piece that stays on the canvas is cut back to its longest leading part that
  is itself a complete reference ("Lemma 4, M" colours "Lemma 4"); if no such
  part exists ("§ 2" with its "§" in the symbol font, "Listing 2" with its
  number on the canvas) it is left uncoloured rather than half red.

### RENDER QUALITY (verify visually + with probes):
- Overlay glyphs sit on the **baseline the PDF states**: the margin takes a span
  from its text item's own baseline to where the browser draws the rendered face
  at that size (`#seatFaces` lays the face out once per size: the browser rounds
  its ascent to whole pixels, so one ratio does not serve every zoom). Processed
  words must sit in the SAME ROW as kept neighbours (inline math, mono
  identifiers): `test/baseline.mjs`.
- **Width targets come from the PDF, never the DOM**: the width correction aims
  at `item.width × viewport.scale`. The pristine DOM rect is NOT trustworthy —
  in Chrome the text layer can lay out before the embedded FontFace is usable,
  so PDF.js bakes a stale `--scale-x` measured against the css fallback.
- **Word-spacing may stretch but must never fuse words**: positive per-space
  correction up to 0.45×h (justification surplus); negative capped at −0.1×h —
  beyond that, `--scale-x` absorbs the shrink (2–3% narrower glyphs are
  invisible; missing spaces are not).
- **Per-span masks** cover each redrawn glyph + ink overshoot, never white out a
  skipped neighbour (clamp around "obstacles" — including canvas LINE-ART:
  rules, box frames, underlines found by scanning the painted canvas);
  duplicate text-layer spans of skipped content are left on canvas.
- **Emphasis weight must be visible at every slider stop in every font mode**:
  bundled faces ship only 400+700, so the ramp is nearest-real-face + hairline
  stroke (500/600 = 400-face + stroke; 700 = true bold; 800/900 = 700-face +
  stroke). Verify with `matrix-fonts.mjs` (computed `.fx-b` style per combo).
- **Selection** shows a native translucent-blue highlight; **copy** works.
- **No fallback fonts** in processed/kept text (math/special render in the
  original face on the canvas).
- **Stable when idle / zoomed / backgrounded**: must NOT drift after the PDF.js
  30 s idle cleanup (fonts are KEPT: `pdfDocument.cleanup` is wrapped to pass
  `keepLoadedFonts=true` — eviction fires NO font event, so a drift would
  persist silently), on window switch, or on zoom/DPI change.

---

## 4. Targeted diagnostic probes (run the one matching your change)

All write to `test/out/`. Add `--headful` (where supported) for real-DPI.

- **Classification** (did we process the right blocks?):
  `node test/audit.mjs <paper>` → keepFallback / tableLeak / capProse / skipPara /
  skipBody (each should be ~0; skipBody and capProse print `data-fx-why` reasons).
  skipPara excludes the bibliography pages AND front matter (the author block
  above the Abstract is skipped by design — counted, it failed every paper with a
  3-line author block).
  Per-page deep dive: `node test/probe.mjs <paper> <page> <query> [--shot]`.
- **A span whose decision changes with the zoom** (a `tables.mjs --zooms` flip):
  `node test/diag-zones.mjs --url=<pdf> --page=N --find="text" [--zooms=page-fit,1.0,1.8] [--all] [--probe=x,y0,y1]`
  prints, per zoom and in page units, the canvas rules the engine used (and
  whether they came from its baseline render or the live canvas), which of them
  another zoom did not find, the zone lines the prose exemption judged, and
  what overlaps the span. `--probe` dumps the base canvas's ink down one column
  — how a light-grey frame read as a rule at one resolution and not another.
- **How small is the processed text?** `node test/diag-sizes.mjs --url=<pdf> [--below=0.7]`
  — processed characters by height / body height, and every processed span
  below `--below`. What the engine's figure-text cut (`SMALL_TEXT`) was chosen from.
- **Author-year citations that resolve** (R46's widened grammar):
  `node test/diag-authoryear.mjs --url=<pdf> [--list]` — every annotated
  author-year citation, SUSPECT where its words are mostly lowercase prose.
- **A page with NO emphasis at all** (`data-fx-why="table-aligned"` over body
  prose): `node test/diag-aligned.mjs --url=<pdf> --page=N` prints every run the
  aligned-gap table rule seeded on that page — its band, its row count, and the
  page's column model. Read the band first: one that straddles the page centre
  means the run IS the gutter and the gutter guard was off (the R41 defect,
  where a full-width table made `twoColumn` false and the guard switched itself
  off with it); one inside a column means a real table's run walked out of it.
- **Bibliography emphasis**: `node test/refbold.mjs <paper> [--url=]` → 0
  **emphasized** spans inside the reference list, per page and column. It counts
  spans that actually carry an emphasis run, not spans the engine merely walked:
  a processed span with zero runs renders identically to an untouched one, and
  counting it failed one paper on every sweep over something invisible. Those are
  still reported (`processedNoEmphasis=N`), just not fatal.
- **No emphasis inside a displayed equation**: `node test/eqkeep.mjs --url=<pdf>
  --all` → 0 violations, and **exit 1** otherwise. Keys on the typesetting
  convention rather than on the engine's own rule, deliberately: a row carrying
  a trailing equation number hard against the column's right edge, with no
  running prose, is a numbered displayed equation and nothing on it may be
  processed. Asking the question the way the engine asks it could only ever
  agree with it. `fontkeep` cannot see this class — LaTeX sets `\exp`, `\cos`,
  `\min` in upright ROMAN, the body face, so the emphasized token is not in a
  math face and `whyskip` is clean too because nothing was wrongly skipped
  (R44). Does NOT fail on zero rows examined: many papers number no equations,
  and inapplicable is not blind — the count is printed so a sweep that examined
  nothing anywhere is visible. **A baseline is not a row.** On a two-column page
  the left column's closing line and the right column's equation number share
  one baseline, and grouping on baseline alone splices them into a pair that
  satisfies every test above — reporting correctly-emphasized body text as an
  equation violation while masking a real one elsewhere on the same page (R45).
  It now splits each baseline at the page's gutter, found as the vertical band
  near the middle that the FEWEST rows cross (rows, not occupied pixels: a
  full-width title or figure crosses the gutter and would otherwise erase it),
  and measures each segment against its own column's right edge. The 1% width
  floor is set from the public corpus — the gutter runs 3.4–3.7% of the page on
  ACM and USENIX layouts and 1.83% on the IEEE journal one, while single-column
  papers measure 0% and get no gutter at all.
- **Saving a local PDF writes back to the chosen file**: `node test/savelocal.mjs`
  -> every check ok. `showSaveFilePicker` needs transient user activation, and
  PDF.js spends it before the download manager runs (`save()` awaits
  `dispatchWillSave()` then `saveDocument()`), so the picker opened on a small
  document and threw on a large one — and the throw fell through to an ordinary
  download. The picker is therefore requested BY THE CLICK, in a capture-phase
  listener on the toolbar buttons, and the handle is remembered so the second
  save writes through silently. The picker is stubbed (a real one opens a native
  dialog); the click is a trusted CDP event through the real listener and the
  real override. Negative control: revert the overlay.mjs change and exactly two
  checks fail — "picker requested by the click itself" (picks=0) and "second
  save writes through without prompting" (picks 1 -> 2).
- **In-paper references are coloured**: `node test/refcolor.mjs --url=<pdf>
  [--pages=A-B]` → every in-paper reference inside a PROCESSED span carries an
  `.fx-ref-c` wrap; uncoloured ones are printed with their surrounding text.
  This harness keeps its own copy of the parser's pattern, which is the point
  (an independent criterion) and also its trap: the copy carried the same
  missing-word-boundary bug as the product, so for as long as both existed it
  could not report an uncoloured `§4.2` no matter how often it ran. **When
  `REF_LEADER` or `INTERNAL_REF` changes in `parser.mjs`, change this copy too
  and re-derive the negative control** — revert the product fix, keep the
  harness fix, and check the count actually drops (21 → 11 for R45).
  Since R55 the probe joins EVERY span of the page (kept ones included — a
  kept math span between "…proof of Theorem" and "2, for every" used to
  vanish from its view and it reported a reference the page does not
  print); a reference running through a kept span is set aside as `kept=N`
  on the page's line, not counted; a whitespace-only span is not one a
  reference runs through; and a miss names its spans (`done:`/`kept:` and
  the text) with the product's own joined text around them when the page
  was processed under `__fxDebug`, so a hard break or an interleaved line
  is visible in the log instead of guessed at.
- **A scan with an OCR layer** (R55, `ocr-layer`): the engine keeps every
  span of such a document by design, so `allprobes.mjs` and `edgepairs.mjs`
  report it as a scan and PASS — "nothing to process" is the verdict on the
  document, not a harness failure. The harnesses still refuse a document on
  which the engine processed nothing for any other reason (no verdict).
- **Kept faces stay kept**: `node test/fontkeep.mjs --url=<pdf> --all` → 0
  violations, i.e. no processed span resolves to a math, monospace, small-caps or
  bold-display face. Reads the font off each processed span and resolves it
  through `commonObjs` — the string the engine's own filter tests — so there is
  no span↔item alignment to degrade silently. It also FAILS when it resolves no
  fonts at all: a check that reads zero because it is blind is worse than no
  check, so a single-page run over a bibliography page exits 1 by design. Use
  `--all`.
- **Why was this prose skipped?**: `node test/whyskip.mjs --url=<pdf> --all` →
  every unprocessed prose span with its `data-fx-why`, then a `TOTALS:` line and
  **exit 1** on any offender. Both counts are the criterion: `trailing`
  (unreasoned prose at or below everything processed — the margin-band class,
  R35) and `unreasoned` (a span no stage recorded a reason for, printed as
  `(none)`). An unreasoned skip is a hole in the diagnostics, not a decision by
  the engine, and it is the reason that makes the next bug of that class
  findable. A run that probed no page fails too, so it cannot pass blind.
  Until R41 this script exited non-zero only on an exception — a sweep of it
  reported every document PASS while proving nothing about either number.
- **Which reference does the pointer open?**: `node test/citepoint.mjs
  --url=<pdf> [--pages=A-B] [--max=N]` → for every multi-key citation bracket
  (`[4, 12]`), each printed number is clicked at its own centre and the card
  that opens must carry THAT number. `wrongCard=0 wrongTarget=0`, and **exit
  1** otherwise; a run that examined no multi-key citation fails too. This is
  the one defect class no other citation check can see: `citeaudit` asks
  whether a citation has a hit-target and whether a native link would steal
  the click — both were clean while every key after the first opened the first
  key's paper (R42). A document that cites one work at a time has nothing to
  measure and reports `SKIP`; one where no page carried a hit-target at all
  fails, so a blind run cannot pass. Each click fires the card's lookup, so
  `--max` caps a citation-dense document (default 40).
- **Is this word really wrong?**: `node test/wordshot.mjs --url=<pdf> --page=N
  --find="word"` → what the engine did to that exact word, plus a tightly
  cropped high-zoom capture of it. Read the verdict before trusting an eye:
  `processed=false keep=true` means absent emphasis there is CORRECT, and
  `emph=0` falsifies "emphasis applied here" outright. About twenty claimed
  render defects went through this during one gate and every one turned out to be
  a downsampling artifact, by-design behaviour, or the manuscript's own typo.
  A defect that shows only at the reader's zoom — a mask's 2 px padding floor
  taking an italic letter's overhang at 100% and not at 260% (R55) — is
  captured with `--zoom=1.0 --scale=4`: the page as it is read, magnified
  four times in device pixels.
- **Baseline alignment**:
  `node test/diag-baseline.mjs <paper> <page> [--headful] [--zoom=1.25] [--dsf=1.75]`
  → `medBotErr` in the aligned range (~−2 to −3); per-span `topErr/botErr`.
  NOTE: this metric is FONT-SPECIFIC — compare within a font, or use the x-ray.
- **Baseline x-ray (visual)**:
  `node test/diag-csp.mjs <paper> --headful --zoom=1.25 --page=N --xray [--idle=33]`
  → forces overlay glyphs RED over the BLACK canvas glyphs (masks hidden); they
  must overlap. `--idle=33` sits 33 s first to catch the idle-drift regression.
- **Idle drift (the 30 s bug)**:
  `node test/diag-idle.mjs <paper> <page>` → after 33 s idle, per-span width delta
  `dW` MUST be 0 and `maskCov` stay 1.0 (was +30–46px / 0.9 before the fix).
- **Citation click**: `node test/diag-hittest.mjs <paper>` (digit's top element
  must be `a.fx-cite-hit`, not `section.linkAnnotation`); `node test/diag-click.mjs`
  (real click on the number opens the card).
- **Selection + copy**: `node test/diag-drag.mjs <paper>` (drag selects text,
  highlight visible, copy event fires with full text).
- **CSP**: `node test/diag-csp.mjs <paper>` (CSP violations must be 0).
- **DNR ids**: `node test/diag-dnr.mjs` (hammers concurrent registrations →
  0 duplicate-id errors, ids `[201,202,203]`).
- **Full Chrome/Edge harness**: `node test/diag-chrome.mjs [--edge] <paper> <page>`
  (CSP + DNR + baseline in one run).

---

## 5. Manual visual review — per page, per figure/table

Goal: confirm the engine's decisions match Section 3 on **every page** of every
paper. Use the classification-overlay capture so the engine's decision is visible
as color, then check each region.

### Capture
```bash
node test/review-capture.mjs "<paper>"     # all pages of one paper
node test/review-capture.mjs --url=<pdf> --label=<name>   # any document
# or omit the arg to capture every paper
```

**A capture must settle on the page it is photographing.** `debug-shot.mjs` and
`shot-region2.mjs` used to wait for a document-wide `.fx-b` count to cross a
threshold and then sleep a fixed interval — which says nothing about the target
page. The shutter fired mid-emphasis and a whole batch of "emphasis missing from
this paragraph" findings followed, every one of them false. Both now poll the
target page's `data-fx-done` AND `.fx-b` counts until neither changes: two
counters, because a run is painted after its span is marked done. If you write a
new capture harness, do the same, and never compare capture hashes across
commits to argue "no visual change" — three captures of ONE page at ONE commit
differed in 15.8% of pixels from sub-pixel canvas rasterisation. Identical
hashes mean something; differing ones prove nothing.

**Hide the outline sidebar.** A PDF with `/PageMode /UseOutlines` opens it, and
it keeps its layout width even when the toggle reports it closed, pushing the
right-hand column past the viewport edge. A capture that silently loses a column
is exactly how a visual gate reports "clean" on a page it only partly saw. Force
it hidden (`#sidebarContainer{display:none}`) and clip to the page's own rect.
For each page it writes to `test/out/review/<paper>/`:
- `pNN.png` — fx-on render with a **classification overlay**: processed body =
  **green** tint, skipped/left-on-canvas = **red** tint, kept math/special =
  **blue** tint. (Untinted = canvas text with no text-layer flag.)
- `pNN.json` — per-page summary: counts per category, sample texts, and the
  `data-fx-why` skip reason for each skipped block.
- `<paper>.json` — paper-level roll-up.

### Review each page against the rules
For every page, scan the overlay and flag any mismatch:
- **Green over a figure / table / caption / heading / equation / code** → BUG
  (wrongly processed). Note the page, the text, and the `data-fx-why` (should
  have been a skip reason but wasn't, or a line-pass missed it).
- **Red over a body paragraph** → BUG (wrongly skipped). Note the
  `data-fx-why` so the fix targets the right rule (e.g. `blk-table` on justified
  prose → running-prose exception; `blk-caption` on "Figure N shows…" →
  `REF_PROSE`).
- **No tint over body text that should be green** → not even a candidate (check
  size filter / front-matter cut / refs region).
- **Visual defects** on the fx-on render: fallback font (wrong typeface), glyphs
  higher/lower than neighbours (baseline drift), canvas ghosting around words
  (mask miss), citations not blue / refs not red.
- **Figures/tables specifically**: caption skipped? labels/cells on canvas? the
  figure body not bolded? a "Figure N shows…" sentence in the body IS bolded?

`node test/review-triage.mjs [paper]` ranks the captured pages by how likely
they are to hold a defect (a structural skip whose sample reads as a sentence, a
non-bibliography page with nothing processed) so the visual pass starts where the
evidence is. It is a shortlist, not a verdict, and it does not replace looking at
the pages — every flag is a question, and REVIEW_LOG.md records more than one
round where the instrument, not the product, was wrong.

Record findings in `REVIEW_LOG.md` (template there) as you go, with
`paper / page / region / expected / actual / data-fx-why / proposed fix`. Logging
per page makes the review resumable if the session ends.

### After fixes
Re-run the quick gate (Section 1) + the probe for the area you changed, then
re-capture the affected pages and confirm the overlay colors are now correct.
Never fix one paper into a regression on another — `papers.mjs` is the guard.

---

## 6. Hard-won debugging rules (read before chasing a rendering bug)

Lessons from the F1–F16 investigations. Each of these cost hours; don't re-pay.

### Interpreting the x-ray (red overlay over black canvas)
- **Black-only paragraphs in an fx x-ray = CLASSIFICATION skips, not drift.**
  The x-ray colors only `span[data-fx-done]`; an unprocessed block stays
  invisible and you see pure canvas. Dump `data-fx-why` before theorizing.
- **The NATIVE PDF.js text layer is MORE misaligned than our overlay.** Color
  ALL spans red with fx OFF for the control: mid-line red/black wiggle with
  pinned span endpoints is the native justification-distribution floor
  (canvas justifies at spaces; DOM lays out glyph advances) — invisible in
  masked reading mode, NOT a bug to chase.
- **Don't trust page-fit / low-zoom screenshots for ghosting**: PDF.js keeps a
  low-res base canvas that upscales blurry (kept mono tokens grow gap/dot
  artifacts at zoom ≈1.25 that vanish at 1.5+). Confirm at zoom ≥2, and check
  fx-on vs fx-off pixel-equality before blaming the engine.
- **Sub-pixel disagreements between measurement formulas are undecidable** —
  the ink-top predictor (regular-weight measureText) and a bold-weight
  predictor disagree by ~1px on decorative faces. Below ~1px, arbitrate with a
  high-zoom capture, not with either number.

### Harness metric traps
- **papers.mjs `bolded`/`masks` totals are SNAPSHOT numbers, not document
  totals.** They count `.fx-b`/mask nodes over whichever pages happen to be
  rendered when the summary is taken — a run that leaves 3 pages rendered
  reports ~40% more than one that leaves 2, with identical classification.
  A shifted total is NOT evidence of a regression: compare PER-PAGE counts
  (walk each page and count `span[data-fx-done]`/`.fx-b`) between code
  states before concluding anything. The rule CHECKS columns are the
  assertions; the counts are telemetry.

### DOM measurement traps
- **`data-fx-why` tags are STICKY across re-processing passes.** bodyHeight /
  refs arriving re-runs classification; `dbg` never clears old tags, so a
  why-dump can show a classification the FINAL pass never made (spans tagged
  `table-region` that the last pass processed, and vice versa). When why and
  reality disagree, trust a fresh-session probe of `data-fx-done` +
  `.fx-b` counts (see F25).
- **Pixel-sampling harnesses must sample the composite at the canvas BACKING
  scale.** Since the F20 minimum-2× devicePixelRatio override, a 2-backing-px
  rule downscales to ONE antialiased ~lum-150 CSS pixel in a scale-1
  screenshot — too light for a `<140` dark threshold and easily missed by a
  rounded sample row (99%-white false "masked"). Capture with
  `clip.scale = canvas.width / rect.width` and score the darkest pixel of a
  3-px window perpendicular to the feature (F22).
- **Rect-overlap "is it covered" checks false-flag tiny kept fragments.** A
  neighbouring word's mask may cover most of a 1–2-char sub/superscript's
  RECT while its ink stays visible (masks are clamped around kept spans at
  ink precision). Exclude ≤2-char fragments from whiteout-style checks (F22).
- **A stale PDF.js `--scale-x` makes ALL rect-based checks self-consistent and
  wrong.** When the FontFace wasn't usable at text-layer layout, PDF.js
  measures the fallback face and the pristine box still equals the canvas
  width — every getBoundingClientRect check passes while glyphs render 6%
  compressed. Expose it with HIDDEN CLONES (same font string, no transform) or
  trust only `item.width × viewport.scale`.
- **Geometry reads while `document.hidden` are stale/0** — the work loop pauses
  on hidden; keep it that way.
- **The canvas backing store always holds the original glyphs** (masks are
  DOM-side). It IS readable inside `work()` at mask-build time — that is where
  `#detectCanvasRules` and the ink checks run. It is NOT reliably
  painted at `processPage`-end for off-screen pages, and it may be CSS-stretched
  right after a zoom (guard: `canvas.height/rect.height > dpr×0.85`).
- **`pageView.canvas` is NOT always full resolution — or the only canvas.**
  PDF.js caps large canvases (maxCanvasPixels / area limits): past a
  zoom/page-size threshold the BASE canvas renders at outputScale < 1× CSS
  (0.92× observed at zoom 1.4 in a 1400×2000 window, despite the DPR-2
  override) and a separate full-res DETAIL canvas covers only the visible
  area (`pageView.detailView`, `div.querySelectorAll('canvas').length === 2`).
  Band/ink metrics that are rock-solid at 2× backing turn to noise at 0.9×
  (neighbour bleed into edge rows). Read the sharpest canvas covering the
  rect, and treat `canvas.width / boundingRect.width` ≈ 1 as a red flag in
  any pixel-reading diagnostic. A finished `renderingState` does NOT imply
  the pixels match the current layout mid-zoom — the engine now waits for
  base+detail FINISHED (capped) before its obstacle-init reads.
- **A page can be processed while it isn't visible** (font-settle refresh,
  refs/bodyHeight re-processing) — its detail canvas doesn't exist then, so
  ink decisions fall back to the capped base render. The engine marks such
  pages (`lr` in `__fxOverlap`) and re-processes ONCE on the next
  `pagerendered {isDetailView: true}`. Consequence for harnesses: a static
  probe/screenshot taken before any detail render can catch the conservative
  interim state (a few unemphasized short lines) — settle the page (scroll,
  brief wait) before judging, and don't chase per-zoom differences that a
  detail render resolves.
- **Font eviction fires NO event.** PDF.js's 30s idle cleanup deletes
  FontFaces silently; `loadingdone` only fires on RE-load. Anything that
  depends on "fonts are loaded" must either keep them loaded or gate on
  `document.fonts.ready` before measuring.
- **The same face reaches spans under different family strings** —
  `'"g_d0_f12", sans-serif'` (our swap) vs `'g_d0_f12, sans-serif'` (PDF.js).
  Key any per-family cache by the bare leading name.

### Environment traps
- **Edge auto-syncs `chrome.storage.sync` through the OS account even in fresh
  profiles** — tests pass `--disable-sync` and always SET the settings they
  need instead of assuming defaults.
- **Kill `msedge`/`chrome` between harness runs** and use per-pid debug ports;
  zombies cause "pagesCount undefined" / empty storage / silent hangs.
- **git commit -m with a multi-line message dies in PowerShell** (inner quotes
  split into pathspecs). Write the message to a file and `git commit -F`.
- **NEVER round-trip source files through PowerShell `Get-Content`/`Set-Content`**:
  Windows PowerShell 5.1 reads BOM-less UTF-8 as ANSI, so every non-ASCII char
  (`→ ≥ — à-ÿ`) becomes mojibake — which can silently corrupt regex character
  classes and in-page probe code (a diagnose probe once returned pages:0 with
  no error). Edit `.mjs`/`.md` with a proper editor/tool or a node script.
- **/tmp resolves to C:\tmp in node on Windows**; use a real temp dir.

### Classification pitfalls (worth remembering before adding a rule)
- **Column-boundary tolerances collide with the NEXT column's x-start.** A
  table's region reached x=313 (rotated edge labels) while the neighbouring
  column's wrapped prose lines START at x=315 — a `x ≤ x1+2` start-only test
  swallowed them (only the indented first line escaped, mimicking a "random
  middle lines skipped" bug). Test the span's horizontal CENTER against
  region bounds, never just its start (F25).
- **Any y-cut derived from a landmark line must exempt the landmark's own
  baseline.** The front-matter cut (`y ≥ abstractY − 1`) also killed the
  OTHER column's first body line, which shares the Abstract lead's baseline
  in two-column title pages (F23). Same family: a symmetric sub/superscript
  attachment window reaches the NEXT line's baseline — real scripts sit
  0.25–0.5h from their base; the neighbouring line is ≥1.05h away, so windows
  must be signed and asymmetric (F24).
- **Multi-line table cells shed their sub-lines.** Only the first line of a
  wrapped cell has the row's gap structure; the continuation lines carry one
  cell's words and pass every per-row test. The region pass must chain the
  table bottom through non-prose rows (F25) — and `test/tables.mjs` exists to
  catch what still leaks.
- Block grouping can MERGE a paragraph with figure-label rows (size tolerance
  0.3): count table-cell gaps only on body-height rows (`r.h ≥ b.h×0.8`).
- **A structure box must never outgrow its COLUMN.** A table spanning the gutter
  gave table-region a page-wide box, and its downward chain then continued
  through whatever rows either column offered — a full-width table plus a table
  on one side and a listing on the other swallowed a whole page of prose (R22).
  Regions are per column band; the same hazard applies to any pass that grows a
  box from row geometry.
- **"Lowercase words" must mean whole WORDS, not letter runs.** A bare
  `[a-zà-ÿ]{2,}` match counts the runs inside identifiers, so a query line
  (`RETURN x.name AS label, …`) scores like a sentence and a lone camelCase token
  scores 2 — which is how a framed listing's interior passed as prose between
  frames (R22). Use `proseWordCount`; the `tables.mjs` oracle mirrors it.
- **A run-in heading shares its line with body prose.** Whole-band skips keyed on
  a line's LEAD (`HEAD_LEAD`, caption leads, algo leads) must ask whether the
  line runs to the column's measure before claiming all of it (R22).
- **Page furniture is not always one line.** The 6% margin band assumes a
  one-line running head; a repeated three-line title block hangs below it at body
  size and reads as prose to every per-page rule. Repetition across pages is the
  only signal, so it lives in `parser.mjs findFurniture` (document-wide) and
  reaches the engine as a region, like the bibliography (R22).
- **A table HEADER row looks exactly like the prose the rule-zone exemption is
  for**: wordy, full-width, inside a rule chain. What separates them is distance
  from the rules — a header hugs the rule above it (4px against a 15px line),
  a paragraph between frames clears it by 1.5–3 line heights (R22).
- A wrapped body line can START with "Figure 4." — a caption lead is vetoed
  when the line above it in the same band is running prose at normal leading.
- In gutter-split passes, a row with NO gutter gap may live entirely in the
  OTHER column — splitting at `splitX` itself must be the fallback, or the
  band's run sweeps the opposite column's body.
- The PDF itself lies sometimes: B p14's "In contrast, 5GBaseChecker" is
  SERIF in the document (author inconsistency). Check the canvas (fx off /
  x-ray black) before "fixing" the classifier.
- A "processed table cells" review flag can be a false positive — body prose
  naming implementations looks tabular in text dumps; confirm with the
  screenshot before chasing.

### Verification discipline
- **A clean sweep on a page that SHOULD have findings is suspect — check
  `done>0` first.** An exception in classification aborts the page's whole
  processing (done=0), and every "no processed span does X" oracle then
  passes vacuously. A helper declared after a new pass's call site once threw
  ONLY on pages where the pass found a table: processing died exactly on
  table-heavy pages and the 0-offender results there were false greens.
- Probing a page mid-reprocess reads as a sea of unprocessed prose —
  `restoreAll` wipes `data-fx-done` and re-marking is incremental. Wait for a
  page's done-count to be nonzero AND stable across polls (test/skipline.mjs).
- Rendering bugs can be BROWSER-SPECIFIC (Chrome font-load race; Edge was
  clean with identical code). Verify overlay geometry fixes in both browsers
  via `chrome-xray.mjs --browser=chrome|edge` before concluding.
- The user sees the FIRST processing pass at THEIR zoom/DPI with fx enabled
  BEFORE the document loads — reproduce with `--preset` and headful when a
  report doesn't reproduce headless.
- **An oracle whose criterion never fires proves nothing.** `refsOk` only looks
  for `[18] Name …` entry openers, so 13 emphasized reference lines across four
  pages passed the entire gate (R22-1); `refbold.mjs` was written to check the
  outcome instead. When a criterion greens out, ask what shape of defect it
  cannot express.
- After ANY engine change, the full gate is: `npm test` → `papers.mjs` (8/8) →
  `diagnose` whiteout 0 → 12-paper `diag-dividers` sweep masked 0 → and, if
  fonts/weights were touched, `matrix-fonts` in both browsers. Reference-body or
  extractor changes add `refbold.mjs`.
