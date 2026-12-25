// Downloads the pinned PDF.js prebuilt generic viewer, verifies its hash,
// extracts it to extension/vendor/pdfjs/, and applies a few small patches:
//   1. viewer.mjs  — allow ?file=<cross-origin url> when running from a
//      chrome-extension:// origin (the generic build only whitelists the
//      hosted-viewer origins; host_permissions <all_urls> makes this safe).
//   2. viewer.html — load our overlay module/styles after the stock viewer.
//   3/4. viewer.html — widen the CSP for file:// PDFs and inline style attrs.
//   5. viewer.mjs  — keep the drag-selection helper's `.endOfContent` out of
//      the text spans, which reading mode's markup nests inside.
//   6. viewer.html — load file-param.mjs BEFORE viewer.mjs, so the ?file= URL
//      is percent-encoded before PDF.js parses the query with URLSearchParams.
//   7. viewer.mjs  — enable the comment feature (comments on highlights and
//      standalone notes), which the build ships behind a false-by-default pref.
//   8. pdf.mjs     — carry an author name into saved annotations (/T), which
//      the viewer otherwise never sets.
//   9. viewer.mjs  — show the floating highlight / comment buttons on a
//      selection, also behind a false-by-default pref.
//   10a/10b. viewer.mjs — PDFPageView.draw's post-render continuation and
//      #injectLinkAnnotations inject inferred links only into the annotation
//      builder that draw rendered. A reset while the render awaited (a zoom
//      just after a page's canvas finished) replaced the builder, and the
//      stale continuation called injectLinkAnnotations on the unrendered new
//      one: "`render` method must be called before `injectLinkAnnotations`"
//      in the console. Upstream race; the newer draw injects the links.
//
// Patches use exact string anchors and fail loudly if PDF.js changes them,
// so a version bump can never silently produce a broken viewer.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, readFileSync, writeFileSync, existsSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { PATCHES, applyPatch } from "./pdfjs-patches.mjs";

const PDFJS_VERSION = "6.0.227";
// sha256 of pdfjs-6.0.227-dist.zip; recomputed and printed on every run.
// Set to null to accept any hash (first fetch of a new version), then pin it.
const PINNED_SHA256 = "f94782e933ce03a101bb5a5f032f0b275458184a07d0b52434dca759c0a0afaa";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
export const vendorDir = join(root, "extension", "vendor", "pdfjs");
const zipUrl = `https://github.com/mozilla/pdf.js/releases/download/v${PDFJS_VERSION}/pdfjs-${PDFJS_VERSION}-dist.zip`;
const zipPath = join(tmpdir(), `pdfjs-${PDFJS_VERSION}-dist.zip`);

export async function download() {
  if (existsSync(zipPath)) {
    console.log(`Using cached ${zipPath}`);
    return;
  }
  console.log(`Downloading ${zipUrl} ...`);
  const res = await fetch(zipUrl);
  if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
  writeFileSync(zipPath, Buffer.from(await res.arrayBuffer()));
}

export function verify() {
  const hash = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
  console.log(`sha256: ${hash}`);
  if (PINNED_SHA256 && PINNED_SHA256 !== "PLACEHOLDER_TO_BE_PINNED" && hash !== PINNED_SHA256) {
    rmSync(zipPath);
    throw new Error(`sha256 mismatch! expected ${PINNED_SHA256}. Cached zip deleted; re-run to re-download.`);
  }
}

export function extract() {
  rmSync(vendorDir, { recursive: true, force: true });
  mkdirSync(vendorDir, { recursive: true });
  const extractTmp = join(tmpdir(), `pdfjs-extract-${PDFJS_VERSION}`);
  rmSync(extractTmp, { recursive: true, force: true });
  if (process.platform === "win32") {
    // The paths go in through the environment, never into the command text.
    // (Passed as trailing arguments to a `param(...)` block they were never
    // bound — Windows PowerShell appends them to the -Command string — so
    // -LiteralPath was empty and every extract on Windows failed.)
    execFileSync("powershell.exe", [
      "-NoProfile", "-Command",
      "Expand-Archive -LiteralPath $env:FX_PDFJS_ZIP -DestinationPath $env:FX_PDFJS_DEST -Force",
    ], { env: { ...process.env, FX_PDFJS_ZIP: zipPath, FX_PDFJS_DEST: extractTmp } });
  } else {
    mkdirSync(extractTmp, { recursive: true });
    execFileSync("unzip", ["-q", zipPath, "-d", extractTmp]);
  }
  cpSync(extractTmp, vendorDir, { recursive: true });
  rmSync(extractTmp, { recursive: true, force: true });
  console.log(`Extracted to ${vendorDir}`);
}


// Reading-friendly free fonts (all SIL OFL) offered as alternatives to the
// document's embedded fonts. Vendored from the @fontsource npm packages via
// jsDelivr; the exact resolved version is logged for traceability.
// Pinned: an exact version and the SHA-256 of each file, checked before it
// is written. A floating "@5" range with no hash let the CDN, or a
// compromised package release, put any bytes into the build the release
// workflow ships (R55 security review). Bumping a font means fetching the
// new file, reading its hash here, and committing both together.
export const FONTS = [
  { pkg: "@fontsource/atkinson-hyperlegible", version: "5.3.0", file: "atkinson-hyperlegible-latin-{w}-normal.woff2", out: "atkinson-{w}.woff2",
    sha256: { 400: "d64ba838ef5472bba248620ec4fd8b5aa7cf0db2908e0bb230600caf279ba7bc", 700: "140e2bd25a7315c8a062508391426b0d8c3297400c947b8d847be28f73a199f0" } },
  { pkg: "@fontsource/inter", version: "5.3.0", file: "inter-latin-{w}-normal.woff2", out: "inter-{w}.woff2",
    sha256: { 400: "8909904ab6c872eb994093482a88a28eca2cd95912d7b6fecd72103b0dc07edc", 700: "6f56409fd3d64bb85f7d070bce20749db2d66b6d63cec586cc22d1c761be2491" } },
  { pkg: "@fontsource/literata", version: "5.3.0", file: "literata-latin-{w}-normal.woff2", out: "literata-{w}.woff2",
    sha256: { 400: "a60c193b55766b68b922e2327e15c2d8c145532f283a27c3411b9c47a8583d18", 700: "1f2985e0fc368aac76f95b847cd05ef6ec4bac2733a648098c62edf990756cf5" } },
  { pkg: "@fontsource/lexend", version: "5.3.0", file: "lexend-latin-{w}-normal.woff2", out: "lexend-{w}.woff2",
    sha256: { 400: "0601e0a909219a542cdd581e3f8f1ff8fb208978cbc9bca1c90df02fd8062bb1", 700: "52dcdaa127bac4a5ea4c39ee17a3f454ceacc18d9f2a45cc453eeab68d378588" } },
  { pkg: "@fontsource/source-serif-4", version: "5.3.1", file: "source-serif-4-latin-{w}-normal.woff2", out: "source-serif-4-{w}.woff2",
    sha256: { 400: "02194deb92d3975dd30e11a3824a1f1db32b48c93654e60560cb81ce8e7b5f95", 700: "7691c51bc286a9014db0048277d2c3f2ad0a90b533dc8adfb16cb22a95390d39" } },
];
export const FONT_WEIGHTS = ["400", "700"];

// The English word list the copy reflow consults when it has to decide whether
// a line-break hyphen was splitting one word ("infor- mation") or joining two
// ("well- known"). SCOWL, via the `wordlist-english` npm package: its lists are
// CUMULATIVE size bands, 10 = the 1000 commonest words, 95 = every obscurity.
//
// Measured over 20 papers — 1315 line-final hyphens the shape rules alone
// cannot settle, of which the document's own vocabulary settles 959:
//
//   band | words | unpacked | in the .zip | of the remaining 356 it settles
//   -----|-------|----------|-------------|-------------------------------
//     20 |  10.9k|    89 KB |       29 KB | 203
//     35 |    39k|   340 KB |      100 KB | 255
//     50 |    61k|   559 KB |      160 KB | 268
//     60 |    77k|   712 KB |      200 KB | 275
//     70 |   111k|  1.04 MB |      302 KB | 285   <- shipped, every band there is
//
// Everything, because compressed it is still only ~300 KB of a ~7 MB package.
// The extra bands buy more than the 17 decisions: the list decides "keep the
// hyphen" when BOTH pieces are words and it does not know the closed compound,
// so every closed compound it learns is a wrong keep removed ("sub-sequences"
// becomes "subsequences" at 70). What no general English dictionary carries at
// any size is the technical compound — "baseband", "hyperparameter", "dataset" —
// and those are the document's own vocabulary's job.
//
// 70 is the top of this package, and of SCOWL's sane range: its 80 and 95 tiers
// are explicitly "questionable", carrying misspellings and scannos that would
// make the both-pieces-are-words test fire on nonsense.
export const WORDLIST_PKG = "wordlist-english@1.2.1";
const WORDLIST_BANDS = [10, 20, 35, 40, 50, 55, 60, 70];
// Pinned like the fonts: the release ships both files, so a CDN or package
// compromise must fail the build. The first is of the generated text (sorted,
// so deterministic); bumping the package or the bands means updating it.
const WORDLIST_SHA256 = "97e841a333223372820dc7bef933401f39adb986154a53c945cd6150c5b02c18";
const WORDLIST_NOTICE_SHA256 = "0431713bc793bcaee462a3bf3f1d878cfde1651808863fc6a85dda2a9ea6f189";

function checkPinned(what, data, expected) {
  const hash = createHash("sha256").update(data).digest("hex");
  if (hash !== expected) throw new Error(`${what}: sha256 ${hash} is not the pinned ${expected} — nothing written`);
}

export async function fetchWordList(outDir = join(root, "extension", "vendor", "words")) {
  const words = new Set();
  for (const band of WORDLIST_BANDS) {
    // english-* is the shared core; american-* adds the US spellings.
    for (const kind of ["english", "american"]) {
      const url = `https://cdn.jsdelivr.net/npm/${WORDLIST_PKG}/${kind}-words-${band}.json`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Word list download failed (${res.status}): ${url}`);
      for (const w of await res.json()) {
        const t = String(w).toLowerCase();
        // Plain alphabetic words only. A line-break hyphen can only ever
        // produce those, and dropping the rest (possessives, accents) halves
        // the file.
        if (/^[a-z]{2,}$/.test(t)) words.add(t);
      }
    }
  }
  // Sorted, newline-delimited, with a leading and trailing newline: the viewer
  // holds it as ONE string and tests membership with `includes("\n" + w + "\n")`,
  // which costs the file's own size in memory instead of the ~7x a Set of that
  // many short strings would.
  const text = "\n" + [...words].sort().join("\n") + "\n";
  const notice = await fetch(`https://cdn.jsdelivr.net/npm/${WORDLIST_PKG}/Copyright`);
  if (!notice.ok) throw new Error(`SCOWL copyright download failed (${notice.status})`);
  const noticeBytes = Buffer.from(await notice.arrayBuffer());
  // Both are checked before either is written.
  checkPinned("Word list", text, WORDLIST_SHA256);
  checkPinned("SCOWL copyright notice", noticeBytes, WORDLIST_NOTICE_SHA256);
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "english.txt"), text, "utf8");
  writeFileSync(join(outDir, "COPYRIGHT"), noticeBytes);
  console.log(
    `Word list vendored to ${outDir}: ${words.size} words, ${(text.length / 1024).toFixed(0)} KB` +
      ` (SCOWL bands ${WORDLIST_BANDS.join("+")})`,
  );
}

export async function fetchFonts() {
  const fontsDir = join(root, "extension", "vendor", "fonts");
  mkdirSync(fontsDir, { recursive: true });
  for (const font of FONTS) {
    console.log(`${font.pkg}@${font.version}`);
    for (const w of FONT_WEIGHTS) {
      const url = `https://cdn.jsdelivr.net/npm/${font.pkg}@${font.version}/files/${font.file.replace("{w}", w)}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Font download failed (${res.status}): ${url}`);
      const bytes = Buffer.from(await res.arrayBuffer());
      const hash = createHash("sha256").update(bytes).digest("hex");
      const expected = font.sha256?.[w];
      if (!expected) throw new Error(`${font.pkg} ${w}: no pinned sha256 in FONTS — add it`);
      if (hash !== expected) throw new Error(`${font.pkg}@${font.version} ${w}: sha256 ${hash} is not the pinned ${expected} — nothing written`);
      writeFileSync(join(fontsDir, font.out.replace("{w}", w)), bytes);
    }
  }
  console.log(`Fonts vendored to ${fontsDir}`);
}

/** Apply every patch to the vendored tree (idempotent — each is skipped when
 *  its marker is already there). Returns how many were actually applied. */
export function patch() {
  let applied = 0;
  // The edits themselves live in pdfjs-patches.mjs, shared with
  // scripts/check-vendor.mjs so `npm test` can verify a vendored tree still has
  // them (extension/vendor/ is git-ignored, and a tree missing one looks fine
  // until a user reports the symptom).
  for (const p of PATCHES) {
    const what = applyPatch(vendorDir, p, PDFJS_VERSION);
    if (what === "patched") applied++;
    console.log(`${what}: ${p.file} — ${p.marker}`);
  }
  return applied;
}

// Run everything only when invoked as a script. `scripts/setup.mjs` imports the
// steps above and runs just the ones a tree is missing, so importing this file
// must not start a 22 MB download.
if (pathToFileURL(process.argv[1] ?? "").href === import.meta.url) {
  await download();
  verify();
  extract();
  await fetchFonts();
  await fetchWordList();
  patch();
  console.log("Done. Load the ./extension directory as an unpacked extension.");
}
