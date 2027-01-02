import test from "node:test";
import assert from "node:assert/strict";
import { backtest, ENGINE_VERSION } from "../src/engine/backtest.js";
import {
  assertLedger,
  D,
  execute,
  ingestBatch,
  initialState,
  intent,
} from "../src/engine/core.js";
import { configInput, strategySchema } from "../src/domain/schemas.js";
import {
  DEFAULT_RULES,
  type Bar,
  type RunConfig,
} from "../src/domain/contracts.js";
const strategy = strategySchema.parse({
  template: "sma_cross",
  symbols: ["BTCUSDT"],
  interval: "1h",
  fast: 2,
  slow: 3,
});
const config: RunConfig = {
  ...configInput.parse({
    initialCash: "1000",
    risk: {
      weightPct: "50",
      maxSymbolPct: "100",
      maxExposurePct: "100",
      dailyLossPct: "100",
      maxDrawdownPct: "100",
      stopLossPct: "0",
      takeProfitPct: "0",
    },
    costs: { feeBps: "10", slippageBps: "0", participationPct: "0" },
  }),
  rules: {
    BTCUSDT: {
      ...DEFAULT_RULES,
      stepSize: "0.01",
      minQty: "0.01",
      minNotional: "0",
    },
  },
  engineVersion: ENGINE_VERSION,
};
const values = [10, 9, 8, 9, 12, 13, 8, 7, 10, 12];
const bars: Bar[] = values.map((close, i) => ({
  symbol: "BTCUSDT",
  time: Date.UTC(2025, 0, 1) + i * 3600000,
  open: String(values[Math.max(0, i - 1)]),
  close: String(close),
  high: String(Math.max(values[Math.max(0, i - 1)]!, close) + 1),
  low: String(Math.min(values[Math.max(0, i - 1)]!, close) - 1),
  volume: "10000",
}));
test("next-bar fills, fees and moving-average cost reconcile to hand-calculated cash", () => {
  const result = backtest(strategy, config, bars);
  const [buy, sell] = result.state.fills;
  assert.equal(buy?.side, "BUY");
  assert.equal(buy.price, "12");
  assert.equal(buy.quantity, "41.66");
  assert.equal(buy.fee, "0.49992");
  assert.equal(buy.at, bars[5]!.time);
  assert.equal(buy.signalAt, bars[5]!.time);
  assert.equal(sell?.side, "SELL");
  assert.equal(sell.price, "8");
  assert.equal(sell.realizedPnl, "-167.4732");
  assertLedger(result.state, "1000");
  assert.equal(
    D(result.state.cash)
      .plus(result.state.positions.BTCUSDT?.cost ?? 0)
      .toFixed(),
    "832.5268",
  );
  assert.equal(result.metrics.sharpe, null);
});
test("replay has stable result hash and future prices/volume do not alter earlier fills", () => {
  const original = backtest(strategy, config, bars),
    repeat = backtest(strategy, config, bars);
  assert.equal(original.hash, repeat.hash);
  const changed = structuredClone(bars);
  for (const b of changed.slice(8)) {
    b.open = "100";
    b.high = "200";
    b.low = "50";
    b.close = "150";
    b.volume = "1";
  }
  const future = backtest(strategy, config, changed);
  assert.deepEqual(
    original.state.fills.filter((f) => f.at < bars[8]!.time),
    future.state.fills.filter((f) => f.at < bars[8]!.time),
  );
  const liquidityConfig = {
    ...config,
    costs: { ...config.costs, participationPct: "1" },
  };
  const lowVolume = structuredClone(bars);
  lowVolume[5]!.volume = "0";
  assert.equal(
    backtest(strategy, liquidityConfig, lowVolume).state.fills[0]?.at,
    bars[5]!.time,
  );
});
test("risk, quantity, liquidity and duplicate position rejection preserve balances", () => {
  const st = initialState("1000"),
    bar = bars[0]!,
    i = intent(st, bar, "BUY", "fixture", bar.time);
  execute(
    st,
    { ...config, costs: { ...config.costs, participationPct: "1" } },
    i,
    "10",
    "1",
    bar.time,
  );
  assert.equal(st.cash, "1000");
  assert.equal(st.decisions.at(-1)?.code, "LIQUIDITY_LIMIT");
  const next = intent(st, bar, "BUY", "fixture", bar.time);
  execute(st, config, next, "10", "10000", bar.time);
  const cash = st.cash;
  execute(st, config, next, "10", "10000", bar.time);
  assert.equal(st.cash, cash);
  assert.equal(st.fills.length, 1);
  assert.equal(st.decisions.at(-1)?.code, "DUPLICATE_POSITION");
  assertLedger(st, "1000");
  st.cash = "999";
  assert.throws(() => assertLedger(st, "1000"), /账本不一致/);
});
test("gap stop executes at worse opening price; stop wins ambiguous same-bar take", () => {
  const c = {
      ...config,
      risk: { ...config.risk, stopLossPct: "5", takeProfitPct: "10" },
    },
    data = structuredClone(bars);
  data[5]!.low = "12";
  data[5]!.high = "13";
  data[6]!.open = "8";
  data[6]!.low = "7";
  data[6]!.high = "20";
  const result = backtest(strategy, c, data);
  const stop = result.state.fills.find((f) => f.reason === "STOP_LOSS");
  assert.ok(stop);
  assert.equal(stop.price, "8");
});
test("no trades returns null ratios and cancellation interrupts deterministic calculation", () => {
  const r = backtest(strategy, config, bars.slice(0, 3));
  assert.equal(r.metrics.trades, 0);
  assert.equal(r.metrics.winRatePct, null);
  assert.equal(r.metrics.profitFactor, null);
  assert.throws(
    () => backtest(strategy, config, bars, undefined, () => true),
    /取消/,
  );
});
test("multi-symbol open fills cannot use another symbol's later close", () => {
  const multi = { ...strategy, symbols: ["BTCUSDT", "ETHUSDT"] },
    cfg = {
      ...config,
      rules: { ...config.rules, ETHUSDT: config.rules.BTCUSDT! },
    },
    data = bars.flatMap((b) => [b, { ...b, symbol: "ETHUSDT" }]);
  const original = backtest(multi, cfg, data),
    changed = structuredClone(data);
  const bar = changed.find(
    (b) => b.symbol === "BTCUSDT" && b.time === bars[5]!.time,
  )!;
  bar.close = "10000";
  bar.high = "10001";
  const altered = backtest(multi, cfg, changed);
  assert.deepEqual(
    original.state.fills.filter((f) => f.at === bars[5]!.time),
    altered.state.fills.filter((f) => f.at === bars[5]!.time),
  );
});
test("expression not/or stay idle while indicators are undefined", () => {
  const expr = strategySchema.parse({
    template: "expr",
    symbols: ["BTCUSDT"],
    interval: "1h",
    rules: {
      version: 1,
      entry: "not (rsi(close, 14) < 70)",
      exit: "rsi(close, 14) > 80",
    },
  });
  const result = backtest(expr, { ...config, from: bars[0]!.time }, bars);
  assert.equal(
    result.state.fills.filter((f) => f.at <= bars[14]!.time).length,
    0,
  );
});
test("open beyond take-profit exits at the open even if the low also pierces the stop", () => {
  const st = initialState("1000");
  st.cash = "987";
  st.positions.BTCUSDT = {
    quantity: "1",
    cost: "13",
    stop: "12.35",
    take: "14.3",
  };
  st.prices.BTCUSDT = "13";
  st.history.BTCUSDT = [
    {
      symbol: "BTCUSDT",
      time: bars[0]!.time,
      open: "13",
      high: "13",
      low: "13",
      close: "13",
      volume: "10000",
    },
  ];
  st.lastTime.BTCUSDT = bars[0]!.time;
  const bar = {
    symbol: "BTCUSDT",
    time: bars[1]!.time,
    open: "19.3",
    high: "19.5",
    low: "12",
    close: "19",
    volume: "10000",
  };
  ingestBatch(st, strategy, { ...config, from: bars[0]!.time }, [bar]);
  const sell = st.fills.find((f) => f.reason === "TAKE_PROFIT");
  assert.ok(sell);
  assert.equal(sell.price, "19.3");
});
test("failed protective sells keep the exit intent after price recovers", () => {
  const c = {
    ...config,
    costs: { ...config.costs, participationPct: "1" },
  };
  const st = initialState("1000");
  st.cash = "987";
  st.positions.BTCUSDT = {
    quantity: "1",
    cost: "13",
    stop: "12.35",
    take: "0",
  };
  st.prices.BTCUSDT = "13";
  st.history.BTCUSDT = [
    {
      symbol: "BTCUSDT",
      time: bars[0]!.time,
      open: "13",
      high: "13",
      low: "13",
      close: "13",
      volume: "1",
    },
  ];
  st.lastTime.BTCUSDT = bars[0]!.time;
  ingestBatch(st, strategy, { ...c, from: bars[0]!.time }, [
    {
      symbol: "BTCUSDT",
      time: bars[1]!.time,
      open: "13",
      high: "13.2",
      low: "12",
      close: "12.5",
      volume: "100000",
    },
  ]);
  assert.equal(st.decisions.at(-1)?.code, "LIQUIDITY_LIMIT");
  assert.equal(st.pending.BTCUSDT?.reason, "STOP_LOSS");
  ingestBatch(st, strategy, { ...c, from: bars[0]!.time }, [
    {
      symbol: "BTCUSDT",
      time: bars[2]!.time,
      open: "20",
      high: "21",
      low: "19",
      close: "20",
      volume: "100000",
    },
  ]);
  const exit = st.fills.find((f) => f.side === "SELL");
  assert.ok(exit);
  assert.equal(exit.reason, "STOP_LOSS");
  assert.equal(exit.at, bars[2]!.time);
});
test("tick size rounds fills against the trader and rejects a zero stop", () => {
  const tickCfg = {
      ...config,
      rules: {
        BTCUSDT: { ...config.rules.BTCUSDT!, tickSize: "1" },
      },
    },
    st = initialState("1000"),
    bar = { ...bars[0]!, open: "10.2", close: "10.2", high: "10.2", low: "10.2" },
    buy = intent(st, bar, "BUY", "fixture", bar.time);
  execute(st, tickCfg, buy, "10.2", "10000", bar.time);
  assert.equal(st.fills[0]?.price, "11");
  const cheap = initialState("1000"),
    tiny = intent(cheap, bar, "BUY", "atr", bar.time, { stopDistance: "20" });
  execute(
    cheap,
    { ...tickCfg, risk: { ...tickCfg.risk, stopLossPct: "0" } },
    tiny,
    "10",
    "10000",
    bar.time,
  );
  assert.equal(cheap.fills.length, 0);
  assert.equal(cheap.decisions.at(-1)?.code, "INVALID_STOP");
});
test("a missing breakout high after a gap cannot fire on a compressed window", () => {
  const brk = strategySchema.parse({
      template: "breakout",
      symbols: ["BTCUSDT"],
      interval: "1h",
      entryPeriod: 3,
      exitPeriod: 2,
    }),
    series: Bar[] = [10, 10, 10, 10, 12, 12, 12].map((close, i) => ({
      symbol: "BTCUSDT",
      time: Date.UTC(2025, 0, 1) + i * 3600000,
      open: String(close),
      high: String(i === 3 ? 20 : close),
      low: String(close),
      close: String(close),
      volume: "10000",
    })),
    gapped = series.filter((_, i) => i !== 3);
  const intact = backtest(brk, { ...config, from: series[0]!.time }, series),
    hole = backtest(brk, { ...config, from: series[0]!.time }, gapped);
  assert.equal(
    intact.state.fills.some((f) => f.side === "BUY"),
    false,
  );
  assert.equal(
    hole.state.fills.some((f) => f.side === "BUY"),
    false,
  );
});
test("rotation cannot add a new symbol while a held symbol is missing", () => {
  const rot = strategySchema.parse({
      template: "rotation",
      symbols: ["BTCUSDT", "ETHUSDT"],
      interval: "1h",
      rotation: { version: 1, score: "close", top: 1, every: 1 },
    }),
    cfg = {
      ...config,
      rules: { BTCUSDT: config.rules.BTCUSDT!, ETHUSDT: config.rules.BTCUSDT! },
      from: Date.UTC(2025, 0, 1),
    };
  const mk = (symbol: string, i: number, close: string): Bar => ({
    symbol,
    time: Date.UTC(2025, 0, 1) + i * 3600000,
    open: close,
    high: close,
    low: close,
    close,
    volume: "10000",
  });
  const both = [0, 1, 2, 3].flatMap((i) => [
    mk("BTCUSDT", i, "10"),
    mk("ETHUSDT", i, "9"),
  ]);
  const held = backtest(rot, cfg, both);
  assert.ok(held.state.positions.BTCUSDT);
  const missing = [
    ...both,
    mk("ETHUSDT", 4, "20"),
    mk("ETHUSDT", 5, "20"),
  ];
  const after = backtest(rot, cfg, missing);
  assert.ok(after.state.positions.BTCUSDT);
  assert.equal(after.state.positions.ETHUSDT, undefined);
  assert.ok(after.state.decisions.some((d) => d.code === "DATA_GAP"));
});
