import { z } from "zod";
import { hash } from "../adapters/market.js";
import { backtest } from "../engine/backtest.js";
import { historyRequired } from "../domain/conditions.js";
import { compile, evaluate } from "../domain/dsl.js";
import { fail, id } from "../domain/schemas.js";
import type { Bar, Decision, Fill, RunRecord, Strategy } from "../domain/contracts.js";

export const biasInput = z
  .object({
    runId: id,
    /** Truncation points as fractions of the source run's bars. */
    cuts: z.array(z.number().gt(0).lt(1)).min(1).max(6).default([0.4, 0.6, 0.8]),
    /** Indicator history multiples compared with the engine's own window. */
    warmupFactors: z.array(z.number().int().min(2).max(8)).min(1).max(3).default([2, 4]),
    maxSamples: z.number().int().min(100).max(20000).default(4000),
  })
  .strict();

export interface Trace {
  fills: Fill[];
  decisions: Decision[];
}
type Difference = { kind: "fill" | "decision"; index: number; at: number | null; detail: string };

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** `part` must be an exact prefix of `whole`; returns the first violation. */
function prefixDifference<T extends { at: number }>(kind: Difference["kind"], part: T[], whole: T[]): Difference | null {
  for (let i = 0; i < part.length; i++)
    if (!same(part[i], whole[i]))
      return {
        kind,
        index: i,
        at: part[i]!.at,
        detail: whole[i] ? "同一序号的记录内容不同" : "截断数据产生了完整数据中不存在的记录",
      };
  return null;
}

/**
 * Truncation invariance: everything decided on data up to T must be identical
 * whether or not later bars exist. `runTo(T)` replays with only bars <= T.
 * The end-of-data notice is the one record a truncated run adds by design.
 */
export function truncationCheck(full: Trace, cuts: number[], runTo: (cutAt: number) => Trace) {
  return cuts.map((cutAt) => {
    const part = runTo(cutAt),
      decisions = part.decisions.filter((d) => d.code !== "END_OF_DATA"),
      difference =
        prefixDifference("fill", part.fills, full.fills) ??
        prefixDifference("decision", decisions, full.decisions.filter((d) => d.code !== "END_OF_DATA"));
    return {
      cutAt,
      fillsCompared: part.fills.length,
      decisionsCompared: decisions.length,
      identical: !difference,
      firstDifference: difference,
    };
  });
}

const relative = (a: number, b: number) =>
  Number.isNaN(a) && Number.isNaN(b)
    ? 0
    : Number.isNaN(a) || Number.isNaN(b)
      ? Infinity
      : a === b
        ? 0
        : Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-12);

/**
 * Warm-up sensitivity: the engine evaluates indicators on a fixed window of
 * recent bars. Recursive indicators (EMA, RSI, ATR, ADX, MACD) seeded inside
 * that window differ slightly from the same indicator given more history.
 * This counts how often the strategy's signals would change with k× history.
 */
export function warmupSensitivity(
  strategy: Strategy,
  window: number,
  bars: Bar[],
  from: number,
  to: number,
  factors: number[],
  maxSamples: number,
) {
  if (strategy.template !== "expr" && strategy.template !== "rotation")
    return {
      applicable: false as const,
      reason: "均线、突破与附加条件使用固定窗口的精确计算，没有依赖起点的递归指标",
    };
  const names = strategy.template === "expr" ? ["entry", "exit"] : strategy.rotation!.filter ? ["filter"] : [],
    conditions =
      strategy.template === "expr"
        ? [compile(strategy.rules!.entry, "bool"), compile(strategy.rules!.exit, "bool")]
        : strategy.rotation!.filter
          ? [compile(strategy.rotation!.filter, "bool")]
          : [],
    scores = strategy.template === "rotation" ? [compile(strategy.rotation!.score, "series")] : [];
  const bySymbol = strategy.symbols.map((symbol) =>
      bars.filter((b) => b.symbol === symbol).sort((a, b) => a.time - b.time),
    ),
    perSymbol = Math.max(1, Math.floor(maxSamples / strategy.symbols.length));
  const rows = factors.map((factor) => ({
    factor,
    historyBars: window * factor,
    compared: 0,
    flips: Object.fromEntries(names.map((n) => [n, 0])) as Record<string, number>,
    flipRatePct: 0 as number | null,
    maxScoreRelativeDiff: scores.length ? 0 : (null as number | null),
    firstFlipAt: null as number | null,
  }));
  let samples = 0;
  for (const series of bySymbol) {
    const eligible: number[] = [];
    for (let i = window - 1; i < series.length; i++)
      if (series[i]!.time >= from && series[i]!.time <= to) eligible.push(i);
    const stride = Math.max(1, Math.ceil(eligible.length / perSymbol));
    for (let k = 0; k < eligible.length; k += stride) {
      const i = eligible[k]!,
        base = evaluate(series.slice(i + 1 - window, i + 1), conditions, scores);
      samples++;
      for (const row of rows) {
        if (i + 1 < row.historyBars) continue;
        const more = evaluate(series.slice(i + 1 - row.historyBars, i + 1), conditions, scores);
        row.compared++;
        names.forEach((name, j) => {
          if (base.conditions[j] !== more.conditions[j]) {
            row.flips[name]!++;
            row.firstFlipAt = Math.min(row.firstFlipAt ?? Infinity, series[i]!.time);
          }
        });
        if (scores.length) {
          const d = relative(base.scores[0]!, more.scores[0]!);
          row.maxScoreRelativeDiff = Math.max(row.maxScoreRelativeDiff ?? 0, d);
        }
      }
    }
  }
  for (const row of rows) {
    const flips = Object.values(row.flips).reduce((a, b) => a + b, 0);
    row.flipRatePct = row.compared && names.length ? Number(((flips / (row.compared * names.length)) * 100).toFixed(4)) : null;
    if (row.maxScoreRelativeDiff !== null && !Number.isFinite(row.maxScoreRelativeDiff)) row.maxScoreRelativeDiff = null;
    else if (row.maxScoreRelativeDiff !== null) row.maxScoreRelativeDiff = Number(row.maxScoreRelativeDiff.toExponential(3));
  }
  return {
    applicable: true as const,
    windowBars: window,
    samples,
    rows,
    stable: rows.every((r) => Object.values(r.flips).every((n) => n === 0)),
  };
}

/** Self-checks a completed run for look-ahead and indicator warm-up bias. */
export function biasCheck(run: RunRecord, strategy: Strategy, bars: Bar[], input: z.infer<typeof biasInput>) {
  if (run.status !== "completed" || !run.result) fail("BIAS_SOURCE", "偏差自检须基于已完成的回测");
  const times = [...new Set(bars.filter((b) => b.time >= run.config.from && b.time <= run.config.to).map((b) => b.time))].sort(
    (a, b) => a - b,
  );
  if (times.length < 20) fail("BIAS_RANGE", "源回测区间内行情不足 20 根");
  const full = backtest(strategy, run.config, bars),
    cuts = [...new Set(input.cuts.map((c) => times[Math.min(times.length - 2, Math.max(1, Math.floor(c * times.length)))]!))].sort(
      (a, b) => a - b,
    ),
    truncation = truncationCheck(full.state, cuts, (cutAt) =>
      backtest(
        strategy,
        { ...run.config, to: cutAt },
        bars.filter((b) => b.time <= cutAt),
      ).state,
    ),
    warmup = warmupSensitivity(
      strategy,
      historyRequired(strategy, run.config.risk),
      bars,
      run.config.from,
      run.config.to,
      input.warmupFactors,
      input.maxSamples,
    );
  const reproduced = full.hash === run.result.hash,
    lookaheadFree = truncation.every((t) => t.identical);
  const body = {
    version: 1,
    runId: run.id,
    manifestHash: run.manifestHash,
    resultHash: run.result.hash,
    reproduced,
    truncation: { lookaheadFree, cuts: truncation },
    warmup,
    passed: reproduced && lookaheadFree,
    limitations: [
      "截断不变性在所选截断点逐笔比较成交与决策；通过表示这些截断点之前的结果不依赖之后的行情，不是对所有时点的数学证明。",
      "预热敏感性按抽样 K 线比较引擎窗口与更长历史下的信号；翻转率不为零说明信号对指标起点敏感，不代表回测结果错误，但实盘与回测的指标数值可能略有差异。",
      "ATR 止损与波动率仓位使用的风控指标同样有预热近似，本检查未单独量化。",
      "不检查参数选择造成的过拟合；该问题由参数扫描的 DSR/PBO 与保留区间处理。",
    ],
  };
  return { ...body, hash: hash(body) };
}
