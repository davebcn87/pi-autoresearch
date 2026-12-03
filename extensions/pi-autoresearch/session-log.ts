/**
 * 100% Pi-native experiment log backed by Pi's append-only session tree
 * (`pi.appendEntry` + `ctx.sessionManager.getBranch()`).
 *
 * Benefits:
 * - Zero git pollution: code branches contain only real code commits.
 * - Switching branches (including Pareto frontier branches) or running
 *   `git reset --hard` never rewinds or conflicts with experiment history.
 * - Pi's native `/tree` and `/fork` automatically fork/rewind the experiment
 *   history along the exact session branch you are on.
 * - Compaction never deletes custom entries, so full history survives forever.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import {
  reconstructJsonlState,
  type AutoresearchConfigEntry,
  type ReconstructedJsonlState,
  type ReconstructedRun,
} from "./jsonl.ts";

export const CONFIG_ENTRY_TYPE = "autoresearch-config";
export const RUN_ENTRY_TYPE = "autoresearch-run";
export const IGNORE_ENTRY_TYPE = "autoresearch-ignore";

export interface SessionEntryLike {
  type?: string;
  customType?: string;
  data?: unknown;
}

/**
 * Reconstruct full experiment state directly from Pi's `sessionManager.getBranch()`.
 * Returns `null` if this session branch contains no Pi-native autoresearch entries yet.
 */
export function reconstructFromSessionBranch(
  branchEntries: readonly SessionEntryLike[],
): ReconstructedJsonlState | null {
  const log = branchLog(branchEntries);
  // Runs without a config continue a log that started in another session: the on-disk log holds all of it.
  if (!log.startsHere) return null;
  return reconstructJsonlState(log.records.map((record) => JSON.stringify(record)).join("\n"));
}

type LogRecord = Record<string, unknown>;

/** The branch's autoresearch entries, in the shape `.auto/log.jsonl` mirrors them. */
function branchLog(branchEntries: readonly SessionEntryLike[]): { records: LogRecord[]; startsHere: boolean } {
  const records: LogRecord[] = [];
  let startsHere = false;

  for (const entry of branchEntries) {
    if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
    const data = entry.data as LogRecord;
    if (entry.customType === CONFIG_ENTRY_TYPE) {
      // A settings-only entry does not start a log, so it must not hide the on-disk history either.
      if (data.resetBaseline !== false) startsHere = true;
      records.push({ type: "config", ...data });
    } else if (entry.customType === RUN_ENTRY_TYPE || entry.customType === IGNORE_ENTRY_TYPE) {
      records.push(data);
    }
  }
  return { records, startsHere };
}

/** A run keeps its identity when the mirror annotates it with a later learning; other records must match exactly. */
function recordIdentity(record: LogRecord): string {
  const isRun = record.type === undefined && typeof record.run === "number";
  return isRun ? `run:${record.run}:${record.timestamp}` : JSON.stringify(record);
}

function parsedLine(line: string): LogRecord | null {
  try {
    const value = JSON.parse(line);
    return value && typeof value === "object" && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/**
 * What `.auto/log.jsonl` should hold once the session has moved to `branchEntries`: the entries
 * the branch holds, with hook entries and learnings kept. Runs on the branch that was left are
 * dropped; Pi's session tree still has them, and moving back adds them again.
 * Returns `null` when the mirror already matches, or when this branch did not write it
 * (its first entry is absent), in which case the file is left alone.
 */
export function mirrorOfBranch(mirrorText: string, branchEntries: readonly SessionEntryLike[]): string | null {
  const aligned = alignMirror(mirrorText, branchEntries);
  if (!aligned || (aligned.removed.length === 0 && aligned.missing.length === 0)) return null;
  return [...aligned.kept, ...aligned.missing].join("\n") + "\n";
}

/**
 * How many log records a move to `targetBranch` takes out of the mirror that no entry of the
 * session holds, on any branch. Another Pi session wrote them, so the tree cannot bring them back.
 */
export function mirrorRecordsOnlyOnDisk(
  mirrorText: string,
  targetBranch: readonly SessionEntryLike[],
  sessionEntries: readonly SessionEntryLike[],
): number {
  const aligned = alignMirror(mirrorText, targetBranch);
  if (!aligned) return 0;
  const heldByTheTree = new Set(branchLog(sessionEntries).records.map(recordIdentity));
  return aligned.removed
    .map(parsedLine)
    .filter((record) => record !== null && record.type !== "hook" && !heldByTheTree.has(recordIdentity(record)))
    .length;
}

/** The mirror's lines split by what a move to the branch does to them, plus the branch records the mirror lacks. */
function alignMirror(
  mirrorText: string,
  branchEntries: readonly SessionEntryLike[],
): { kept: string[]; removed: string[]; missing: string[] } | null {
  const { records, startsHere } = branchLog(branchEntries);
  if (!startsHere) return null;

  const lines = mirrorText.split("\n").filter((line) => line.trim());
  const parsed = lines.map(parsedLine);
  const firstIdentity = recordIdentity(records[0]);
  const start = parsed.findIndex((record) => record !== null && recordIdentity(record) === firstIdentity);
  if (start < 0) return null;

  // Lines before this branch's first entry belong to earlier sessions and stay.
  let end = start;
  let next = 0;
  for (; end < lines.length; end++) {
    const record = parsed[end];
    if (record === null || record.type === "hook") continue;
    if (next >= records.length || recordIdentity(record) !== recordIdentity(records[next])) break;
    next++;
  }
  return {
    kept: lines.slice(0, end),
    removed: lines.slice(end),
    missing: records.slice(next).map((record) => JSON.stringify(record)),
  };
}

/** The runs recorded by these session entries, oldest first. */
export function runsRecordedIn(entries: readonly SessionEntryLike[]): Array<{ run: number; status?: string; commit?: string }> {
  return entries
    .filter((entry) => entry.type === "custom" && entry.customType === RUN_ENTRY_TYPE && entry.data && typeof entry.data === "object")
    .map((entry) => entry.data as { run: number; status?: string; commit?: string });
}

/** Serialize a reconstructed state back to JSONL text (for optional read-only mirror / HTML dashboard). */
export function serializeStateToJsonl(
  config: Omit<AutoresearchConfigEntry, "type">,
  runs: readonly ReconstructedRun[],
): string {
  const lines = [JSON.stringify({ type: "config", ...config })];
  for (const r of runs) {
    lines.push(JSON.stringify(r));
  }
  return lines.join("\n") + "\n";
}

/**
 * Idempotently add `.auto/` to the repository's `.git/info/exclude` so
 * local session scripts/mirrors never dirty `git status` or pollute code commits.
 */
export function ensureAutoGitExcluded(workDir: string, autoDir: string = ".auto"): boolean {
  try {
    const dotGit = path.join(workDir, ".git");
    if (!fs.existsSync(dotGit)) return false;

    let gitDir = dotGit;
    const stat = fs.statSync(dotGit);
    if (stat.isFile()) {
      // Git worktree: .git is a file containing "gitdir: /path/to/..."
      const raw = fs.readFileSync(dotGit, "utf-8").trim();
      const match = /^gitdir:\s*(.+)$/.exec(raw);
      if (!match) return false;
      gitDir = path.resolve(workDir, match[1].trim());
    }

    // For worktrees, info/exclude lives in the common git dir if commondir exists
    const commonDirFile = path.join(gitDir, "commondir");
    const targetGitDir = fs.existsSync(commonDirFile)
      ? path.resolve(gitDir, fs.readFileSync(commonDirFile, "utf-8").trim())
      : gitDir;

    const infoDir = path.join(targetGitDir, "info");
    const excludePath = path.join(infoDir, "exclude");
    fs.mkdirSync(infoDir, { recursive: true });

    const pattern = `${autoDir}/`;
    const existing = fs.existsSync(excludePath) ? fs.readFileSync(excludePath, "utf-8") : "";
    const existingLines = existing.split(/\r?\n/).map((l) => l.trim());
    if (existingLines.includes(pattern) || existingLines.includes(autoDir)) {
      return true;
    }

    const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
    fs.appendFileSync(excludePath, `${prefix}# pi-autoresearch local session files\n${pattern}\n`);
    return true;
  } catch {
    return false;
  }
}
