/**
 * Type surface for the optional LongMemory integration.
 *
 * The runtime lives in `longmemory.js` so it loads under a bare `node --test`
 * run without a TypeScript loader; this module keeps the published TS types.
 */

import { createLongMemory as createLongMemoryRuntime } from "./longmemory.js";

export interface LongMemoryConfig {
  enabled?: boolean;
  store?: "sqlite";
  db_path?: string;
  tenant_id?: string;
  user_id?: string;
  timeout_ms?: number;
}

export interface LongMemoryClient {
  ingest(input: { user_id: string; text: string }): unknown;
  recall(input: { text: string; mode: "strict" }): unknown;
  close(): unknown;
}

export interface LongMemoryModule {
  createMemory?: (options?: Record<string, unknown>) => unknown;
}

export interface LongMemoryDeps {
  load?: () => Promise<unknown>;
}

export interface LongMemorySession {
  /** Store one piece of text for the configured user. */
  ingest(text: string): Promise<void>;
  /** Recall evidence for a query; only `mode: "strict"` is supported. */
  recall(text: string, mode?: "strict"): Promise<unknown>;
  /** Release the underlying client. Idempotent. */
  close(): Promise<void>;
}

/**
 * Build an opt-in LongMemory session, or `null` when the integration is not enabled.
 * Throws synchronously on unsupported or incomplete config once enabled.
 */
export function createLongMemory(
  config?: LongMemoryConfig | null,
  deps: LongMemoryDeps = {},
): LongMemorySession | null {
  return createLongMemoryRuntime(config, deps);
}
