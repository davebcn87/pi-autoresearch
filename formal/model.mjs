// The saved table of formal/Loop.tla, and how its words map to the code's.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

export const FORMAL_DIR = dirname(fileURLToPath(import.meta.url));
export const TABLE_FILE = join(FORMAL_DIR, "Loop.table.json.gz");
export const TABLE_SOURCES = ["Loop.tla", "LoopTable.tla", "LoopTable.cfg"];

/** Changes whenever the model the table was printed from changes. */
export function tableSourceHash() {
  const hash = createHash("sha256");
  for (const name of TABLE_SOURCES) hash.update(name).update("\0").update(readFileSync(join(FORMAL_DIR, name)));
  return hash.digest("hex");
}

export function readTable() {
  return JSON.parse(gunzipSync(readFileSync(TABLE_FILE)).toString("utf8"));
}

/** The .cfg's CONSTANTS as numbers. */
export function readConstants(cfgName) {
  const constants = {};
  for (const [, name, value] of readFileSync(join(FORMAL_DIR, cfgName), "utf8").matchAll(/^\s*(\w+)\s*=\s*(\d+)\s*$/gm)) {
    constants[name] = Number(value);
  }
  return constants;
}

/** The model has no null: its 0 for "never compact" is the code's null. That is the only difference. */
export function eventFromModel(event) {
  return event.type === "turn_end" && event.compactEvery === 0 ? { ...event, compactEvery: null } : event;
}

export function eventToModel(event) {
  return event.type === "turn_end" && event.compactEvery === null ? { ...event, compactEvery: 0 } : event;
}

/** Every row of the table: [state, event, next state, effects]. */
export function* tableRows(table) {
  for (const [stateIndex, cells] of table.rows.entries()) {
    for (let eventIndex = 0; eventIndex < table.events.length; eventIndex++) {
      const next = cells[2 * eventIndex];
      if (next < 0) continue;
      yield [table.states[stateIndex], table.events[eventIndex], table.states[next], table.effects[cells[2 * eventIndex + 1]]];
    }
  }
}
