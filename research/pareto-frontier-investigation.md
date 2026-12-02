# Pareto Frontier Optimization Investigation (GEPA vs `pi-autoresearch`)

Branch: `research/pareto-frontier`

## The Core Question

Should Pareto frontier optimization (inspired by **GEPA** — *Genetic-Pareto Reflective Prompt Evolution*, Agrawal et al., ICLR 2026 / arXiv:2507.19457) be a **feature inside `pi-autoresearch`** or a **separate project**?

**Short answer: split the idea into two levels.**
- **Level 1 (Multi-objective Pareto frontier over `METRIC`s)** → **Feature in `pi-autoresearch`** (~150–250 LOC, fits naturally on top of `.auto/log.jsonl`, `projection.ts`, and `tips.ts`).
- **Level 2 (Full GEPA: dataset-instance Pareto pool, minibatch rollouts, stochastic parent selection, automated crossover)** → **Separate project** (different abstraction: population/dataset optimizer rather than a single-branch engineering loop).

---

## Why GEPA Works (and What `pi-autoresearch` Already Has)

GEPA beats RL/GRPO with far fewer rollouts because of three ingredients:

| GEPA Ingredient | What `pi-autoresearch` v2.1 Already Has | Gap |
| --- | --- | --- |
| **1. Reflective mutation** (LLM reads rich execution trace/feedback, not just a scalar) | Already built-in: Pi reads `Full run log`, `TIMING`, profiler output, and `.auto/log.jsonl` learnings | None |
| **2. Pareto frontier** (keep every candidate that is non-dominated instead of collapsing to 1 scalar winner) | Only tracks 1 scalar `primary` metric; secondary metrics are advisory | Need multi-objective dominance + storing non-dominated commits |
| **3. Merge / crossover** (combine traits from two complementary frontier specialists) | Linear git history; agent can only see one `HEAD` unless it digs through git log | Need frontier commit refs + crossover tips |

The part of GEPA that looks complex — minibatch validation scheduling, per-example Pareto tables (`per_val_instance_best_candidates`), and automated parent sampling — exists mainly for **prompt optimization over large eval datasets** (hundreds of QA/reasoning rows). For systems/kernel/code optimization, **90% of GEPA's value comes from Level 1**: never throwing away a breakthrough on Objective B just because Objective A stayed flat, and letting the agent inspect & combine two complementary Pareto-frontier commits.

---

## Level 1 Design (Feature in `pi-autoresearch`)

1. **Config:** `init_experiment` stays backward-compatible with a single `metric_name`, and optionally accepts `objectives: [{ name, unit, direction }, ...]` (2–4 co-equal metrics, e.g. `c1_tps` higher + `c4_agg_tps` higher + `ttft_ms` lower).
2. **Pure projection (`extensions/pi-autoresearch/pareto.ts`):**
   - Computes the exact non-dominated frontier from `.auto/log.jsonl` (zero extra state files).
   - A passing run is `keep` (frontier-advancing) if it is **not dominated** by any existing frontier member and strictly improves at least one objective (or matches none).
   - Identifies **per-objective champions** and complementary **crossover pairs** (two distinct frontier commits that each win a different objective).
3. **Git storage (clean, non-destructive):**
   - When a run joins the Pareto frontier: commit code as normal (or onto a lightweight ref `refs/autoresearch/frontier/run-<N>`), so every frontier point is addressable via `git diff refs/autoresearch/frontier/run-7..refs/autoresearch/frontier/run-12`.
   - When a new commit strictly dominates an older frontier point, prune the dominated ref (commit remains in git history).
   - On `discard` / `crash`, working tree stays intact (v2.1 non-destructive behavior).
4. **Coaching tips (`tips.ts`):**
   - When the frontier has ≥2 distinct per-objective champions, surface a concise tip naming both runs + their commits so the agent can inspect their diffs and synthesize a unified commit that dominates both.
5. **TUI:**
   - Replace single `Progress: ★ ...` with `Frontier: K points` + per-objective bests on 1–2 lines; full frontier table in `/autoresearch dashboard`.

---

## When to Build a Separate Project (Level 2 / Full GEPA)

Build a separate tool (e.g. `pi-gepa`) ONLY if you specifically want:
- **Dataset-level prompt/agent optimization** (evaluating each candidate on 100–1,000 labeled tasks with per-task subscores and minibatch sub-sampling).
- **Parallel candidate worktrees / population scheduling** (running 4–8 mutated branches concurrently, automated tournament selection, and automated crossover merges).
- **Non-git artifacts** (prompts, tool descriptions, system configs) where a structured JSON candidate archive is cleaner than git branches.

Mixing dataset minibatches and parallel evolutionary populations into `pi-autoresearch` would complicate `loop.ts`, `LoopInPi.tla`, and the single-worktree UX for little gain on code optimization loops.

---

## Prototype Included on This Branch

- `extensions/pi-autoresearch/pareto.ts`: ~120-line pure multi-objective Pareto frontier module (`dominates`, `computeParetoFrontier`, `classifyCandidate`, `findCrossoverPair`).
- `tests/pareto.test.mjs`: unit tests covering 2D/3D mixed-direction objectives, strict dominance, frontier pruning, and complementary champion pairing.
