#!/usr/bin/env node
// Reads a journal written with PI_AUTORESEARCH_TRACE=<file> and tells the loop's story.
//
//   pnpm trace <file> [--session <id>] [--all]
//
// One line per step: the event, where the loop went, and what it asked for.
// Steps that change nothing are folded unless --all is given. Every step is
// also run again through today's `step`: a `≠` marks one whose recorded outcome
// differs, which is either a journal from another version or the bug itself.

import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

import { step } from "../extensions/pi-autoresearch/loop.ts";

export function readTrace(text) {
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

/** Each record, with what today's `step` makes of the same state and event. */
export function replay(records) {
  return records.map((record) => {
    const [state, effects] = step(record.before, record.event);
    const same = isDeepStrictEqual(state, record.state) && isDeepStrictEqual([...effects], record.effects);
    return { record, replayed: { state, effects }, same };
  });
}

const describeState = (state) => {
  if (state.phase === "off") return state.phase;
  const marks = [
    "resumes" in state && `resumes ${state.resumes}`,
    `since compaction ${state.sinceCompaction}`,
    state.logged && "logged",
    state.loggedThisTurn && "logged this turn",
    state.compacted && "compacted",
    state.staleAbort && "stale abort",
  ].filter(Boolean);
  return `${state.phase} (${marks.join(", ")})`;
};

const describeFields = ({ type, ...fields }) => {
  const shown = Object.entries(fields).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(" ");
  return shown ? `${type} ${shown}` : type;
};

export function render(steps, { all = false } = {}) {
  const lines = [];
  let folded = 0;
  const flush = () => {
    if (folded > 0) lines.push(`             … ${folded} step${folded === 1 ? "" : "s"} that changed nothing`);
    folded = 0;
  };
  for (const { record, same } of steps) {
    const quiet = isDeepStrictEqual(record.before, record.state) && record.effects.length === 0;
    if (quiet && same && !all) {
      folded++;
      continue;
    }
    flush();
    const time = new Date(record.at).toISOString().slice(11, 23);
    lines.push(`${time} ${same ? " " : "≠"} ${describeFields(record.event)}`);
    if (!isDeepStrictEqual(record.before, record.state)) {
      lines.push(`               ${describeState(record.before)} → ${describeState(record.state)}`);
    }
    for (const effect of record.effects) lines.push(`               ⇒ ${describeFields(effect)}`);
  }
  flush();
  return lines.join("\n");
}

function main(argv) {
  const session = argv.includes("--session") ? argv[argv.indexOf("--session") + 1] : undefined;
  const file = argv.find((arg) => !arg.startsWith("--") && arg !== session);
  if (!file) {
    console.error("usage: pnpm trace <file> [--session <id>] [--all]");
    return 2;
  }
  const records = readTrace(readFileSync(file, "utf8")).filter((record) => !session || record.session === session);
  const steps = replay(records);
  console.log(render(steps, { all: argv.includes("--all") }));
  const differing = steps.filter((entry) => !entry.same).length;
  console.log(`\n${steps.length} steps, ${differing} differ from today's step`);
  return differing === 0 ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) process.exit(main(process.argv.slice(2)));
