/**
 * Optional LongMemory integration (npm `longmemory`, ESM, Node >= 22).
 *
 * Opt-in only: `createLongMemory` returns `null` unless the config sets
 * `enabled: true`, and the package is imported lazily on first use so the
 * default path never loads it. Only the options and client methods verified
 * against longmemory@2.1.6 are used: `createMemory`, `ingest`, `recall`
 * (`mode: "strict"`), and `close`.
 *
 * The runtime lives in plain ESM so it loads under a bare `node --test` run;
 * `longmemory.ts` re-exports it with the TypeScript type surface.
 */

const DEFAULT_TIMEOUT_MS = 30_000;
const CONFIG_KEYS = new Set(["enabled", "store", "db_path", "tenant_id", "user_id", "timeout_ms"]);

/**
 * @typedef {object} LongMemoryConfig
 * @property {boolean} [enabled]
 * @property {"sqlite"} [store]
 * @property {string} [db_path]
 * @property {string} [tenant_id]
 * @property {string} [user_id]
 * @property {number} [timeout_ms]
 */

/**
 * @typedef {object} LongMemoryDeps
 * @property {() => Promise<unknown>} [load]
 */

/**
 * @typedef {object} LongMemorySession
 * @property {(text: string) => Promise<void>} ingest
 * @property {(text: string, mode?: "strict") => Promise<unknown>} recall
 * @property {() => Promise<void>} close
 */

function validateConfig(config) {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) throw new Error(`longmemory: unsupported option "${key}"`);
  }

  const store = config.store;
  if (store !== undefined && store !== "sqlite") {
    throw new Error('longmemory: only store "sqlite" is supported');
  }
  if (store === "sqlite" && (typeof config.db_path !== "string" || !config.db_path.trim())) {
    throw new Error('longmemory: store "sqlite" requires a non-empty db_path');
  }
  if (store === undefined && config.db_path !== undefined) {
    throw new Error('longmemory: db_path requires store "sqlite"');
  }

  if (typeof config.user_id !== "string" || !config.user_id.trim()) {
    throw new Error("longmemory: a non-empty user_id is required");
  }
  const userId = config.user_id.trim();

  // An in-memory client has no tenant scope; dropping a requested tenant silently would cross it.
  const tenantId = config.tenant_id;
  if (tenantId !== undefined) {
    if (typeof tenantId !== "string" || !tenantId.trim()) {
      throw new Error("longmemory: tenant_id must be a non-empty string");
    }
    if (store !== "sqlite") throw new Error('longmemory: tenant_id requires store "sqlite"');
  }

  const timeoutMs = config.timeout_ms;
  if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error("longmemory: timeout_ms must be a positive finite number");
  }

  // In-memory form takes no options; the persistent form takes the verified sqlite keys.
  let memoryOptions = null;
  if (store === "sqlite") {
    memoryOptions = { store, db_path: config.db_path, user_id: userId };
    if (tenantId !== undefined) memoryOptions.tenant_id = tenantId.trim();
  }

  return { userId, memoryOptions, timeoutMs: timeoutMs ?? DEFAULT_TIMEOUT_MS };
}

function withTimeout(promise, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`longmemory: ${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

function requireModule(loaded) {
  if (typeof loaded !== "object" || loaded === null) {
    throw new Error("longmemory: optional package did not load");
  }
  return loaded;
}

function requireClient(created) {
  if (typeof created !== "object" || created === null) {
    throw new Error("longmemory: createMemory did not return a client");
  }
  if (
    typeof created.ingest !== "function" ||
    typeof created.recall !== "function" ||
    typeof created.close !== "function"
  ) {
    throw new Error("longmemory: createMemory did not return a usable client");
  }
  return created;
}

/**
 * Build an opt-in LongMemory session, or `null` when the integration is not enabled.
 * Throws synchronously on unsupported or incomplete config once enabled.
 *
 * @param {LongMemoryConfig | null} [config]
 * @param {LongMemoryDeps} [deps]
 * @returns {LongMemorySession | null}
 */
export function createLongMemory(config, deps = {}) {
  if (!config || typeof config !== "object" || Array.isArray(config)) return null;
  if (config.enabled !== true) return null;

  const { userId, memoryOptions, timeoutMs } = validateConfig(config);
  const load = deps.load ?? (() => import("longmemory"));

  let client = null;
  let closed = false;
  let queue = Promise.resolve();

  // The SDK client is not documented as concurrency-safe; keep calls ordered.
  function enqueue(task) {
    const run = queue.then(task, task);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function open() {
    if (client) return client;
    const loaded = requireModule(await withTimeout(load(), timeoutMs, "load"));
    const createMemory = loaded.createMemory;
    if (typeof createMemory !== "function") {
      throw new Error("longmemory: installed package does not export createMemory");
    }
    const created = await withTimeout(
      Promise.resolve().then(() => (memoryOptions ? createMemory(memoryOptions) : createMemory())),
      timeoutMs,
      "open",
    );
    client = requireClient(created);
    return client;
  }

  return {
    ingest(text) {
      if (typeof text !== "string" || !text.trim()) {
        return Promise.reject(new Error("longmemory: ingest text must be a non-empty string"));
      }
      if (closed) return Promise.reject(new Error("longmemory: session is closed"));
      return enqueue(async () => {
        const active = await open();
        await withTimeout(
          Promise.resolve().then(() => active.ingest({ user_id: userId, text })),
          timeoutMs,
          "ingest",
        );
      });
    },

    recall(text, mode = "strict") {
      if (typeof text !== "string" || !text.trim()) {
        return Promise.reject(new Error("longmemory: recall text must be a non-empty string"));
      }
      if (mode !== "strict") {
        return Promise.reject(new Error('longmemory: only mode "strict" is supported'));
      }
      if (closed) return Promise.reject(new Error("longmemory: session is closed"));
      return enqueue(async () => {
        const active = await open();
        return withTimeout(
          Promise.resolve().then(() => active.recall({ text, mode })),
          timeoutMs,
          "recall",
        );
      });
    },

    close() {
      if (closed) return queue.then(() => undefined);
      closed = true;
      return enqueue(async () => {
        const active = client;
        client = null;
        if (!active) return;
        await withTimeout(
          Promise.resolve().then(() => active.close()),
          timeoutMs,
          "close",
        );
      });
    },
  };
}
