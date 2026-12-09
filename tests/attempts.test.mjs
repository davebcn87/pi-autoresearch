import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { isSessionFilePath, restoreLastKeptCode } from "../extensions/pi-autoresearch/attempts.ts";

const execFileAsync = promisify(execFile);

test("isSessionFilePath matches .auto and autoresearch.* at any depth without matching ordinary code files", () => {
  assert.equal(isSessionFilePath(".auto"), true);
  assert.equal(isSessionFilePath(".auto/log.jsonl"), true);
  assert.equal(isSessionFilePath("nested/.auto/config.json"), true);
  assert.equal(isSessionFilePath("nested\\.auto\\log.jsonl"), true);
  assert.equal(isSessionFilePath("autoresearch.md"), true);
  assert.equal(isSessionFilePath("nested/autoresearch.hooks/before.sh"), true);

  assert.equal(isSessionFilePath("src/autoresearch_helper.ts"), false);
  assert.equal(isSessionFilePath("src/auto.ts"), false);
  assert.equal(isSessionFilePath("src/my.auto"), false);
});

function makeGitExec(envExtra = {}) {
  return async (cmd, args, opts) => {
    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        cwd: opts?.cwd,
        timeout: opts?.timeout,
        env: { ...process.env, ...envExtra },
      });
      return { code: 0, stdout, stderr };
    } catch (e) {
      return {
        code: typeof e.code === "number" ? e.code : 1,
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      };
    }
  };
}

async function initRepo(root) {
  const exec = makeGitExec();
  const git = (...args) => exec("git", args, { cwd: root, timeout: 10000 });
  assert.equal((await git("init", "-b", "main")).code, 0);
  assert.equal((await git("config", "user.email", "test@example.com")).code, 0);
  assert.equal((await git("config", "user.name", "Test")).code, 0);
  return git;
}

test("restoreLastKeptCode reverts modified, deleted, renamed, and untracked files while preserving session files and sibling dirs", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-autoresearch-attempts-"));
  try {
    const git = await initRepo(root);
    const workDir = join(root, "pkg");
    const siblingDir = join(root, "sibling");
    await mkdir(workDir, { recursive: true });
    await mkdir(siblingDir, { recursive: true });

    await writeFile(join(workDir, "keep.txt"), "v1\n");
    await writeFile(join(workDir, "drop.txt"), "d1\n");
    await writeFile(join(workDir, "rename-me.txt"), "r1\n");
    await writeFile(join(workDir, "-dash name.txt"), "s1\n");
    await writeFile(join(siblingDir, "outside.txt"), "o1\n");
    assert.equal((await git("add", "-A")).code, 0);
    assert.equal((await git("commit", "-m", "initial")).code, 0);

    // Mutate sibling outside workDir (must stay untouched)
    await writeFile(join(siblingDir, "outside.txt"), "o2\n");
    assert.equal((await git("add", "sibling/outside.txt")).code, 0);

    // Mutate workDir: modify, delete, rename, special filename, untracked, plus session files
    await writeFile(join(workDir, "keep.txt"), "v2\n");
    await unlink(join(workDir, "drop.txt"));
    assert.equal((await git("mv", "pkg/rename-me.txt", "pkg/renamed.txt")).code, 0);
    await writeFile(join(workDir, "-dash name.txt"), "s2\n");
    await writeFile(join(workDir, "untracked.txt"), "u1\n");
    await mkdir(join(workDir, ".auto"), { recursive: true });
    await writeFile(join(workDir, ".auto", "log.jsonl"), '{"run":1}\n');
    await writeFile(join(workDir, "autoresearch.md"), "# notes\n");

    const summary = await restoreLastKeptCode(makeGitExec(), workDir, 7, "discard");
    assert.match(summary, /reverted to the last kept code \(discard\)/);
    assert.match(summary, /git cherry-pick -n [0-9a-f]{7}/);

    // Code files in workDir are back to HEAD
    assert.equal(await readFile(join(workDir, "keep.txt"), "utf8"), "v1\n");
    assert.equal(await readFile(join(workDir, "drop.txt"), "utf8"), "d1\n");
    assert.equal(await readFile(join(workDir, "rename-me.txt"), "utf8"), "r1\n");
    assert.equal(await readFile(join(workDir, "-dash name.txt"), "utf8"), "s1\n");
    await assert.rejects(() => readFile(join(workDir, "renamed.txt"), "utf8"));
    await assert.rejects(() => readFile(join(workDir, "untracked.txt"), "utf8"));

    // Session files survive untouched
    assert.equal(await readFile(join(workDir, ".auto", "log.jsonl"), "utf8"), '{"run":1}\n');
    assert.equal(await readFile(join(workDir, "autoresearch.md"), "utf8"), "# notes\n");

    // Sibling staged change outside workDir was not reverted
    const sibDiff = await git("diff", "--cached", "--name-only", "--", "sibling/outside.txt");
    assert.equal(sibDiff.stdout.trim(), "sibling/outside.txt");

    // Saved attempt ref captures the discarded code without session files
    const attemptTree = await git("ls-tree", "-r", "--name-only", "refs/autoresearch/attempts/7");
    assert.equal(attemptTree.code, 0);
    assert.match(attemptTree.stdout, /pkg\/untracked\.txt/);
    assert.doesNotMatch(attemptTree.stdout, /\.auto\//);
    assert.doesNotMatch(attemptTree.stdout, /autoresearch\.md/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("restoreLastKeptCode does not expand a cone-mode sparse index", async () => {
  const root = await mkdtemp(join(tmpdir(), "pi-autoresearch-sparse-"));
  const tracePath = join(root, "git-trace2.jsonl");
  try {
    const git = await initRepo(root);
    const workDir = join(root, "zone", "sub");
    await mkdir(workDir, { recursive: true });
    await mkdir(join(root, "outside", "deep"), { recursive: true });
    await writeFile(join(workDir, "a.txt"), "v1\n");
    await writeFile(join(workDir, "b.txt"), "b1\n");
    await writeFile(join(root, "outside", "deep", "x.txt"), "x1\n");
    assert.equal((await git("add", "-A")).code, 0);
    assert.equal((await git("commit", "-m", "initial")).code, 0);

    assert.equal((await git("sparse-checkout", "init", "--cone", "--sparse-index")).code, 0);
    assert.equal((await git("sparse-checkout", "set", "zone")).code, 0);

    await writeFile(join(workDir, "a.txt"), "v2\n");
    await unlink(join(workDir, "b.txt"));
    await writeFile(join(workDir, "new.txt"), "n1\n");
    await mkdir(join(workDir, ".auto"), { recursive: true });
    await writeFile(join(workDir, ".auto", "log.jsonl"), '{"run":1}\n');

    const tracedExec = makeGitExec({ GIT_TRACE2_EVENT: tracePath });
    const summary = await restoreLastKeptCode(tracedExec, workDir, 1, "discard");
    assert.match(summary, /reverted to the last kept code \(discard\)/);

    assert.equal(await readFile(join(workDir, "a.txt"), "utf8"), "v1\n");
    assert.equal(await readFile(join(workDir, "b.txt"), "utf8"), "b1\n");
    await assert.rejects(() => readFile(join(workDir, "new.txt"), "utf8"));
    assert.equal(await readFile(join(workDir, ".auto", "log.jsonl"), "utf8"), '{"run":1}\n');

    const trace = await readFile(tracePath, "utf8");
    assert.doesNotMatch(
      trace,
      /ensure_full_index/,
      "git rollback expanded the cone-mode sparse index to a full index",
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
