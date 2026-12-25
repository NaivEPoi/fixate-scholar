// The release build's two guards: what goes into the zip, and that the word
// list is what was pinned.

import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { pack } from "../../scripts/package.mjs";
import { fetchWordList } from "../../scripts/fetch-pdfjs.mjs";

const words = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "extension", "vendor", "words");

/** Entry names from a zip's central directory. */
function entryNames(buf) {
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const names = [];
  let at = buf.readUInt32LE(end + 16);
  for (let i = buf.readUInt16LE(end + 10); i > 0; i--) {
    const len = buf.readUInt16LE(at + 28);
    names.push(buf.toString("utf8", at + 46, at + 46 + len));
    at += 46 + len + buf.readUInt16LE(at + 30) + buf.readUInt16LE(at + 32);
  }
  return names;
}

test("the package leaves out unused files and names entries with forward slashes", () => {
  const tmp = mkdtempSync(join(tmpdir(), "fx-pack-test-"));
  try {
    const kept = [
      "manifest.json",
      "vendor/pdfjs/LICENSE",
      "vendor/pdfjs/web/viewer.mjs",
      "vendor/pdfjs/web/compressed.tracemonkey-pldi-09.pdf",
      "vendor/words/COPYRIGHT",
      "vendor/model/line-model.json",
    ];
    const dropped = [
      "vendor/pdfjs/web/viewer.mjs.map",
      "vendor/pdfjs/web/debugger.mjs",
      "vendor/pdfjs/web/debugger.css",
      "vendor/model/line-model.fixture.json",
    ];
    for (const name of [...kept, ...dropped]) {
      const p = join(tmp, "ext", name);
      mkdirSync(dirname(p), { recursive: true });
      writeFileSync(p, name);
    }
    // A linked directory is packed as its files, filtered like any other. A
    // junction needs no special rights on Windows; elsewhere it is a symlink.
    mkdirSync(join(tmp, "linked"));
    writeFileSync(join(tmp, "linked", "a.mjs"), "a");
    writeFileSync(join(tmp, "linked", "a.mjs.map"), "map");
    symlinkSync(join(tmp, "linked"), join(tmp, "ext", "vendor", "link"), "junction");
    kept.push("vendor/link/a.mjs");
    const out = join(tmp, "out.zip");
    pack(join(tmp, "ext"), out);
    const files = entryNames(readFileSync(out)).filter((n) => !n.endsWith("/"));
    assert.deepEqual(files.sort(), kept.sort());
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("a word list or notice that is not the pinned one is not written", { skip: !existsSync(join(words, "english.txt")) }, async () => {
  const list = readFileSync(join(words, "english.txt"), "utf8").trim().split("\n");
  const notice = readFileSync(join(words, "COPYRIGHT"));
  const tmp = mkdtempSync(join(tmpdir(), "fx-words-test-"));
  const realFetch = globalThis.fetch;
  const realLog = console.log;
  const serve = (json, copyright) => {
    globalThis.fetch = async (url) => new Response(String(url).endsWith("/Copyright") ? copyright : JSON.stringify(json));
  };
  try {
    console.log = () => {};
    serve([...list, "zzznotaword"], notice);
    await assert.rejects(fetchWordList(tmp), /Word list: sha256/);
    serve(list, "tampered");
    await assert.rejects(fetchWordList(tmp), /copyright notice: sha256/);
    assert.deepEqual(readdirSync(tmp), []);
    serve(list, notice);
    await fetchWordList(tmp);
    assert.deepEqual(readdirSync(tmp).sort(), ["COPYRIGHT", "english.txt"]);
  } finally {
    globalThis.fetch = realFetch;
    console.log = realLog;
    rmSync(tmp, { recursive: true, force: true });
  }
});
