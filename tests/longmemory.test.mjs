import assert from "node:assert/strict";
import test from "node:test";

import { createLongMemory } from "../extensions/pi-autoresearch/longmemory.js";

test("longmemory integration is off unless explicitly enabled", () => {
  assert.equal(createLongMemory(), null);
  assert.equal(createLongMemory(null), null);
  assert.equal(createLongMemory({}), null);
  assert.equal(createLongMemory({ enabled: false, user_id: "alice" }), null);
});

test("longmemory config rejects unsupported keys and incomplete options", () => {
  assert.throws(
    () => createLongMemory({ enabled: true, user_id: "alice", apiKey: "x" }),
    /unsupported option/,
  );
  assert.throws(
    () => createLongMemory({ enabled: true, user_id: "alice", store: "redis" }),
    /only store "sqlite" is supported/,
  );
  assert.throws(
    () => createLongMemory({ enabled: true, user_id: "alice", store: "sqlite" }),
    /requires a non-empty db_path/,
  );
  assert.throws(
    () => createLongMemory({ enabled: true, user_id: "alice", db_path: "./x.db" }),
    /db_path requires store "sqlite"/,
  );
  assert.throws(
    () => createLongMemory({ enabled: true, user_id: "alice", tenant_id: "acme" }),
    /tenant_id requires store "sqlite"/,
  );
  assert.throws(
    () => createLongMemory({ enabled: true, user_id: "   " }),
    /non-empty user_id/,
  );
  assert.throws(
    () => createLongMemory({ enabled: true, user_id: "alice", timeout_ms: 0 }),
    /timeout_ms must be a positive finite number/,
  );
});

test("longmemory forwards verified sqlite options and serializes calls", async () => {
  const created = [];
  const calls = [];
  let inFlight = 0;
  let maxInFlight = 0;

  const fakeClient = {
    async ingest(input) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      calls.push(["ingest", input]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
    },
    async recall(input) {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      calls.push(["recall", input]);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight--;
      return { evidence: [{ text: "TypeScript" }] };
    },
    async close() {
      calls.push(["close", null]);
    },
  };

  const session = createLongMemory(
    {
      enabled: true,
      store: "sqlite",
      db_path: "./longmemory.db",
      tenant_id: "acme",
      user_id: "alice",
      timeout_ms: 1_000,
    },
    {
      load: async () => ({
        createMemory(options) {
          created.push(options);
          return fakeClient;
        },
      }),
    },
  );
  assert.ok(session);

  // The dependency is imported lazily: nothing is constructed before first use.
  assert.equal(created.length, 0);

  const results = await Promise.all([
    session.ingest("I prefer TypeScript"),
    session.recall("What language?", "strict"),
    session.ingest("I ship on pnpm"),
  ]);
  assert.equal(results[0], undefined);
  assert.deepEqual(results[1], { evidence: [{ text: "TypeScript" }] });
  await session.close();

  assert.deepEqual(created, [
    { store: "sqlite", db_path: "./longmemory.db", user_id: "alice", tenant_id: "acme" },
  ]);
  assert.deepEqual(calls, [
    ["ingest", { user_id: "alice", text: "I prefer TypeScript" }],
    ["recall", { text: "What language?", mode: "strict" }],
    ["ingest", { user_id: "alice", text: "I ship on pnpm" }],
    ["close", null],
  ]);
  assert.equal(maxInFlight, 1);

  // Closing twice is safe, and a closed session refuses further work.
  await session.close();
  await assert.rejects(session.ingest("late"), /session is closed/);
  assert.equal(calls.filter(([name]) => name === "close").length, 1);
});

test("longmemory validates inputs before calling the client", async () => {
  const session = createLongMemory(
    { enabled: true, user_id: "alice", timeout_ms: 1_000 },
    { load: async () => ({ createMemory: () => ({ ingest() {}, recall() {}, close() {} }) }) },
  );
  assert.ok(session);

  await assert.rejects(session.ingest("   "), /ingest text must be a non-empty string/);
  await assert.rejects(session.recall(""), /recall text must be a non-empty string/);
  await assert.rejects(session.recall("query", "fuzzy"), /only mode "strict" is supported/);
  await session.close();
});

test("longmemory rejects a package that does not export createMemory", async () => {
  const session = createLongMemory(
    { enabled: true, user_id: "alice", timeout_ms: 1_000 },
    { load: async () => ({}) },
  );
  assert.ok(session);
  await assert.rejects(session.ingest("hello"), /does not export createMemory/);
  await session.close();
});

test("longmemory enforces the configured timeout", async () => {
  const session = createLongMemory(
    { enabled: true, user_id: "alice", timeout_ms: 10 },
    {
      load: async () => ({
        createMemory: () => ({
          ingest: () => new Promise(() => {}),
          recall: () => new Promise(() => {}),
          close: () => {},
        }),
      }),
    },
  );
  assert.ok(session);
  await assert.rejects(session.ingest("hello"), /ingest timed out after 10ms/);
  await session.close();
});

test("longmemory in-memory round trip against the installed package", async (t) => {
  let available = true;
  try {
    await import("longmemory");
  } catch {
    available = false;
  }
  if (!available) {
    t.skip("optional dependency longmemory is not installed");
    return;
  }

  // Default deps resolve the optional package lazily; the in-memory form takes no options.
  const session = createLongMemory({ enabled: true, user_id: "alice", timeout_ms: 30_000 });
  assert.ok(session);

  try {
    await session.ingest("I prefer TypeScript over JavaScript");
    const result = await session.recall("What language does the user prefer?", "strict");
    assert.ok(result && typeof result === "object", "recall should return a result object");
  } finally {
    await session.close();
  }
});
