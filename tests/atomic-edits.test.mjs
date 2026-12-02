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
    const result = applyAtomicEdits(cwd, [
      { path: "a.js", oldText: "const x = 1;", newText: "const x = 10;" },
      { path: "a.js", oldText: "const y = 2;", newText: "const y = 20;" },
      { path: "b.js", oldText: "z = 3", newText: "z = 30" },
    ]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "const x = 10;\nconst y = 20;\n");
    assert.equal(await read("b.js"), "export const z = 30;\n");
  }));

test("one edit that does not match leaves every file untouched", () =>
  inWorkDir({ "a.js": "const x = 1;\n", "b.js": "const z = 3;\n" }, async (cwd, read) => {
    const result = applyAtomicEdits(cwd, [
      { path: "a.js", oldText: "const x = 1;", newText: "const x = 9;" },
      { path: "b.js", oldText: "not there", newText: "nope" },
    ]);
    assert.equal(result.ok, false);
    assert.match(result.error, /edits\[1\] \(b\.js\): oldText not found/);
    assert.equal(await read("a.js"), "const x = 1;\n");
  }));

test("text that occurs twice is refused rather than guessed", () =>
  inWorkDir({ "a.js": "const x = 1;\nconst y = 1;\n" }, async (cwd) => {
    const result = applyAtomicEdits(cwd, [{ path: "a.js", oldText: "= 1;", newText: "= 2;" }]);
    assert.match(result.error, /multiple locations/);
  }));

test("indentation must match: a block written at another depth is not found", () =>
  inWorkDir({ "a.js": "function f() {\n  return 1;\n}\n" }, async (cwd) => {
    const result = applyAtomicEdits(cwd, [{ path: "a.js", oldText: "    return 1;", newText: "    return 2;" }]);
    assert.match(result.error, /oldText not found/);
  }));

test("trailing whitespace on a line does not stop a match", () =>
  inWorkDir({ "a.js": "const z = 7;  \nconst w = 1;\n" }, async (cwd, read) => {
    const result = applyAtomicEdits(cwd, [{ path: "a.js", oldText: "const z = 7;\nconst w = 1;", newText: "const z = 8;\nconst w = 2;" }]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "const z = 8;\nconst w = 2;\n");
  }));

test("oldText through endText replaces a whole block without repeating its body", () =>
  inWorkDir({ "a.js": "function slow() {\n  let n = 0;\n  for (;;) n++;\n  return n;\n}\n\nfunction other() {\n  return 2;\n}\n" }, async (cwd, read) => {
    const result = applyAtomicEdits(cwd, [
      { path: "a.js", oldText: "function slow() {", endText: "  return n;\n}", newText: "function slow() {\n  return 1;\n}" },
    ]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "function slow() {\n  return 1;\n}\n\nfunction other() {\n  return 2;\n}\n");
  }));

test("an endText that occurs twice after oldText, or not at all, is refused", () =>
  inWorkDir({ "a.js": "function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n" }, async (cwd, read) => {
    const twice = applyAtomicEdits(cwd, [{ path: "a.js", oldText: "function a() {", endText: "}", newText: "x" }]);
    assert.match(twice.error, /endText matched multiple locations/);
    const before = applyAtomicEdits(cwd, [{ path: "a.js", oldText: "function b() {", endText: "return 1;", newText: "x" }]);
    assert.match(before.error, /endText not found after oldText/);
    assert.equal(await read("a.js"), "function a() {\n  return 1;\n}\nfunction b() {\n  return 2;\n}\n");
  }));

test("an endText already at the end of oldText is a plain replacement", () =>
  inWorkDir({ "a.js": "function a() {\n  return 1;\n}\n" }, async (cwd, read) => {
    const result = applyAtomicEdits(cwd, [{ path: "a.js", oldText: "function a() {\n  return 1;\n}", endText: "}", newText: "const a = 1;" }]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "const a = 1;\n");
  }));

test("an endText that takes its line break does not glue the replacement to the next line", () =>
  inWorkDir({ "a.js": "a();\nb();\nc();\n" }, async (cwd, read) => {
    const result = applyAtomicEdits(cwd, [{ path: "a.js", oldText: "a();", endText: "b();\n", newText: "ab();" }]);
    assert.deepEqual(result, { ok: true });
    assert.equal(await read("a.js"), "ab();\nc();\n");
  }));

test("files outside the working directory, the experiment log, and directories cannot be edited", async () => {
  const outside = await mkdtemp(join(tmpdir(), "pi-autoresearch-outside-"));
  try {
    await inWorkDir({}, async (cwd) => {
      await writeFile(join(outside, "secret.txt"), "outside\n");
      await symlink(join(outside, "secret.txt"), join(cwd, "link.txt"));
      await mkdir(join(cwd, ".auto"));
      await writeFile(join(cwd, ".auto/log.jsonl"), '{"type":"config"}\n');
      await mkdir(join(cwd, "subdir"));
      const refusal = (path) => applyAtomicEdits(cwd, [{ path, oldText: "o", newText: "x" }]).error;
      assert.match(refusal("../outside.js"), /escapes working directory/);
      assert.match(refusal("link.txt"), /escapes working directory/);
      assert.match(refusal(".auto/log.jsonl"), /protected log file/);
      assert.match(refusal("subdir"), /not a regular file/);
      assert.match(refusal("missing.js"), /file not found/);
      assert.equal(await readFile(join(outside, "secret.txt"), "utf8"), "outside\n");
    });
  } finally {
    await rm(outside, { recursive: true, force: true });
  }
});
