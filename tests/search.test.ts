import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Research } from "../src/host/research.js";
import { ProjectService } from "../src/agent/project-service.js";
import { hash, synthetic } from "../src/adapters/market.js";
import { backtest } from "../src/engine/backtest.js";
import { QuantError, strategySchema } from "../src/domain/schemas.js";
import type { RunRecord, StrategyRecord } from "../src/domain/contracts.js";
import { projectInput, type ResearchProject } from "../src/domain/project.js";
import { exportBackup, restoreBackup } from "../src/host/backup.js";
import { parameterSweep } from "../src/research/sweep.js";
import { walkForward } from "../src/research/walkforward.js";
import { searchCheck, searchGrid, walkForwardPlan, type Searcher, type SweepResult, type Walker } from "../src/research/search.js";
import { researchConclusion } from "../src/research/evaluation.js";

const flush = () => new Promise<void>((r) => setImmediate(r));
function fixture(real = false) {
  const r = new Research(mkdtempSync(join(tmpdir(), "quant-search-")));
  r.closed = true;
  const service = new ProjectService(r),
    bars = synthetic("BTCUSDT", "1h", 4320);
  const ds = r.saveDataset("受控搜索测试数据", "BTCUSDT", "1h", "controlled-test-fixture", bars, !real);
  const calls: { runId: string; input: any }[] = [];
  /** Same computation the lab worker performs, on the stored run. */
  const sweepOf: Searcher = async (runId, input) => {
    const run = r.store.get<RunRecord>("run", runId);
    return parameterSweep(run, r.store.get<StrategyRecord>("strategy", run.strategyId).definition, r.bars(ds), input);
  };
  let searcher: Searcher = sweepOf;
  service.attachSearcher((runId, input, signal) => {
    calls.push({ runId, input });
    return searcher(runId, input, signal);
  });
  const walks: { runId: string; input: any }[] = [];
  const walkOf: Walker = async (runId, input) => {
    const run = r.store.get<RunRecord>("run", runId);
    return walkForward(run, r.store.get<StrategyRecord>("strategy", run.strategyId).definition, r.bars(ds), input);
  };
  let walker: Walker = walkOf;
  service.attachWalker((runId, input, signal) => {
    walks.push({ runId, input });
    return walker(runId, input, signal);
  });
  const input = {
    submissionId: "project",
    name: "搜索型趋势研究",
    objective: "在开发区间搜索均线与突破参数并检验选择偏差",
    symbols: [ds.symbol],
    interval: ds.interval,
    from: ds.from,
    to: ds.to,
    datasetIds: [ds.id],
    mode: "protocol",
    search: { version: 1, grid: { fast: [5, 10, 20], slow: [30, 60, 90], entryPeriod: [10, 20, 40], exitPeriod: [5, 10] } },
    thresholds: { minClosedTrades: 1, minHoldoutDailyReturns: 1, maxDrawdownPct: "100", minExcessReturnPct: "-10000" },
  };
  const create = (extra: Record<string, unknown> = {}) => service.create({ ...input, ...extra }, "source-session");
  const control = (p: ResearchProject, action: string) =>
    service.control({ submissionId: `${action}-${p.id}-${p.revision}`, id: p.id, expectedRevision: p.revision, action });
  const read = (id: string) => r.store.get<ResearchProject>("project", id);
  const settle = () => {
    for (const run of r.store.list<RunRecord>("run"))
      if (run.status === "queued") {
        run.result = backtest(r.store.get<StrategyRecord>("strategy", run.strategyId).definition, run.config, r.bars(ds));
        run.status = "completed";
        run.progress = 100;
        run.computeMs = 10;
        r.store.put("run", run.id, run);
      }
  };
  const drive = async (
    id: string,
    stop: (p: ResearchProject) => boolean = (p) => ["completed", "waiting_input"].includes(p.status),
  ) => {
    for (let i = 0; i < 400; i++) {
      await flush();
      const p = read(id);
      if (stop(p)) return p;
      settle();
    }
    throw Error(`研究未收敛：${read(id).status} ${read(id).reason}`);
  };
  const close = async () => {
    await service.close();
    await r.close();
    rmSync(r.directory, { recursive: true, force: true });
  };
  return { r, service, ds, input, calls, walks, walkOf, setWalker: (w: Walker) => (walker = w), sweepOf, setSearcher: (s: Searcher) => (searcher = s), create, control, read, drive, close };
}

test("search protocol screens on development only, adds confirmed candidates and gates the conclusion on deflated Sharpe", async () => {
  const f = fixture(true);
  try {
    const draft = f.create();
    f.control(draft, "start");
    const p = await f.drive(draft.id);
    assert.equal(p.status, "completed", p.reason);
    const searches = p.searches!;
    assert.equal(searches.length, 2);
    assert.ok(searches.every((s) => s.status === "completed" && s.attempts === 1 && /^[a-f0-9]{64}$/.test(s.analysisHash!)));
    // Every sweep ran on the base candidate's development run and nothing later.
    for (const [i, s] of searches.entries()) {
      const e = p.experiments.find((e) => e.runId === s.runId)!,
        run = f.r.store.get<RunRecord>("run", s.runId!);
      assert.deepEqual([e.phase, e.candidateId], ["development", s.candidateId]);
      assert.equal(run.config.to, p.ranges.development.to);
      assert.equal(f.calls[i]!.runId, s.runId);
      assert.equal(f.calls[i]!.input.sortBy, "sharpe");
    }
    assert.deepEqual(searches.map((s) => s.combinations), [9, 6]);
    // Tuned candidates are ordinary candidates with their own exact experiments.
    const tuned = p.candidates.filter((c) => c.searchId);
    assert.ok(tuned.length >= 1 && tuned.length <= 2);
    for (const c of tuned) {
      const s = searches.find((s) => s.id === c.searchId)!,
        definition = f.r.store.get<StrategyRecord>("strategy", c.strategyId).definition;
      assert.equal(s.tunedCandidateId, c.id);
      assert.equal(c.parentId, s.candidateId);
      for (const [k, v] of Object.entries(s.best!.params)) assert.equal((definition as any)[k], v);
      // The confirmed number quoted for the search is the exact development result.
      const dev = p.experiments.find((e) => e.candidateId === c.id && e.phase === "development")!;
      assert.equal(dev.resultHash, s.best!.resultHash);
      assert.ok(p.experiments.some((e) => e.candidateId === c.id && e.phase === "validation" && e.status === "completed"));
    }
    assert.equal(p.budgetUsed.experiments, p.candidates.length * 2 + 2);
    // Gate: all trials counted, evaluated only on the final holdout.
    const check = p.searchCheck!;
    assert.equal(check.version, 2);
    assert.equal(check.searched, 15);
    assert.equal(check.trials, 15 + p.candidates.length);
    assert.ok(check.observations >= 30 && check.observations <= 36);
    assert.ok(check.dsr !== null && check.dsr >= 0 && check.dsr <= check.psr!);
    const extraPass =
      (check.pbo != null && check.pbo <= 0.5) ||
      (check.realityCheckP != null && check.realityCheckP <= 0.05);
    assert.equal(
      check.verdict,
      check.dsr! >= 0.95 && extraPass && (check.walkForward?.verdict ?? "pass") === "pass"
        ? "pass"
        : "insufficient",
    );
    assert.deepEqual(p.report!.search!.check, check);
    assert.match(p.report!.markdown, /参数搜索与选择偏差/);
    assert.ok(p.report!.limitations.some((s) => s.includes("紧缩 Sharpe")));
    if (check.verdict !== "pass") assert.notEqual(p.report!.conclusion, "supported");
    assert.equal(f.service.verifyReport(p.id).report!.hash, p.report!.hash);
    // More trials can only lower the deflated Sharpe.
    const runs = p.experiments.map((e) => f.r.store.get<RunRecord>("run", e.runId)),
      inflated = structuredClone(p);
    inflated.searches![0]!.combinations = 5000;
    assert.deepEqual(searchCheck(p, runs), check);
    assert.ok(searchCheck(inflated, runs)!.dsr! <= check.dsr!);
    assert.ok(searchCheck(inflated, runs)!.benchmarkSharpe! > check.benchmarkSharpe!);
    // A report whose gate was edited no longer verifies, even with a recomputed hash.
    const forged = f.read(p.id);
    forged.searchCheck = { ...check, dsr: 0.999, verdict: "pass" };
    forged.report!.search!.check = forged.searchCheck;
    const { hash: _h, markdown, ...body } = forged.report!;
    forged.report!.hash = hash({ ...body, markdown });
    f.r.store.put("project", forged.id, forged);
    assert.throws(() => f.service.verifyReport(p.id), /选择偏差检验/);
  } finally {
    await f.close();
  }
});

test("a passing gate is required for a supported conclusion and backups carry the search record", async () => {
  const f = fixture(true);
  const empty = new Research(mkdtempSync(join(tmpdir(), "quant-search-restore-")));
  empty.closed = true;
  try {
    const draft = f.create();
    f.control(draft, "start");
    const p = await f.drive(draft.id);
    const pass = { ...p.searchCheck!, verdict: "pass" as const },
      other = { ...p.searchCheck!, verdict: "insufficient" as const };
    const withGate = (c: typeof pass | typeof other) => researchConclusion({ ...p, searchCheck: c }, false);
    assert.notEqual(withGate(other), "supported");
    // The gate never upgrades a result the ordinary thresholds do not support.
    const { search: _search, selectionBias: _bias, ...protocol } = p.protocol;
    const { searchCheck: _check, ...rest } = p;
    const plain = researchConclusion({ ...rest, protocol }, false);
    assert.equal(withGate(pass), plain);
    const backup = exportBackup(f.r),
      bad = structuredClone(backup);
    (bad.objects.project![0] as ResearchProject).searches![0]!.candidateId = "missing";
    const { hash: _old, ...body } = bad;
    bad.hash = hash(body);
    assert.throws(() => restoreBackup(empty, { submissionId: "bad", backup: bad }), /参数搜索引用无效/);
    restoreBackup(empty, { submissionId: "restore", backup });
    const restored = empty.store.get<ResearchProject>("project", p.id);
    assert.equal(restored.report!.hash, p.report!.hash);
    assert.deepEqual(restored.searches, p.searches);
  } finally {
    await f.close();
    await empty.close();
    rmSync(empty.directory, { recursive: true, force: true });
  }
});

test("pausing discards an in-flight search, resuming recomputes it, and a busy worker is not an attempt", async () => {
  const f = fixture();
  try {
    const pending: { resolve: (v: SweepResult) => void; reject: (e: unknown) => void; runId: string; input: any; signal: AbortSignal }[] = [];
    f.setSearcher((runId, input, signal) => new Promise((resolve, reject) => pending.push({ resolve, reject, runId, input, signal })));
    const draft = f.create();
    f.control(draft, "start");
    let p = await f.drive(draft.id, (p) => pending.length === 1);
    assert.equal(p.status, "waiting_job");
    assert.equal(p.searches![0]!.status, "running");
    f.control(f.read(p.id), "pause");
    assert.equal(pending[0]!.signal.aborted, true);
    // A late result from the cancelled computation changes nothing.
    pending[0]!.resolve(await f.sweepOf(pending[0]!.runId, pending[0]!.input, pending[0]!.signal));
    await flush();
    await flush();
    p = f.read(p.id);
    assert.equal(p.status, "paused");
    assert.equal(p.searches![0]!.status, "running");
    assert.equal(p.candidates.length, 2);
    f.control(p, "resume");
    p = await f.drive(p.id, () => pending.length === 2);
    assert.equal(p.searches![0]!.attempts, 2);
    // Occupied analysis worker: deferred without spending an attempt.
    pending[1]!.reject(new QuantError("LAB_BUSY", "已有研究分析正在计算"));
    await flush();
    await flush();
    p = f.read(p.id);
    assert.equal(p.searches![0]!.attempts, 1);
    assert.equal(p.status, "waiting_job");
    f.setSearcher(f.sweepOf);
    (f.service as any).searchRetryAt.clear();
    (f.service as any).schedule();
    p = await f.drive(p.id);
    assert.equal(p.status, "completed", p.reason);
    assert.ok(p.searches!.every((s) => s.status === "completed"));
  } finally {
    await f.close();
  }
});

test("a search that keeps failing falls back to the original parameters and says so", async () => {
  const f = fixture();
  try {
    f.setSearcher(async () => {
      throw new QuantError("LAB_TIMEOUT", "研究分析超过计算时长上限");
    });
    const draft = f.create({ candidates: [strategySchema.parse({ symbols: ["BTCUSDT"], interval: "1h", template: "sma_cross", fast: 20, slow: 60 })], budget: { experiments: 8 } });
    f.control(draft, "start");
    let p = await f.drive(draft.id);
    for (let attempt = 1; attempt <= 3; attempt++) {
      assert.equal(p.status, "waiting_input");
      assert.equal(p.searches![0]!.status, "failed");
      assert.equal(p.searches![0]!.attempts, attempt);
      assert.match(p.error, /计算时长/);
      f.control(p, "resume");
      p = await f.drive(p.id);
    }
    assert.equal(p.status, "completed", p.reason);
    assert.equal(p.candidates.length, 1);
    assert.equal(p.searchCheck!.searched, 0);
    assert.equal(p.searchCheck!.verdict, "insufficient");
    assert.ok(p.report!.limitations.some((s) => s.includes("未做参数搜索")));
    assert.notEqual(p.report!.conclusion, "supported");
  } finally {
    await f.close();
  }
});

test("expression candidates are searched over their period constants; unsupported risk is skipped", async () => {
  const f = fixture();
  try {
    const expr = strategySchema.parse({
      symbols: ["BTCUSDT"],
      interval: "1h",
      template: "expr",
      rules: { version: 1, entry: "cross_above(ema(close, 12), ema(close, 26))", exit: "cross_below(ema(close, 12), ema(close, 26))" },
    });
    const draft = f.create({ candidates: [expr], budget: { experiments: 8 } });
    f.control(draft, "start");
    const p = await f.drive(draft.id);
    assert.equal(p.status, "completed", p.reason);
    const [s] = p.searches!;
    assert.equal(s!.status, "completed");
    assert.deepEqual(s!.grid, { periods: { "12": [6, 9, 12, 18, 24], "26": [13, 20, 26, 39, 52] } });
    assert.equal(s!.combinations, 25);
    const rules = (s!.best!.params as { rules: { entry: string; exit: string } }).rules;
    assert.match(rules.entry, /^cross_above\(ema\(close, \d+\), ema\(close, \d+\)\)$/);
    // Entry and exit share constants, so they are replaced together.
    assert.equal(rules.exit, rules.entry.replace("cross_above", "cross_below"));
    if (s!.tunedCandidateId) {
      const tuned = p.candidates.find((c) => c.id === s!.tunedCandidateId)!,
        definition = f.r.store.get<StrategyRecord>("strategy", tuned.strategyId).definition;
      assert.deepEqual({ entry: definition.rules!.entry, exit: definition.rules!.exit }, { entry: rules.entry, exit: rules.exit });
      assert.equal(p.experiments.find((e) => e.candidateId === tuned.id && e.phase === "development")!.resultHash, s!.best!.resultHash);
    }
    assert.equal(p.searchCheck!.searched, 25);
    assert.equal(f.service.verifyReport(p.id).report!.hash, p.report!.hash);
    // Risk options the screening kernel does not model: evaluated as given, never searched.
    const calls = f.calls.length,
      second = f.create({
        submissionId: "trailing",
        candidates: [expr],
        budget: { experiments: 8 },
        config: { risk: { trailingStopPct: "5" } },
      });
    f.control(second, "start");
    const q = await f.drive(second.id);
    assert.equal(q.status, "completed", q.reason);
    assert.deepEqual(q.searches!.map((s) => [s.status, s.reason]), [["skipped", "ATR/移动/时间止损与波动率仓位暂不支持参数搜索"]]);
    assert.equal(f.calls.length, calls);
    assert.equal(q.budgetUsed.experiments, 4);
    const parse = (extra: object) => projectInput.safeParse({ ...f.input, ...extra });
    assert.equal(
      parse({ robustness: { version: 1, costMultipliers: [2], parameterShiftPct: 20, walkForwardFolds: 2, minPassRatePct: 50 }, budget: { experiments: 48 } }).success,
      true,
    );
    assert.match(JSON.stringify(parse({ budget: { experiments: 8 } }).error?.issues), /至少需要 10 个实验/);
    assert.equal(parse({}).success, true);
    assert.equal(parse({ search: { version: 1, minDsr: 0.2 } }).success, false);
    // Periods that cannot trade within the development range are dropped from the grid.
    const sma = strategySchema.parse({ symbols: ["BTCUSDT"], interval: "1h", template: "sma_cross", fast: 20, slow: 60 }),
      grid = searchGrid(sma, projectInput.parse(f.input).search!, 150);
    assert.deepEqual(grid.grid, { fast: [5, 10, 20], slow: [30] });
    assert.equal(grid.size, 3);
    assert.ok(searchGrid(sma, projectInput.parse({ ...f.input, search: { version: 1 } }).search!, 100000).size > 200);
  } finally {
    await f.close();
  }
});

test("a walk-forward protocol repeats the search procedure on the development range and can only tighten the gate", async () => {
  const f = fixture(true);
  try {
    const draft = f.create({ search: { ...f.input.search, walkForward: { folds: 4 } } });
    f.control(draft, "start");
    const p = await f.drive(draft.id);
    assert.equal(p.status, "completed", p.reason);
    const dev = Math.round((p.ranges.development.to - p.ranges.development.from) / 3600000) + 1,
      test = Math.floor(dev / 6);
    assert.equal(f.walks.length, 2);
    for (const w of f.walks) {
      assert.deepEqual(
        [w.input.mode, w.input.trainBars, w.input.testBars, w.input.maxFolds, "top" in w.input],
        ["rolling", test * 2, test, 4, false],
      );
      assert.equal(w.input.sortBy, "sharpe");
    }
    for (const s of p.searches!) {
      assert.equal(s.walkForward!.status, "completed");
      assert.equal(s.walkForward!.folds, 4);
      assert.match(s.walkForward!.analysisHash!, /^[a-f0-9]{64}$/);
      // The walk-forward never looks beyond the development range.
      const run = f.r.store.get<RunRecord>("run", s.runId!);
      assert.equal(run.config.to, p.ranges.development.to);
    }
    const check = p.searchCheck!,
      wf = check.walkForward!;
    assert.ok(wf && wf.folds === 4 && wf.minEfficiency === 0.5);
    const ok = wf.oosReturnPct !== null && wf.oosReturnPct > 0 && wf.efficiency !== null && wf.efficiency >= 0.5;
    assert.equal(wf.verdict, ok ? "pass" : "insufficient");
    if (wf.verdict !== "pass") assert.equal(check.verdict, "insufficient");
    assert.match(p.report!.markdown, /前推：样本外收益/);
    assert.ok(p.report!.limitations.some((x) => x.includes("前推在开发区间内重复")));
    assert.equal(f.service.verifyReport(p.id).report!.hash, p.report!.hash);
    // Recomputing from the stored facts reproduces the gate; a failing walk-forward blocks a pass.
    const runs = p.experiments.map((e) => f.r.store.get<RunRecord>("run", e.runId));
    assert.deepEqual(searchCheck(p, runs), check);
    const bad = structuredClone(p);
    for (const s of bad.searches!) s.walkForward = { ...s.walkForward!, oosReturnPct: -3 };
    const worse = searchCheck(bad, runs)!;
    assert.equal(worse.walkForward!.verdict, "insufficient");
    assert.equal(worse.verdict, "insufficient");
    assert.equal(worse.dsr, check.dsr);
    for (const s of bad.searches!) s.walkForward = { status: "skipped", reason: "数据不足" };
    assert.match(searchCheck(bad, runs)!.walkForward!.reason, /前推未能完成：数据不足/);
    // A protocol without walk-forward carries no such field.
    const plain = structuredClone(p);
    delete plain.protocol.search!.walkForward;
    assert.equal("walkForward" in searchCheck(plain, runs)!, false);
  } finally {
    await f.close();
  }
});

test("walk-forward windows derive from the development length and short data is recorded, not retried", async () => {
  const f = fixture();
  try {
    const draft = f.create({ search: { ...f.input.search, walkForward: { folds: 12 } } });
    const short = structuredClone(draft);
    short.ranges.development.to = short.ranges.development.from + 100 * 3600000;
    const plan = walkForwardPlan(short);
    assert.ok(plan && "reason" in plan && /不足 25 根/.test(plan.reason));
    assert.ok(walkForwardPlan(draft) && "input" in walkForwardPlan(draft)!);
    assert.equal(walkForwardPlan({ ...draft, protocol: { ...draft.protocol, search: { ...draft.protocol.search!, walkForward: undefined } } }), null);
    // Deterministic shortage reported by the analysis is a recorded fact; other failures are retried.
    f.setWalker(async () => {
      throw new QuantError("WF_FOLDS", "数据不足以形成一个训练+测试窗口，请缩短窗口");
    });
    f.control(draft, "start");
    const p = await f.drive(draft.id);
    assert.equal(p.status, "completed", p.reason);
    assert.ok(p.searches!.every((s) => s.status === "completed" && s.attempts === 1 && s.walkForward!.status === "skipped"));
    assert.match(p.searchCheck!.walkForward?.reason ?? "", /前推未能完成/);
    assert.equal(p.searchCheck!.verdict, "insufficient");
    assert.notEqual(p.report!.conclusion, "supported");
  } finally {
    await f.close();
  }
});

test("a walk-forward that fails is recorded as a failed search attempt", async () => {
  const f = fixture();
  try {
    f.setWalker(async () => {
      throw new QuantError("LAB_TIMEOUT", "研究分析超过计算时长上限");
    });
    const draft = f.create({
      search: { ...f.input.search, walkForward: { folds: 4 } },
      candidates: [strategySchema.parse({ symbols: ["BTCUSDT"], interval: "1h", template: "sma_cross", fast: 20, slow: 60 })],
      budget: { experiments: 8 },
    });
    f.control(draft, "start");
    let p = await f.drive(draft.id);
    assert.equal(p.status, "waiting_input");
    assert.equal(p.searches![0]!.status, "failed");
    assert.equal(p.searches![0]!.attempts, 1);
    assert.match(p.error, /计算时长/);
  } finally {
    await f.close();
  }
});
