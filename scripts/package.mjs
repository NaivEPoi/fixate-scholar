// Zips extension/ into dist/fixate-scholar-<version>.zip for Chrome Web Store upload.
// Requires extension/vendor/pdfjs to exist (run `npm run setup` first).

import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Files nothing loads in a shipped build: source maps, test fixtures, and
// PDF.js's debugger (imported only under #pdfBug). The sample PDF stays: it is
// the viewer's defaultUrl. Licence and notice files all stay.
const LEFT_OUT = [/\.map$/, /\.fixture\.json$/, /^vendor\/pdfjs\/web\/debugger\.(mjs|css)$/];

/** Zip the files of `srcDir` that ship into `zipPath`. */
export function pack(srcDir, zipPath) {
  // A filtered copy, so the archivers need no exclude syntax of their own.
  const staging = mkdtempSync(join(tmpdir(), "fx-package-"));
  try {
    cpSync(srcDir, staging, {
      recursive: true,
      // A linked vendor/ has to arrive as files, not as a link in the zip.
      dereference: true,
      filter: (src) => !LEFT_OUT.some((re) => re.test(relative(srcDir, src).split(sep).join("/"))),
    });
    rmSync(zipPath, { force: true });
    zip(staging, zipPath);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

function zip(dir, zipPath) {
  // Names rather than ".", which tar would prefix to every entry as "./".
  const entries = readdirSync(dir);

  if (process.platform === "win32") {
    // Windows' own bsdtar, by full path: PowerShell 5.1's Compress-Archive
    // writes "\" in entry names, and a GNU tar on PATH cannot write a zip.
    const tar = join(process.env.SystemRoot, "System32", "tar.exe");
    execFileSync(tar, ["-a", "-cf", zipPath, ...entries], { cwd: dir, stdio: "inherit" });
    return;
  }

  // Try native zip CLI first
  try {
    execFileSync("zip", ["-qr", zipPath, "."], { cwd: dir });
    return;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  // Fallback to python3 / python zipfile module if zip CLI is not installed
  for (const py of ["python3", "python"]) {
    try {
      execFileSync(py, ["-m", "zipfile", "-c", zipPath, "."], { cwd: dir });
      return;
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }

  // Fallback to bsdtar if available
  try {
    execFileSync("tar", ["-a", "-cf", zipPath, ...entries], { cwd: dir });
    return;
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }

  throw new Error("No zip utility found (tried zip, python3/python zipfile, tar).");
}

// The unit test imports pack(); only a direct run builds the release zip.
if (pathToFileURL(process.argv[1] ?? "").href === import.meta.url) {
  const extDir = join(root, "extension");
  const distDir = join(root, "dist");

  if (!existsSync(join(extDir, "vendor", "pdfjs", "web", "viewer.html"))) {
    console.error("extension/vendor/pdfjs missing — run `npm run setup` first.");
    process.exit(1);
  }

  const { version } = JSON.parse(readFileSync(join(extDir, "manifest.json"), "utf8"));
  const zipPath = join(distDir, `fixate-scholar-${version}.zip`);
  mkdirSync(distDir, { recursive: true });
  pack(extDir, zipPath);
  console.log(`Wrote ${zipPath}`);
}
