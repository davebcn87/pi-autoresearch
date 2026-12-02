import * as fs from "node:fs";
import * as path from "node:path";

import { AUTO_DIR } from "./paths.ts";

/** One replacement in a file: `oldText` alone, or everything from `oldText` through `endText`. */
export interface AtomicEdit {
  path: string;
  oldText: string;
  endText?: string;
  newText: string;
}

export type AtomicEditResult = { ok: true } | { ok: false; error: string };
type Replaced = { ok: true; next: string } | { ok: false; error: string };
type Span = { status: "ok"; start: number; end: number } | { status: "missing" | "ambiguous" };

const PROTECTED_LOGS = [`${AUTO_DIR}/log.jsonl`, "autoresearch.jsonl"];

/** Applies every edit or none: all edits are checked in memory before any file is written. */
export function applyAtomicEdits(workDir: string, edits: readonly AtomicEdit[]): AtomicEditResult {
  const pending = new Map<string, string>();
  for (const [index, edit] of edits.entries()) {
    const applied = applyTo(pending, workDir, edit);
    if (!applied.ok) return { ok: false, error: `edits[${index}] (${edit.path}): ${applied.error}` };
  }
  for (const [fullPath, content] of pending) fs.writeFileSync(fullPath, content, "utf-8");
  return { ok: true };
}

function applyTo(pending: Map<string, string>, workDir: string, edit: AtomicEdit): AtomicEditResult {
  const fullPath = editableFile(workDir, edit.path);
  if (typeof fullPath !== "string") return fullPath;
  if (!edit.oldText) return { ok: false, error: "oldText must be non-empty" };
  const replaced = replace(pending.get(fullPath) ?? fs.readFileSync(fullPath, "utf-8"), edit);
  if (!replaced.ok) return replaced;
  pending.set(fullPath, replaced.next);
  return { ok: true };
}

function editableFile(workDir: string, relPath: string): string | { ok: false; error: string } {
  const fullPath = insideWorkDir(workDir, relPath);
  if (!fullPath) return { ok: false, error: "path escapes working directory" };
  if (isProtectedLog(workDir, fullPath)) return { ok: false, error: "cannot edit protected log file" };
  const stat = fs.statSync(fullPath, { throwIfNoEntry: false });
  if (!stat) return { ok: false, error: "file not found" };
  if (!stat.isFile()) return { ok: false, error: "not a regular file" };
  return fullPath;
}

/** The absolute path of `relPath`, or null when it (or what it links to) lies outside `workDir`. */
function insideWorkDir(workDir: string, relPath: string): string | null {
  const root = path.resolve(workDir);
  const fullPath = path.resolve(root, relPath);
  if (!isWithin(root, fullPath)) return null;
  if (!fs.existsSync(fullPath)) return fullPath;
  return isWithin(fs.realpathSync(root), fs.realpathSync(fullPath)) ? fullPath : null;
}

function isWithin(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

function isProtectedLog(workDir: string, fullPath: string): boolean {
  const rel = path.relative(path.resolve(workDir), fullPath).split(path.sep).join("/");
  return PROTECTED_LOGS.includes(rel);
}

function replace(content: string, edit: AtomicEdit): Replaced {
  const start = uniqueSpan(content, edit.oldText, 0);
  if (start.status !== "ok") return { ok: false, error: `oldText ${describe(start.status)}` };
  if (!edit.endText || endsWith(edit.oldText, edit.endText)) return splice(content, start.start, start.end, edit.newText);
  const end = uniqueSpan(content, edit.endText, start.end);
  if (end.status !== "ok") return { ok: false, error: `endText ${describe(end.status)} after oldText` };
  return splice(content, start.start, end.end, keepingLineBreak(content, end.end, edit));
}

function describe(status: "missing" | "ambiguous"): string {
  return status === "missing" ? "not found" : "matched multiple locations; include more context";
}

function endsWith(oldText: string, endText: string): boolean {
  const tail = endText.trim();
  return tail !== "" && oldText.trimEnd().endsWith(tail);
}

function splice(content: string, start: number, end: number, replacement: string): Replaced {
  return { ok: true, next: content.slice(0, start) + replacement + content.slice(end) };
}

/** An `endText` that consumed its line break must not glue the replacement to the next line. */
function keepingLineBreak(content: string, end: number, edit: AtomicEdit): string {
  const consumedBreak = edit.endText!.endsWith("\n") && !edit.newText.endsWith("\n");
  const nextIsText = end < content.length && content[end] !== "\n" && content[end] !== "\r";
  return consumedBreak && nextIsText ? edit.newText + lineBreakOf(content) : edit.newText;
}

function lineBreakOf(content: string): string {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

/** The one place `needle` occurs at or after `from`: exactly, or ignoring trailing whitespace on each line. */
function uniqueSpan(content: string, needle: string, from: number): Span {
  const exact = content.indexOf(needle, from);
  if (exact === -1) return uniqueLineSpan(content, needle, from);
  if (content.indexOf(needle, exact + 1) !== -1) return { status: "ambiguous" };
  return { status: "ok", start: exact, end: exact + needle.length };
}

function uniqueLineSpan(content: string, needle: string, from: number): Span {
  const lines = linesWithOffsets(content, from);
  const wanted = needle.replace(/\r?\n$/, "").split(/\r?\n/).map((line) => line.trimEnd());
  const matches: number[] = [];
  for (let first = 0; first + wanted.length <= lines.length; first++) {
    if (wanted.every((line, offset) => lines[first + offset]!.text.trimEnd() === line)) matches.push(first);
  }
  if (matches.length === 0) return { status: "missing" };
  if (matches.length > 1) return { status: "ambiguous" };
  const last = lines[matches[0]! + wanted.length - 1]!;
  const end = /\r?\n$/.test(needle) ? last.endWithBreak : last.end;
  return { status: "ok", start: lines[matches[0]!]!.start, end };
}

function linesWithOffsets(content: string, from: number): { text: string; start: number; end: number; endWithBreak: number }[] {
  const lines = [];
  const pattern = /([^\r\n]*)(\r?\n|$)/g;
  pattern.lastIndex = from;
  for (let match = pattern.exec(content); match; match = pattern.exec(content)) {
    const start = match.index;
    lines.push({ text: match[1]!, start, end: start + match[1]!.length, endWithBreak: start + match[0].length });
    if (match[2] === "") break;
  }
  return lines;
}
