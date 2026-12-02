import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyAtomicEdits } from "../extensions/pi-autoresearch/edits.ts";

async function inWorkDir(files, body) {
  const cwd = await mkdtemp(join(tmpdir(), "pi-autoresearch-edits-"));
  try {
    for (const [name, content] of Object.entries(files)) await writeFile(join(cwd, name), content);
    return await body(cwd, (name) => readFile(join(cwd, name), "utf8"));
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

test("edits to several files, and several edits to one file, all apply", () =>
  inWorkDir({ "a.js": "const x = 1;\nconst y = 2;\n", "b.js": "export const z = 3;\n" }, async (cwd, read) => {
    const result = await applyAtomicEdits(cwd, [
      { path: "a.js", oldText: "const x = 1;", newText: "const x = 10;" },
      { path: "b.js", oldText: "z = 3", newText: "z = 30" },
      { path: "a.js", oldText: "const y = 2;", newText: "const y = 20;" },
    ]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "const x = 10;\nconst y = 20;\n");
    assert.equal(await read("b.js"), "export const z = 30;\n");
  }));

test("one edit that does not match leaves every file untouched, including files that matched", () =>
  inWorkDir({ "a.js": "const x = 1;\n", "b.js": "const z = 3;\n" }, async (cwd, read) => {
    const result = await applyAtomicEdits(cwd, [
      { path: "a.js", oldText: "const x = 1;", newText: "const x = 9;" },
      { path: "b.js", oldText: "not there", newText: "nope" },
    ]);
    assert.equal(result.ok, false);
    assert.match(result.error, /Could not find the exact text in b\.js/);
    assert.equal(await read("a.js"), "const x = 1;\n");
  }));

test("text that occurs twice is refused rather than guessed", () =>
  inWorkDir({ "a.js": "const x = 1;\nconst y = 1;\n" }, async (cwd, read) => {
    const result = await applyAtomicEdits(cwd, [{ path: "a.js", oldText: "= 1;", newText: "= 2;" }]);
    assert.match(result.error, /Found 2 occurrences/);
    assert.equal(await read("a.js"), "const x = 1;\nconst y = 1;\n");
  }));

test("a line and its twin that differs only in trailing whitespace count as two occurrences", () =>
  inWorkDir({ "a.js": "a();\na();  \n" }, async (cwd) => {
    const result = await applyAtomicEdits(cwd, [{ path: "a.js", oldText: "a();\n", newText: "b();\n" }]);
    assert.match(result.error, /Found 2 occurrences/);
  }));

test("trailing whitespace on a line does not stop a match", () =>
  inWorkDir({ "a.js": "const z = 7;  \nconst w = 1;\n" }, async (cwd, read) => {
    const result = await applyAtomicEdits(cwd, [{ path: "a.js", oldText: "const z = 7;\nconst w = 1;", newText: "const z = 8;\nconst w = 2;" }]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "const z = 8;\nconst w = 2;\n");
  }));

test("indentation must match: a block written at another depth is not found", () =>
  inWorkDir({ "a.js": "function f() {\n  return 1;\n}\n" }, async (cwd) => {
    const result = await applyAtomicEdits(cwd, [{ path: "a.js", oldText: "\n    return 1;", newText: "\n    return 2;" }]);
    assert.match(result.error, /Could not find the exact text/);
  }));

test("edits to one file that overlap are refused", () =>
  inWorkDir({ "a.js": "const x = 1;\nconst y = 2;\n" }, async (cwd, read) => {
    const result = await applyAtomicEdits(cwd, [
      { path: "a.js", oldText: "const x = 1;\nconst y", newText: "const x = 9;\nconst y" },
      { path: "a.js", oldText: "const y = 2;", newText: "const y = 8;" },
    ]);
    assert.match(result.error, /overlap/);
    assert.equal(await read("a.js"), "const x = 1;\nconst y = 2;\n");
  }));

test("Windows line endings survive an edit", () =>
  inWorkDir({ "a.js": "const x = 1;\r\nconst y = 2;\r\n" }, async (cwd, read) => {
    const result = await applyAtomicEdits(cwd, [{ path: "a.js", oldText: "const x = 1;", newText: "const x = 10;" }]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "const x = 10;\r\nconst y = 2;\r\n");
  }));

test("files outside the working directory, the experiment log, directories and missing files cannot be edited", async () => {
  const outside = await mkdtemp(join(tmpdir(), "pi-autoresearch-outside-"));
  try {
    await inWorkDir({}, async (cwd) => {
      await writeFile(join(outside, "secret.txt"), "outside\n");
      await symlink(join(outside, "secret.txt"), join(cwd, "link.txt"));
      await mkdir(join(cwd, ".auto"));
      await writeFile(join(cwd, ".auto/log.jsonl"), '{"type":"config"}\n');
      await mkdir(join(cwd, "subdir"));
      const refusal = async (path) => (await applyAtomicEdits(cwd, [{ path, oldText: "o", newText: "x" }])).error;
      assert.match(await refusal("../outside.js"), /outside the working directory/);
      assert.match(await refusal("link.txt"), /outside the working directory/);
      assert.match(await refusal(".auto/log.jsonl"), /experiment log/);
      assert.match(await refusal("subdir"), /is a directory/);
      assert.match(await refusal("missing.js"), /Could not edit file: missing\.js/);
      assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside\n");
      assert.equal(await readFile(join(cwd, ".auto/log.jsonl"), "utf8"), '{"type":"config"}\n');
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
