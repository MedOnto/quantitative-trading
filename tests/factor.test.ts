import test from "node:test";
import assert from "node:assert/strict";
import { ENGINE_VERSION } from "../src/engine/backtest.js";
import { factorInput, factorReport } from "../src/research/factor.js";
import { labToolView } from "../src/host/lab-tool.js";
import { ColumnEvaluator, compile } from "../src/domain/dsl.js";
import { FACTOR_LIBRARY } from "../src/domain/factor-library.js";
import { toColumns } from "../src/engine/sweep.js";
import { configInput, strategySchema } from "../src/domain/schemas.js";
import { QuantError } from "../src/domain/schemas.js";
import type { Bar, RunConfig, RunRecord, Strategy } from "../src/domain/contracts.js";

const HOUR = 3600000,
  T0 = Date.UTC(2024, 0, 1);
function noisy(symbol: string, count: number, seed: number, drift: number): Bar[] {
  let x = seed,
    p = 100;
  const rnd = () => (x = (x * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: count }, (_, i) => {
    const open = p;
    p = Math.max(1, p * (1 + (rnd() - 0.5) * 0.04 + drift));
    return {
      symbol,
      time: T0 + i * HOUR,
      open: open.toFixed(4),
      high: (Math.max(open, p) * (1 + rnd() * 0.01)).toFixed(4),
      low: (Math.min(open, p) * (1 - rnd() * 0.01)).toFixed(4),
      close: p.toFixed(4),
      volume: (100000 + rnd() * 5000).toFixed(2),
    };
  });
}
const SYMBOLS = ["AAAUSDT", "BBBUSDT", "CCCUSDT", "DDDUSDT", "EEEUSDT", "FFFUSDT"];
/** Persistent per-symbol drift: yesterday's winners really do keep winning. */
const trending = SYMBOLS.flatMap((s, i) => noisy(s, 900, 11 + i * 17, (i - 2.5) * 0.002));
const strat = (extra: object = {}, symbols = SYMBOLS) =>
  strategySchema.parse({ symbols, interval: "1h", template: "sma_cross", fast: 5, slow: 20, ...extra }) as Strategy;
const record = (bars: Bar[]): RunRecord =>
  ({
    id: "run-1",
    strategyId: "s-1",
    datasetIds: [],
    config: {
      ...configInput.parse({}),
      rules: {},
      from: Math.min(...bars.map((b) => b.time)),
      to: Math.max(...bars.map((b) => b.time)),
      engineVersion: ENGINE_VERSION,
    } as RunConfig,
    status: "completed",
    progress: 100,
    createdAt: "2024-01-01T00:00:00.000Z",
    manifestHash: "m".repeat(64),
  }) as RunRecord;
const report = (bars: Bar[], input: object, s = strat()) => factorReport(record(bars), s, bars, { runId: "run-1", ...input });

test("every library factor is a valid series expression that evaluates on real-looking data", () => {
  assert.ok(FACTOR_LIBRARY.length >= 30);
  assert.equal(new Set(FACTOR_LIBRARY.map((f) => f.id)).size, FACTOR_LIBRARY.length);
  const bars = noisy("AAAUSDT", 600, 5, 0.0003),
    cols = new ColumnEvaluator(toColumns(bars, "1h"));
  for (const f of FACTOR_LIBRARY) {
    const values = cols.series(compile(f.expr, "series")),
      finite = [...values].filter(Number.isFinite).length;
    assert.ok(finite > 300, `${f.id} 只有 ${finite} 个有效值`);
    assert.ok(f.name && f.family && f.idea);
  }
});

test("a persistent-drift factor earns a positive IC, its mirror the opposite, and quantiles rise with the factor", () => {
  const up = report(trending, { expr: "roc(close, 20)", horizons: [1, 5], quantiles: 3 }),
    down = report(trending, { expr: "-roc(close, 20)", horizons: [1, 5], quantiles: 3 });
  for (const [i, h] of up.horizons.entries()) {
    assert.ok(h.ic.mean! > 0.1, `IC ${h.ic.mean}`);
    assert.ok(h.rankIc.mean! > 0.1);
    assert.ok(h.longShort.meanPct! > 0);
    assert.ok(h.quantileReturnPct[2]! > h.quantileReturnPct[0]!);
    assert.ok(h.monotonicity! > 0);
    // Mirroring the factor flips every correlation and the long-short spread.
    assert.ok(Math.abs(h.ic.mean! + down.horizons[i]!.ic.mean!) < 1e-5);
    assert.ok(Math.abs(h.longShort.meanPct! + down.horizons[i]!.longShort.meanPct!) < 1e-3);
  }
  // Overlapping holding periods leave far fewer independent dates for the t statistic.
  const five = up.horizons[1]!;
  assert.ok(five.ic.independentDates < five.ic.dates / 3);
  assert.ok(up.series.cumulative.at(-1)!.longShort > 1);
  assert.equal(up.primaryHorizon, 1);
});

test("signal at the close is paired with the return from the next open, and persistence is measured", () => {
  // Cross-sectional order flips every bar; only the next-open return lines up with the factor.
  const bars: Bar[] = [];
  for (const [k, s] of ["AAAUSDT", "BBBUSDT", "CCCUSDT"].entries()) {
    const w = k + 1;
    let open = 100;
    for (let j = 0; j < 80; j++) {
      const next = open * (1 + w * 0.01 * (j % 2 ? -1 : 1));
      bars.push({
        symbol: s,
        time: T0 + j * HOUR,
        open: open.toFixed(6),
        high: (Math.max(open, next) * 1.001).toFixed(6),
        low: (Math.min(open, next) * 0.999).toFixed(6),
        close: next.toFixed(6),
        volume: (10 + w * (j % 2 ? 1 : -1)).toFixed(6),
      });
      open = next;
    }
  }
  const strategy = strat({}, ["AAAUSDT", "BBBUSDT", "CCCUSDT"]),
    r = report(bars, { expr: "volume", horizons: [1], quantiles: 3 }, strategy);
  // Factor at the close of bar j = 10 + w·s(j+1); the next open→open return is bar j+1's own move, w·0.01·s(j+1).
  // Pairing it with bar j's own move instead would give an IC of −1.
  assert.equal(r.horizons[0]!.ic.mean, 1);
  assert.equal(r.horizons[0]!.rankIc.mean, 1);
  assert.equal(r.horizons[0]!.ic.hitRate, 1);
  assert.equal(r.horizons[0]!.monotonicity, 1);
  // The order reverses on every bar: no persistence, and the top group is replaced each time.
  assert.equal(r.turnover.rankAutocorrelation, -1);
  assert.equal(r.turnover.topGroup, 1);
  assert.equal(r.turnover.bottomGroup, 1);
  const steady = report(bars, { expr: "sma(volume, 2) * 0 + 1", horizons: [1], quantiles: 3 }, strategy);
  assert.equal(steady.horizons[0]!.ic.mean, null);
});

test("holes in the data invalidate the holding periods that cross them and the report stays deterministic", () => {
  const full = report(trending, { factorId: "mom-20", horizons: [3] }),
    again = report(trending, { factorId: "mom-20", horizons: [3] });
  assert.equal(full.hash, again.hash);
  const holed = trending.filter((b) => !(b.symbol === "CCCUSDT" && b.time >= T0 + 400 * HOUR && b.time < T0 + 410 * HOUR)),
    r = report(holed, { factorId: "mom-20", horizons: [3] });
  assert.ok(r.horizons[0]!.ic.dates > 0 && r.horizons[0]!.ic.dates <= full.horizons[0]!.ic.dates);
  assert.notEqual(r.hash, full.hash);
  assert.equal(full.factorId, "mom-20");
  assert.equal(full.expressionSource, "library");
  assert.ok(full.limitations.some((l) => l.includes("多重检验")));
});

test("inputs are validated and a rotation source supplies its own score", () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return e instanceof QuantError ? e.code : "ZOD";
    }
    return "NONE";
  };
  assert.equal(code(() => report(trending, { expr: "roc(close, 5)", factorId: "mom-5" })), "ZOD");
  assert.equal(code(() => report(trending, {})), "FACTOR_EXPR");
  assert.equal(code(() => report(trending, { expr: "roc(close," })), "FACTOR_EXPR");
  assert.equal(code(() => report(trending, { factorId: "nope" })), "FACTOR_ID");
  assert.equal(code(() => report(trending, { expr: "roc(close, 5)", quantiles: 6 })), "NONE");
  assert.equal(code(() => report(trending, { expr: "roc(close, 5)", quantiles: 7 })), "FACTOR_SYMBOLS");
  const two = trending.filter((b) => b.symbol === "AAAUSDT" || b.symbol === "BBBUSDT");
  assert.equal(code(() => report(two, { expr: "roc(close, 5)" })), "FACTOR_SYMBOLS");
  assert.equal(code(() => report(trending, { expr: "roc(close, 5)", quantiles: 10 })), "FACTOR_SYMBOLS");
  assert.equal(factorInput.parse({ runId: "x" }).quantiles, 5);
  const rotation = strat({
    template: "rotation",
    fast: undefined,
    slow: undefined,
    rotation: { version: 1, score: "roc(close, 10)", top: 2, every: 4 },
  });
  const r = report(trending, { horizons: [1] }, rotation);
  assert.equal(r.expressionSource, "rotation");
  assert.equal(r.expression, "roc(close, 10)");
});

test("the tool view bounds the series, keeps statistics whole and reports the analysis hash", () => {
  const r = report(trending, { factorId: "mom-10", horizons: [1] }),
    view = labToolView("factor-report", r, 0, 40) as any;
  assert.equal(view.analysisHash, r.hash);
  assert.equal("hash" in view.result, false);
  assert.equal(view.result.series.ic.length, 40);
  assert.equal(view.view.totalIcPoints, r.series.ic.length);
  assert.deepEqual(view.result.horizons, r.horizons);
});
