#!/usr/bin/env node
// Checks the models with TLC and saves the table the tests hold the code to.
//
//   node formal/check.mjs            every check below
//   node formal/check.mjs --table    only rewrite Loop.table.json.gz
//
// 1. LoopTable: prints every row of Loop!Step and saves it as Loop.table.json.gz.
// 2. LoopInPi: every order of Pi, the user and the loop keeps the invariants.
// 3. Each witness in LoopInPi.cfg is reached, so (2) is not a pass about nothing.
//
// Needs Java 11+. TLC is tla2tools.jar: $TLA2TOOLS_JAR, or downloaded once and verified.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

import { FORMAL_DIR, TABLE_FILE, readConstants, tableSourceHash } from "./model.mjs";
import { parseTlaValues } from "./tla-values.mjs";

const TLC_URL = "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const TLC_SHA256 = "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

async function tlcJar() {
  if (process.env.TLA2TOOLS_JAR) return process.env.TLA2TOOLS_JAR;
  const jar = join(homedir(), ".cache", "pi-autoresearch", "tla2tools.jar");
  if (!existsSync(jar)) {
    console.log(`downloading ${TLC_URL}`);
    const response = await fetch(TLC_URL);
    if (!response.ok) throw new Error(`could not download TLC: ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    if (sha256 !== TLC_SHA256) throw new Error(`tla2tools.jar has sha256 ${sha256}, expected ${TLC_SHA256}`);
    mkdirSync(dirname(jar), { recursive: true });
    writeFileSync(jar, bytes);
  }
  return jar;
}

function tlc(jar, spec, cfgPath) {
  const metadir = mkdtempSync(join(tmpdir(), "tlc-"));
  try {
    const run = spawnSync(
      "java",
      ["-XX:+UseParallelGC", "-cp", jar, "tlc2.TLC", "-workers", "auto", "-metadir", metadir, "-config", cfgPath, spec],
      { cwd: FORMAL_DIR, encoding: "utf8", maxBuffer: 1 << 30 },
    );
    if (run.error) throw new Error(`could not run java: ${run.error.message}`);
    return run.stdout + run.stderr;
  } finally {
    rmSync(metadir, { recursive: true, force: true });
  }
}

const passed = (output) => output.includes("Model checking completed. No error has been found.");
const statesFound = (output) => [...output.matchAll(/([\d,]+) distinct states found/g)].at(-1)?.[1] ?? "?";
const violated = (output) => /Invariant (\w+) is violated/.exec(output)?.[1];

function fail(message, output) {
  console.error(`FAILED  ${message}`);
  if (output) console.error(output.split("\n").filter((line) => !/^(Parsing|Semantic)/.test(line)).slice(0, 120).join("\n"));
  process.exit(1);
}

// --- 1. the table ----------------------------------------------------------

function indexer() {
  const items = [];
  const indexes = new Map();
  return {
    items,
    of(value) {
      const key = JSON.stringify(value);
      if (!indexes.has(key)) indexes.set(key, items.push(value) - 1);
      return indexes.get(key);
    },
  };
}

function saveTable(jar) {
  const output = tlc(jar, "LoopTable.tla", "LoopTable.cfg");
  if (!passed(output)) fail("LoopTable did not evaluate", output);
  const printed = output.slice(output.indexOf('<< "row"'), output.indexOf("Computing initial states"));
  const rows = parseTlaValues(printed);

  const [states, events, effects] = [indexer(), indexer(), indexer()];
  for (const [, state, event] of rows) {
    states.of(state);
    events.of(event);
  }
  const cells = states.items.map(() => new Array(2 * events.items.length).fill(-1));
  for (const [, state, event, next, fx] of rows) {
    const row = cells[states.of(state)];
    row[2 * events.of(event)] = states.of(next);
    row[2 * events.of(event) + 1] = effects.of(fx);
  }
  const table = {
    source: tableSourceHash(),
    constants: readConstants("LoopTable.cfg"),
    states: states.items,
    events: events.items,
    effects: effects.items,
    rows: cells,
  };
  writeFileSync(TABLE_FILE, gzipSync(JSON.stringify(table), { level: 9 }));
  console.log(`ok      Loop.table.json.gz: ${rows.length} rows (${states.items.length} states × ${events.items.length} events)`);
}

// --- 2 and 3. the loop inside Pi --------------------------------------------

function witnesses(cfg) {
  const listed = /\\\* WITNESSES[^\n]*\n((?:\\\*[^\n]*\n?)+)/.exec(cfg)?.[1] ?? "";
  return listed.replace(/\\\*/g, " ").split(/\s+/).filter(Boolean);
}

function checkModelWithWitnesses(jar, name) {
  const cfgFile = `${name}.cfg`;
  const tlaFile = `${name}.tla`;
  const cfg = readFileSync(join(FORMAL_DIR, cfgFile), "utf8");
  const output = tlc(jar, tlaFile, cfgFile);
  if (!passed(output)) fail(`${name}: ${violated(output) ?? "error"}`, output);
  console.log(`ok      ${name}: ${statesFound(output)} states, every invariant holds`);

  const scratch = mkdtempSync(join(tmpdir(), "witness-"));
  try {
    const withoutInvariants = cfg.replace(/^INVARIANTS\n(?:[ \t]+\w+\n)+/m, "");
    for (const witness of witnesses(cfg)) {
      const witnessCfg = join(scratch, `${witness}.cfg`);
      writeFileSync(witnessCfg, `${withoutInvariants}\nINVARIANT ${witness}\n`);
      const reached = violated(tlc(jar, tlaFile, witnessCfg)) === witness;
      if (!reached) fail(`${name}: witness ${witness} is never reached: the model cannot get there`);
      console.log(`ok      ${name} reaches ${witness.replace(/^Never/, "")}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const jar = await tlcJar();
saveTable(jar);
if (!process.argv.includes("--table")) {
  checkModelWithWitnesses(jar, "LoopInPi");
  checkModelWithWitnesses(jar, "ExperimentLifecycle");
}
