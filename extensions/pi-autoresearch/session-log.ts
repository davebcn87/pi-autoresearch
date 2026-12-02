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
  const lines: string[] = [];
  let hasConfig = false;

  for (const entry of branchEntries) {
    if (entry.type !== "custom" || !entry.data || typeof entry.data !== "object") continue;
    if (entry.customType === CONFIG_ENTRY_TYPE) {
      // A settings-only entry does not start a log, so it must not hide the on-disk history either.
      if ((entry.data as { resetBaseline?: unknown }).resetBaseline !== false) hasConfig = true;
      lines.push(JSON.stringify({ type: "config", ...(entry.data as Record<string, unknown>) }));
    } else if (entry.customType === RUN_ENTRY_TYPE) {
      lines.push(JSON.stringify(entry.data));
    } else if (entry.customType === IGNORE_ENTRY_TYPE) {
      lines.push(JSON.stringify(entry.data));
    }
  }

  // Runs without a config continue a log that started in another session: the on-disk log holds all of it.
  if (!hasConfig) return null;
  return reconstructJsonlState(lines.join("\n"));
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
