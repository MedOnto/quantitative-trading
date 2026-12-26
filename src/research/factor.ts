import { z } from "zod";
import { hash } from "../adapters/market.js";
import { ColumnEvaluator, DslError, compile, lookback, print } from "../domain/dsl.js";
import { FACTOR_LIBRARY } from "../domain/factor-library.js";
import { INTERVAL_MS, type Bar, type RunRecord, type Strategy } from "../domain/contracts.js";
import { fail, id } from "../domain/schemas.js";
import { toColumns } from "../engine/sweep.js";
import { mean, stdev } from "./stats.js";

export const factorInput = z
  .object({
    runId: id,
    /** DSL series expression; omit to use `factorId` or the source rotation's score. */
    expr: z.string().min(1).max(2000).optional(),
    factorId: z.string().min(1).max(60).optional(),
    /** Forward holding periods in bars; the first one is the primary horizon. */
    horizons: z.array(z.number().int().min(1).max(1000)).min(1).max(8).default([1, 3, 5, 10, 20]),
    quantiles: z.number().int().min(2).max(10).default(5),
    maxSeriesPoints: z.number().int().min(50).max(5000).default(1000),
  })
  .strict()
  .refine((x) => !(x.expr && x.factorId), "expr 与 factorId 只能给一个")
  .refine((x) => new Set(x.horizons).size === x.horizons.length, "持有期不能重复");

const MIN_CROSS_SECTION = 3;
const round = (x: number, d = 6) => (Number.isFinite(x) ? Number(x.toFixed(d)) : null);

/** Average ranks (1-based), ties share their mean rank. */
function ranks(x: number[]) {
  const order = x.map((_, i) => i).sort((a, b) => x[a]! - x[b]! || a - b),
    out = new Array<number>(x.length);
  for (let i = 0; i < order.length; ) {
    let j = i;
    while (j + 1 < order.length && x[order[j + 1]!] === x[order[i]!]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) out[order[k]!] = r;
    i = j + 1;
  }
  return out;
}
function pearson(a: number[], b: number[]) {
  const ma = mean(a),
    mb = mean(b);
  let sab = 0,
    saa = 0,
    sbb = 0;
  for (let i = 0; i < a.length; i++) {
    const da = a[i]! - ma,
      db = b[i]! - mb;
    sab += da * db;
    saa += da * da;
    sbb += db * db;
  }
  return saa > 0 && sbb > 0 ? sab / Math.sqrt(saa * sbb) : NaN;
}
const spearman = (a: number[], b: number[]) => pearson(ranks(a), ranks(b));

interface Leg {
  symbol: string;
  time: Float64Array;
  open: Float64Array;
  factor: Float64Array;
  /** First index where the factor is defined and warmed up. */
  warm: number;
  at: Map<number, number>;
}

/** Summary of one per-date series, with the t statistic taken on non-overlapping dates. */
function summarize(dates: { t: number; v: number }[], stride: number) {
  const all = dates.map((d) => d.v).filter(Number.isFinite),
    picked: number[] = [];
  let next = -Infinity;
  for (const d of dates)
    if (Number.isFinite(d.v) && d.t >= next) {
      picked.push(d.v);
      next = d.t + stride;
    }
  const sd = stdev(all),
    m = mean(all),
    ps = stdev(picked);
  return {
    dates: all.length,
    mean: round(m),
    std: round(sd),
    ir: sd > 0 ? round(m / sd) : null,
    hitRate: all.length ? round(all.filter((v) => v > 0).length / all.length, 4) : null,
    independentDates: picked.length,
    tStat: picked.length > 2 && ps > 0 ? round(mean(picked) / (ps / Math.sqrt(picked.length)), 3) : null,
  };
}
const thin = <T>(items: T[], limit: number) =>
  items.length <= limit
    ? items
    : Array.from({ length: limit }, (_, i) => items[Math.round((i * (items.length - 1)) / (limit - 1))]!);

/**
 * Cross-sectional factor evaluation. At each bar's close the factor is read
 * for every symbol, and compared with the return from the *next* open to the
 * open `h` bars later (the engine's own signal-to-fill convention), so
 * nothing after the close is used. Indicators are computed over each
 * symbol's whole history and the first `lookback` bars are dropped; this is
 * an estimate for research, not an exact-engine number, and it ignores costs.
 */
export function factorReport(run: RunRecord, strategy: Strategy, bars: Bar[], raw: unknown) {
  const input = factorInput.parse(raw);
  if (run.status !== "completed") fail("FACTOR_SOURCE", "因子评价须基于已完成的回测");
  let expression = input.expr,
    source: "input" | "library" | "rotation" = "input";
  if (input.factorId) {
    const entry = FACTOR_LIBRARY.find((f) => f.id === input.factorId);
    if (!entry) fail("FACTOR_ID", `因子库中没有 ${input.factorId}`);
    expression = entry!.expr;
    source = "library";
  } else if (!expression && strategy.rotation) {
    expression = strategy.rotation.score;
    source = "rotation";
  }
  if (!expression) fail("FACTOR_EXPR", "请提供 expr 或 factorId，或基于轮动回测使用其打分表达式");
  let node;
  try {
    node = compile(expression!, "series");
  } catch (e) {
    if (e instanceof DslError) fail("FACTOR_EXPR", `因子表达式无效：${e.message}`);
    throw e;
  }
  const step = INTERVAL_MS[strategy.interval],
    warmup = lookback(node),
    bySymbol = new Map<string, Bar[]>();
  for (const b of bars) {
    if (!bySymbol.has(b.symbol)) bySymbol.set(b.symbol, []);
    bySymbol.get(b.symbol)!.push(b);
  }
  if (bySymbol.size < MIN_CROSS_SECTION)
    fail("FACTOR_SYMBOLS", `因子评价至少需要 ${MIN_CROSS_SECTION} 个标的，当前 ${bySymbol.size} 个`);
  const G = input.quantiles;
  if (bySymbol.size < G) fail("FACTOR_SYMBOLS", `分 ${G} 层至少需要 ${G} 个标的，当前 ${bySymbol.size} 个`);

  const legs: Leg[] = [...bySymbol.entries()]
    .sort(([a], [b]) => (a < b ? -1 : 1))
    .map(([symbol, list]) => {
      const sorted = [...list].sort((a, b) => a.time - b.time),
        cols = toColumns(sorted, strategy.interval),
        factor = new ColumnEvaluator(cols).series(node),
        at = new Map<number, number>();
      sorted.forEach((b, i) => at.set(b.time, i));
      return { symbol, time: cols.time, open: cols.open, factor, warm: Math.max(0, warmup), at };
    });
  const from = run.config.from,
    to = run.config.to,
    times = [...new Set(legs.flatMap((l) => [...l.time]))]
      .filter((t) => t >= from && t <= to)
      .sort((a, b) => a - b);
  if (!times.length) fail("FACTOR_RANGE", "源回测区间内没有行情");

  const legOf = new Map(legs.map((l) => [l.symbol, l])),
    horizons = input.horizons,
    perHorizon = horizons.map(() => ({
      ic: [] as { t: number; v: number }[],
      rankIc: [] as { t: number; v: number }[],
      groups: Array.from({ length: G }, () => [] as number[]),
      groupTimes: [] as number[],
      groupRows: [] as number[][],
    }));
  // Factor-only quantities: membership of the extreme groups and rank persistence.
  const topTurn: number[] = [],
    bottomTurn: number[] = [],
    autocorr: number[] = [];
  let previous: { t: number; symbols: string[]; values: number[] } | null = null;

  for (const t of times) {
    const row: { symbol: string; i: number; f: number }[] = [];
    for (const l of legs) {
      const i = l.at.get(t);
      if (i === undefined || i < l.warm) continue;
      const f = l.factor[i]!;
      if (Number.isFinite(f)) row.push({ symbol: l.symbol, i, f });
    }
    if (row.length < G) {
      previous = null;
      continue;
    }
    // Persistence of the cross-section from the previous consecutive bar.
    const cur = { t, symbols: row.map((r) => r.symbol), values: row.map((r) => r.f) };
    if (previous && t - previous.t === step) {
      const common = cur.symbols.filter((s) => previous!.symbols.includes(s));
      if (common.length >= G) {
        const a = common.map((s) => previous!.values[previous!.symbols.indexOf(s)]!),
          b = common.map((s) => cur.values[cur.symbols.indexOf(s)]!),
          r = spearman(a, b);
        if (Number.isFinite(r)) autocorr.push(r);
        const members = (symbols: string[], values: number[], top: boolean) => {
          const rk = ranks(values),
            n = values.length,
            cut = Math.max(1, Math.floor(n / G));
          return new Set(
            symbols
              .map((s, i) => ({ s, r: rk[i]! }))
              .sort((x, y) => (top ? y.r - x.r : x.r - y.r) || (x.s < y.s ? -1 : 1))
              .slice(0, cut)
              .map((x) => x.s),
          );
        };
        for (const top of [true, false]) {
          const a0 = members(previous.symbols, previous.values, top),
            b0 = members(cur.symbols, cur.values, top);
          let kept = 0;
          for (const s of b0) if (a0.has(s)) kept++;
          (top ? topTurn : bottomTurn).push(1 - kept / Math.max(1, b0.size));
        }
      }
    }
    previous = cur;
    horizons.forEach((h, hi) => {
      const f: number[] = [],
        r: number[] = [];
      for (const x of row) {
        const l = legOf.get(x.symbol)!,
          j = x.i + 1,
          k = x.i + 1 + h;
        if (k >= l.time.length) continue;
        // Entry and exit bars must be exactly where the schedule says: no data holes inside the holding period.
        if (l.time[j]! !== t + step || l.time[k]! !== t + step + h * step) continue;
        const o0 = l.open[j]!,
          o1 = l.open[k]!;
        if (!(o0 > 0) || !(o1 > 0)) continue;
        f.push(x.f);
        r.push(o1 / o0 - 1);
      }
      if (f.length < G) return;
      const acc = perHorizon[hi]!;
      acc.ic.push({ t, v: pearson(f, r) });
      acc.rankIc.push({ t, v: spearman(f, r) });
      const rk = ranks(f),
        n = f.length,
        sums = new Array<number>(G).fill(0),
        counts = new Array<number>(G).fill(0);
      for (let i = 0; i < n; i++) {
        const g = Math.min(G - 1, Math.floor(((rk[i]! - 1) * G) / n));
        sums[g]! += r[i]!;
        counts[g]!++;
      }
      const means = sums.map((s, g) => (counts[g]! ? s / counts[g]! : NaN));
      if (means.every(Number.isFinite)) {
        means.forEach((m, g) => acc.groups[g]!.push(m));
        acc.groupTimes.push(t);
      }
    });
  }

  const results = horizons.map((h, hi) => {
    const acc = perHorizon[hi]!,
      stride = h * step,
      groupMeans = acc.groups.map((g) => mean(g)),
      spread = acc.groups[G - 1]!.map((v, i) => v - acc.groups[0]![i]!),
      spreadDates = spread.map((v, i) => ({ t: acc.groupTimes[i]!, v })),
      idx = groupMeans.map((_, g) => g + 1);
    return {
      horizon: h,
      ic: summarize(acc.ic, stride),
      rankIc: summarize(acc.rankIc, stride),
      /** Mean forward return of each quantile (lowest factor first), in percent per holding period. */
      quantileReturnPct: groupMeans.map((m) => round(m * 100, 4)),
      monotonicity: groupMeans.every(Number.isFinite) ? round(spearman(idx, groupMeans)) : null,
      longShort: { ...summarize(spreadDates, stride), meanPct: round(mean(spread) * 100, 4) },
    };
  });

  // Cumulative path of the primary horizon on non-overlapping holding periods.
  const primary = perHorizon[0]!,
    stride0 = horizons[0]! * step,
    cum = { at: [] as number[], top: [] as number[], bottom: [] as number[], longShort: [] as number[] };
  let top = 1,
    bottom = 1,
    ls = 1,
    next = -Infinity;
  primary.groupTimes.forEach((t, i) => {
    if (t < next) return;
    next = t + stride0;
    top *= 1 + primary.groups[G - 1]![i]!;
    bottom *= 1 + primary.groups[0]![i]!;
    ls *= 1 + (primary.groups[G - 1]![i]! - primary.groups[0]![i]!);
    cum.at.push(t);
    cum.top.push(round(top, 6)!);
    cum.bottom.push(round(bottom, 6)!);
    cum.longShort.push(round(ls, 6)!);
  });
  const keep = (n: number) => thin([...Array(n).keys()], input.maxSeriesPoints);
  const icPick = keep(primary.ic.length),
    cumPick = keep(cum.at.length);
  const body = {
    version: 1,
    sourceRunId: run.id,
    manifestHash: run.manifestHash,
    interval: strategy.interval,
    expression: print(node),
    expressionSource: source,
    ...(input.factorId ? { factorId: input.factorId } : {}),
    symbols: legs.map((l) => l.symbol),
    warmupBars: warmup,
    from,
    to,
    quantiles: G,
    primaryHorizon: horizons[0]!,
    horizons: results,
    turnover: {
      topGroup: round(mean(topTurn), 4),
      bottomGroup: round(mean(bottomTurn), 4),
      /** Mean rank correlation of the factor with its value one bar earlier. */
      rankAutocorrelation: round(mean(autocorr), 4),
      observations: autocorr.length,
    },
    series: {
      samplingNote: icPick.length < primary.ic.length ? "按等间隔抽样，统计量基于全部日期" : "全部日期",
      ic: icPick.map((i) => ({ at: primary.ic[i]!.t, ic: round(primary.ic[i]!.v), rankIc: round(primary.rankIc[i]!.v) })),
      cumulative: cumPick.map((i) => ({
        at: cum.at[i]!,
        top: cum.top[i]!,
        bottom: cum.bottom[i]!,
        longShort: cum.longShort[i]!,
      })),
    },
    limitations: [
      "因子在每根收盘读取，收益从下一根开盘算起，与引擎的信号到成交约定一致；不含手续费、滑点和成交量约束，高换手因子的多空价差会被成本显著侵蚀，请结合换手读。",
      "指标按每个标的的完整历史计算并丢弃前 lookback 根，与精确引擎窗口内起算相比，递归指标在少数早期 K 线上数值略有差别；本报告是研究估算，不是精确引擎结果。",
      "持有期大于 1 时相邻日期的收益重叠，均值使用全部日期，t 统计量只取互不重叠的日期，独立样本数见 independentDates。",
      "标的集合是你给定的当前集合，没有纳入已下架标的，存在幸存者偏差；每个日期等权，不反映容量与冲击。",
      "逐个评价多个因子本身是一次搜索：挑出最好的一个再解读会高估其显著性。本报告不做多重检验校正，入选因子应写成策略并通过研究委托的保留区间检验。",
    ],
  };
  return { ...body, hash: hash(body) };
}
