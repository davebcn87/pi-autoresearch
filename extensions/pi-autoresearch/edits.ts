import * as fs from "node:fs";
import * as path from "node:path";

import { createEditToolDefinition } from "@earendil-works/pi-coding-agent";

import { AUTO_DIR } from "./paths.ts";

/** One replacement in a file, matched the way Pi's own `edit` tool matches. */
export interface AtomicEdit {
  path: string;
  oldText: string;
  newText: string;
}

export type AtomicEditResult = { ok: true } | { ok: false; error: string };

const PROTECTED_LOGS = [`${AUTO_DIR}/log.jsonl`, "autoresearch.jsonl"];

/**
 * Applies every edit or none. Each file's edits go through Pi's `edit` tool, writing into
 * memory; the files are written only once every edit in every file has matched.
 */
export async function applyAtomicEdits(workDir: string, edits: readonly AtomicEdit[]): Promise<AtomicEditResult> {
  const staged = new Map<string, string>();
  try {
    for (const [relPath, replacements] of byFile(edits)) {
      await stageFile(staged, workDir, relPath, replacements);
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  for (const [fullPath, content] of staged) fs.writeFileSync(fullPath, content, "utf-8");
  return { ok: true };
}

function byFile(edits: readonly AtomicEdit[]): Map<string, { oldText: string; newText: string }[]> {
  const files = new Map<string, { oldText: string; newText: string }[]>();
  for (const { path: relPath, oldText, newText } of edits) {
    files.set(relPath, [...(files.get(relPath) ?? []), { oldText, newText }]);
  }
  return files;
}

async function stageFile(
  staged: Map<string, string>,
  workDir: string,
  relPath: string,
  edits: { oldText: string; newText: string }[],
): Promise<void> {
  assertEditable(workDir, relPath);
  const piEdit = createEditToolDefinition(workDir, { operations: stagingInto(staged) });
  await piEdit.execute("experiment_run.edits", { path: relPath, edits }, undefined, undefined, undefined as never);
}

/** Pi's edit reads from disk and "writes" into `staged`, so nothing reaches disk until all files pass. */
function stagingInto(staged: Map<string, string>) {
  return {
    access: (fullPath: string) => fs.promises.access(fullPath, fs.constants.R_OK | fs.constants.W_OK),
    readFile: (fullPath: string) => fs.promises.readFile(fullPath),
    writeFile: async (fullPath: string, content: string) => void staged.set(fullPath, content),
  };
}

function assertEditable(workDir: string, relPath: string): void {
  const fullPath = path.resolve(workDir, relPath);
  if (!isInsideWorkDir(workDir, fullPath)) throw new Error(`Cannot edit ${relPath}: it is outside the working directory.`);
  if (isProtectedLog(workDir, fullPath)) throw new Error(`Cannot edit ${relPath}: it is the experiment log.`);
  if (fs.statSync(fullPath, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Cannot edit ${relPath}: it is a directory.`);
}

/** False when the path, or what it links to, lies outside `workDir`. */
function isInsideWorkDir(workDir: string, fullPath: string): boolean {
  const root = path.resolve(workDir);
  if (!isWithin(root, fullPath)) return false;
  if (!fs.existsSync(fullPath)) return true;
  return isWithin(fs.realpathSync(root), fs.realpathSync(fullPath));
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isProtectedLog(workDir: string, fullPath: string): boolean {
  const rel = path.relative(path.resolve(workDir), fullPath).split(path.sep).join("/");
  return PROTECTED_LOGS.includes(rel);
}
