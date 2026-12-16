import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { tmpdir } from "node:os";

import { runHook } from "../extensions/pi-autoresearch/hooks.ts";
import { hookScriptPath } from "../extensions/pi-autoresearch/paths.ts";

function freshDir() {
  return fs.mkdtempSync(path.join(tmpdir(), "pi-autoresearch-hooks-"));
}

function beforePayload(cwd) {
  return {
    event: "before",
    cwd,
    next_run: 8,
    last_run: { run: 7, metric: 98, note: "x".repeat(256 * 1024) },
    session: {
      metric_name: "ms",
      metric_unit: "ms",
      direction: "lower",
      baseline_metric: 120,
      best_metric: 98,
      run_count: 7,
      goal: "speed up the build",
    },
  };
}

test("a hook that exits without reading stdin does not raise an uncaught EPIPE", async () => {
  const dir = freshDir();
  try {
    const script = hookScriptPath(dir, "before");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "#!/bin/bash\necho 'idea: try a smaller batch size'\n", { mode: 0o755 });

    let uncaught = null;
    const onUncaught = (err) => { uncaught = err; };
    process.on("uncaughtException", onUncaught);
    try {
      const pending = runHook(beforePayload(dir));
      // Keep the host event loop busy so the stdin write is flushed after the
      // hook has already exited and closed its end of the pipe.
      const end = performance.now() + 120;
      while (performance.now() < end) {}
      const result = await pending;
      assert.equal(uncaught, null, `unexpected uncaught exception: ${uncaught?.message}`);
      assert.equal(result.fired, true);
      assert.equal(result.exitCode, 0);
      assert.match(result.stdout, /idea: try a smaller batch size/);
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("a hook that exits early still reports its exit code", async () => {
  const dir = freshDir();
  try {
    const script = hookScriptPath(dir, "after");
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, "#!/bin/bash\nexit 3\n", { mode: 0o755 });

    let uncaught = null;
    const onUncaught = (err) => { uncaught = err; };
    process.on("uncaughtException", onUncaught);
    try {
      const pending = runHook({
        event: "after",
        cwd: dir,
        run_entry: { run: 1, metric: 100, note: "x".repeat(256 * 1024) },
        session: {
          metric_name: "ms",
          metric_unit: "ms",
          direction: "lower",
          baseline_metric: null,
          best_metric: 100,
          run_count: 1,
          goal: "test",
        },
      });
      const end = performance.now() + 120;
      while (performance.now() < end) {}
      const result = await pending;
      assert.equal(uncaught, null, `unexpected uncaught exception: ${uncaught?.message}`);
      assert.equal(result.fired, true);
      assert.equal(result.exitCode, 3);
    } finally {
      process.removeListener("uncaughtException", onUncaught);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
