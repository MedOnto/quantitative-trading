import test from "node:test";
import assert from "node:assert/strict";
import { backtest, ENGINE_VERSION } from "../src/engine/backtest.js";
import { biasCheck, biasInput, truncationCheck, warmupSensitivity, type Trace } from "../src/research/bias.js";
import { labToolInput, labToolView } from "../src/host/lab-tool.js";
import { historyRequired } from "../src/domain/conditions.js";
import { configInput, strategySchema } from "../src/domain/schemas.js";
import { DEFAULT_RULES, type Bar, type RunConfig, type RunRecord, type Strategy } from "../src/domain/contracts.js";
import { STRATEGY_CATALOG } from "../src/domain/strategy-catalog.js";

function series(symbol: string, count: number, seed: number, drift = 0): Bar[] {
  let x = seed,
    p = 100;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: count }, (_, i) => {
    const open = p;
    p = Math.max(1, p * (1 + (rnd() - 0.5) * 0.04 + drift));
    return {
      symbol,
      time: Date.UTC(2024, 0, 1) + i * 3600000,
      open: open.toFixed(4),
      high: (Math.max(open, p) * (1 + rnd() * 0.01)).toFixed(4),
      low: (Math.min(open, p) * (1 - rnd() * 0.01)).toFixed(4),
      close: p.toFixed(4),
      volume: (100000 + rnd() * 5000).toFixed(2),
    };
  });
}
const SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT", "BNBUSDT", "XRPUSDT"];
const data = Object.fromEntries(SYMBOLS.map((s, i) => [s, series(s, 1500, 7 + i * 13, (i - 2) * 0.0004)]));
const btc = data.BTCUSDT!;
const strat = (x: object, symbols = ["BTCUSDT"]) => strategySchema.parse({ symbols, interval: "1h", ...x }) as Strategy;
const cfg = (risk: object = {}, symbols = ["BTCUSDT"]): RunConfig => ({
  ...configInput.parse({ risk: { weightPct: "30", maxSymbolPct: "40", maxExposurePct: "100", maxPositions: 5, ...risk } }),
  rules: Object.fromEntries(symbols.map((s) => [s, DEFAULT_RULES])),
  from: btc[0]!.time,
  to: btc.at(-1)!.time,
  engineVersion: ENGINE_VERSION,
});
const record = (s: Strategy, c: RunConfig, bars: Bar[]): RunRecord => ({
  id: "run-1",
  strategyId: "s-1",
  datasetIds: [],
  config: c,
  status: "completed",
  progress: 100,
  createdAt: "2024-01-01T00:00:00.000Z",
  manifestHash: "m".repeat(64),
  result: backtest(s, c, bars),
});
const input = (x: object = {}) => biasInput.parse({ runId: "run-1", ...x });

test("every catalog strategy reproduces and is invariant to truncation", () => {
  let traded = 0;
  for (const entry of STRATEGY_CATALOG) {
    const symbols = entry.minSymbols ? SYMBOLS : ["BTCUSDT"],
      s = strat(entry.definition, symbols),
      c = cfg({ ...(entry.risk ?? {}), ...(entry.minSymbols ? { weightPct: "30", maxSymbolPct: "34" } : {}) }, symbols),
      bars = symbols.flatMap((x) => data[x]!),
      r = biasCheck(record(s, c, bars), s, bars, input({ cuts: [0.5, 0.85], maxSamples: 300 }));
    assert.equal(r.reproduced, true, entry.id);
    assert.equal(r.truncation.lookaheadFree, true, `${entry.id}: ${JSON.stringify(r.truncation.cuts)}`);
    assert.equal(r.passed, true, entry.id);
    assert.equal(r.truncation.cuts.length, 2);
    traded += r.truncation.cuts.at(-1)!.fillsCompared > 0 ? 1 : 0;
  }
  assert.ok(traded >= 10, `only ${traded} catalog strategies had fills to compare`);
});

test("a runner that peeks at later bars is caught at the first differing record", () => {
  const s = strat({ template: "sma_cross", fast: 10, slow: 40 }),
    c = cfg(),
    full = backtest(s, c, btc).state,
    cut = btc[900]!.time;
  assert.ok(full.fills.filter((f) => f.at <= cut).length > 4);
  // Honest replay passes.
  const honest = (to: number): Trace => backtest(s, { ...c, to }, btc.filter((b) => b.time <= to)).state;
  assert.equal(truncationCheck(full, [cut], honest)[0]!.identical, true);
  // A strategy whose earlier fills depend on how much data exists (here: a
  // price nudged by the data length) cannot be a prefix of the full run.
  const peeking = (to: number): Trace => {
    const t = honest(to);
    return { ...t, fills: t.fills.map((f, i) => (i === 3 ? { ...f, price: `${f.price}1` } : f)) };
  };
  const [bad] = truncationCheck(full, [cut], peeking);
  assert.equal(bad!.identical, false);
  assert.deepEqual({ kind: bad!.firstDifference!.kind, index: bad!.firstDifference!.index }, { kind: "fill", index: 3 });
  // Extra records that the full run never produced are also violations.
  const inventing = (to: number): Trace => {
    const t = honest(to);
    return { ...t, decisions: [...t.decisions, { id: "x", at: to, symbol: "BTCUSDT", code: "SIGNAL", reason: "" }] };
  };
  assert.equal(truncationCheck(full, [cut], inventing)[0]!.firstDifference!.kind, "decision");
  // Tampering with the stored result breaks reproduction.
  const run = record(s, c, btc);
  run.result = { ...run.result!, hash: "0".repeat(64) };
  const r = biasCheck(run, s, btc, input());
  assert.equal(r.reproduced, false);
  assert.equal(r.passed, false);
});

test("warm-up sensitivity separates windowed from recursive indicators", () => {
  const c = cfg(),
    run = (s: Strategy, bars = btc) =>
      warmupSensitivity(s, historyRequired(s, c.risk), bars, c.from, c.to, [2, 4], 2000);
  const template = run(strat({ template: "sma_cross", fast: 10, slow: 40 }));
  assert.equal(template.applicable, false);
  // Fixed windows do not depend on earlier history at all.
  const windowed = run(
    strat({ template: "expr", rules: { version: 1, entry: "cross_above(sma(close, 10), sma(close, 40))", exit: "close < lowest(low, 10)" } }),
  );
  assert.ok(windowed.applicable && windowed.stable);
  assert.ok(windowed.applicable && windowed.rows.every((r) => r.compared > 500 && r.flipRatePct === 0));
  // An EMA seeded inside the window differs measurably from one with more history.
  const bars = SYMBOLS.flatMap((x) => data[x]!),
    recursive = run(
      strat({ template: "rotation", rotation: { version: 1, score: "ema(close, 20)", top: 2, every: 24 } }, SYMBOLS),
      bars,
    );
  assert.ok(recursive.applicable);
  if (recursive.applicable) {
    const d = recursive.rows[0]!.maxScoreRelativeDiff!;
    assert.ok(d > 0 && d < 0.01, `relative difference ${d}`);
    assert.ok(recursive.rows[1]!.compared < recursive.rows[0]!.compared);
  }
  const exact = run(strat({ template: "rotation", rotation: { version: 1, score: "roc(close, 48)", top: 2, every: 24 } }, SYMBOLS), bars);
  assert.ok(exact.applicable && exact.rows[0]!.maxScoreRelativeDiff === 0);
});

test("the report is deterministic and exposed through the lab tool view", () => {
  const s = strat({ template: "expr", rules: { version: 1, entry: "cross_above(ema(close, 12), ema(close, 26)) and adx(14) > 20", exit: "cross_below(ema(close, 12), ema(close, 26))" } }),
    c = cfg(),
    run = record(s, c, btc),
    a = biasCheck(run, s, btc, input()),
    b = biasCheck(run, s, btc, input());
  assert.equal(a.hash, b.hash);
  assert.equal(a.truncation.cuts.length, 3);
  assert.ok(a.warmup.applicable && a.warmup.samples > 1000);
  const parsed = labToolInput.parse({ action: "bias-check", input: { runId: "run-1" } }),
    view = labToolView(parsed.action, a, parsed.offset, parsed.limit);
  assert.equal(view.analysisHash, a.hash);
  assert.equal((view.result as { passed: boolean }).passed, true);
  assert.throws(() => biasInput.parse({ runId: "run-1", cuts: [1] }));
});

test("the result view renders verdicts, cut rows and warm-up rows", async () => {
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { createElement } = await import("react");
  const { LabResult } = await import("../src/client/lab-results.js");
  const s = strat({ template: "expr", rules: { version: 1, entry: "cross_above(ema(close, 12), ema(close, 26))", exit: "cross_below(ema(close, 12), ema(close, 26))" } }),
    c = cfg(),
    html = (x: unknown) => renderToStaticMarkup(createElement(LabResult, { action: "bias-check", result: x }));
  const page = html(biasCheck(record(s, c, btc), s, btc, input()));
  assert.match(page, /截断不变/);
  assert.match(page, /逐笔一致/);
  assert.match(page, /翻转率/);
  const t = strat({ template: "breakout", entryPeriod: 20, exitPeriod: 10 });
  assert.match(html(biasCheck(record(t, c, btc), t, btc, input())), /预热敏感性不适用/);
});
