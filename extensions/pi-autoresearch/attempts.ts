/**
 * What happens to the code of a run that was not kept.
 *
 * Every discard, crash and failed check ends on the last kept code, so the next
 * run measures only its own change. The attempt is saved first, as a commit under
 * `refs/autoresearch/attempts/<run>` that holds code only, so nothing is lost and
 * one command brings it back.
 */

import { AUTO_DIR } from "./paths.ts";

export type Exec = (
  cmd: string,
  args: string[],
  opts: { cwd: string; timeout: number },
) => Promise<{ code: number; stdout: string; stderr: string }>;

type Git = (...args: string[]) => ReturnType<Exec>;

/** Session files are never part of an experiment's code: not committed with it, not saved with it, not reverted. */
export const SESSION_FILE_EXCLUDES = [
  `:(exclude,glob)**/${AUTO_DIR}`,
  `:(exclude,glob)**/${AUTO_DIR}/**`,
  `:(exclude,glob)**/autoresearch.*`,
  `:(exclude,glob)**/autoresearch.*/**`,
];
const SESSION_FILE_CLEAN_EXCLUDES = ["-e", AUTO_DIR, "-e", `**/${AUTO_DIR}/**`, "-e", "autoresearch.*", "-e", "**/autoresearch.*/**"];
const CODE = ["--", ".", ...SESSION_FILE_EXCLUDES];
export const ATTEMPT_REF_PREFIX = "refs/autoresearch/attempts";
const GIT_STEP_TIMEOUT_MS = 30000;
const PATH_BATCH_SIZE = 200;

export function isSessionFilePath(relPath: string): boolean {
  const segments = relPath.replace(/\\/g, "/").split("/");

  return segments.some((segment) => segment === AUTO_DIR || segment.startsWith("autoresearch."));
}

export function restoreAttemptCommand(sha: string): string {
  return `git cherry-pick -n ${sha}`;
}

/** Leaves the working tree on the last kept code. Returns the line that tells the agent so, and how to get the attempt back. */
export async function restoreLastKeptCode(exec: Exec, workDir: string, run: number, status: string): Promise<string> {
  const git: Git = (...args) => exec("git", args, { cwd: workDir, timeout: GIT_STEP_TIMEOUT_MS });
  try {
    if (!(await isGitWorkTree(git))) return "";
    const attempt = await saveAttempt(git, run, status);
    const failure = await discardUncommittedCode(git);
    if (failure) return `\n⚠️ Git revert failed: ${failure}`;
    return attempt
      ? `\n📝 Git: reverted to the last kept code (${status}). Attempt saved: \`${restoreAttemptCommand(attempt)}\` brings it back.`
      : `\n📝 Git: reverted to the last kept code (${status}).`;
  } catch (e) {
    return `\n⚠️ Git revert failed: ${e instanceof Error ? e.message : String(e)}`;
  }
}

async function isGitWorkTree(git: Git): Promise<boolean> {
  return (await git("rev-parse", "--is-inside-work-tree")).code === 0;
}

/** Commits the uncommitted code (new files included) under a ref without moving HEAD. Returns its short sha, or "" when there is nothing to save. */
async function saveAttempt(git: Git, run: number, status: string): Promise<string> {
  const add = await git("add", "-A", ...CODE);

  if (add.code !== 0) {
    return "";
  }

  const nothingStaged = (await git("diff", "--cached", "--quiet", ...CODE)).code === 0;

  if (nothingStaged) {
    return "";
  }

  const tree = await git("write-tree");

  if (tree.code !== 0) {
    return "";
  }

  const commit = await git("commit-tree", tree.stdout.trim(), "-p", "HEAD", "-m", `autoresearch #${run} ${status} (not kept)`);
  const sha = commit.code === 0 ? commit.stdout.trim() : "";

  if (!sha) {
    return "";
  }

  await git("update-ref", `${ATTEMPT_REF_PREFIX}/${run}`, sha);
  return sha.slice(0, 7);
}

/**
 * Lists workDir-relative non-session paths without :(exclude,glob) pathspecs,
 * which force git reset/checkout to expand cone-mode sparse indexes.
 */
async function listChangedCodePaths(
  git: Git,
  args: ReadonlyArray<string>,
): Promise<{ paths: string[]; error: string }> {
  const result = await git(...args);

  if (result.code !== 0) {
    return { paths: [], error: `git ${args[0]}: ${(result.stdout + result.stderr).trim().slice(0, 200)}` };
  }

  const paths = result.stdout
    .split("\0")
    .filter((entry) => entry.length > 0 && !isSessionFilePath(entry));

  return { paths, error: "" };
}

async function runPathBatches(
  git: Git,
  prefix: ReadonlyArray<string>,
  paths: ReadonlyArray<string>,
): Promise<string> {
  for (let i = 0; i < paths.length; i += PATH_BATCH_SIZE) {
    const batch = paths.slice(i, i + PATH_BATCH_SIZE);
    const result = await git(...prefix, "--", ...batch);

    if (result.code !== 0) {
      return `git ${prefix[0]}: ${(result.stdout + result.stderr).trim().slice(0, 200)}`;
    }
  }

  return "";
}

/** Returns the failure text, or "" when the code tree matches HEAD again. */
async function discardUncommittedCode(git: Git): Promise<string> {
  const staged = await listChangedCodePaths(git, [
    "diff",
    "--cached",
    "--name-only",
    "--no-renames",
    "--relative",
    "-z",
    "--",
    ".",
  ]);

  if (staged.error) {
    return staged.error;
  }

  const resetError = await runPathBatches(git, ["reset", "-q", "HEAD"], staged.paths);

  if (resetError) {
    return resetError;
  }

  const dirty = await listChangedCodePaths(git, [
    "diff",
    "--name-only",
    "--no-renames",
    "--relative",
    "-z",
    "--",
    ".",
  ]);

  if (dirty.error) {
    return dirty.error;
  }

  const checkoutError = await runPathBatches(git, ["checkout"], dirty.paths);

  if (checkoutError) {
    return checkoutError;
  }

  const clean = await git("clean", "-fdq", ...SESSION_FILE_CLEAN_EXCLUDES);

  if (clean.code !== 0) {
    return `git clean: ${(clean.stdout + clean.stderr).trim().slice(0, 200)}`;
  }

  return "";
}
