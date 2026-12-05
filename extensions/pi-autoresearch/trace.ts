/**
 * Opt-in journal of the loop's transitions, for diagnosing a session after the fact.
 *
 * With PI_AUTORESEARCH_TRACE=<file> set, every step of the lifecycle machine
 * appends one JSON line: the event, the state it led to, and the effects it
 * asked for. `step` is pure, so the file is a complete reproduction:
 * `node formal/trace.mjs <file>` replays it and checks it against the model.
 */

import * as fs from "node:fs";

import type { Effect, Event, State } from "./loop.ts";

export const TRACE_ENV = "PI_AUTORESEARCH_TRACE";

export interface TraceRecord {
  readonly at: number;
  readonly session: string;
  readonly event: Event;
  readonly before: State;
  readonly state: State;
  readonly effects: readonly Effect[];
}

export type TraceWriter = (record: TraceRecord) => void;

export function traceWriterFromEnv(env: NodeJS.ProcessEnv = process.env): TraceWriter | null {
  const file = env[TRACE_ENV];
  if (!file) return null;
  return (record) => {
    try {
      fs.appendFileSync(file, JSON.stringify(record) + "\n");
    } catch {
      // A journal that cannot be written must never break the loop it observes.
    }
  };
}
