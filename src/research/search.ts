import { hasExtendedRisk } from "../engine/core.js";
import { INTERVAL_MS, type RunRecord, type Strategy } from "../domain/contracts.js";
import { MIN_FORWARD_TEST_BARS, MIN_SEARCH_DAILY_RETURNS, needsSelectionBias } from "../domain/project.js";
import type {
  ProjectSearch,
  ResearchProject,
  SearchCheck,
  SearchProtocol,
  SearchWalkForward,
} from "../domain/project.js";
import { expectedMaxSharpe, mean, pbo, probabilisticSharpe, realityCheck, sharpe, stdev, toReturns } from "./stats.js";
import type { parameterSweep } from "./sweep.js";
import type { walkForward } from "./walkforward.js";
import { compile, periodsOf } from "../domain/dsl.js";
import { expandExprGrid } from "../engine/sweep.js";

export type SweepResult = Awaited<ReturnType<typeof parameterSweep>>;
/** Runs a parameter sweep off the host thread; rejects with code LAB_BUSY to retry. */
export type Searcher = (runId: string, input: unknown, signal: AbortSignal) => Promise<SweepResult>;
export type WalkResult = Awaited<ReturnType<typeof walkForward>>;
/** Runs a walk-forward off the host thread; same contract as {@link Searcher}. */
export type Walker = (runId: string, input: unknown, signal: AbortSignal) => Promise<WalkResult>;

const DEFAULT_GRID = {
  sma_cross: {
    fast: [5, 8, 10, 12, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60],
    slow: [20, 25, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120, 130, 140, 160, 180, 200, 220, 250, 300],
  },
  breakout: {
    entryPeriod: [10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 70, 80, 90, 100, 120, 150, 200],
    exitPeriod: [5, 8, 10, 12, 15, 20, 25, 30, 35, 40, 45, 50, 60, 80],
  },
} as const;

/** Why a candidate cannot be searched, or null when it can. */
export function unsearchable(definition: Strategy, risk: RunRecord["config"]["risk"]) {
  if (definition.symbols.length !== 1) return "多标的候选暂不支持参数搜索";
  if (definition.conditions) return "带附加条件的候选暂不支持参数搜索";
  if (definition.template === "rotation") return "轮动候选暂不支持参数搜索";
  if (definition.template === "expr" && exprPeriods(definition).length > 6)
    return "表达式中的周期常量超过 6 个，暂不支持参数搜索";
  if (hasExtendedRisk(risk)) return "ATR/移动/时间止损与波动率仓位暂不支持参数搜索";
  return null;
}

const exprPeriods = (definition: Strategy) => [
  ...new Set([
    ...periodsOf(compile(definition.rules!.entry, "bool")),
    ...periodsOf(compile(definition.rules!.exit, "bool")),
  ]),
];

/**
 * The frozen grid for one base candidate. Periods longer than a third of the
 * development range are dropped so every combination can trade there.
 */
export function searchGrid(
  definition: Strategy,
  search: SearchProtocol,
  developmentBars: number,
): { grid: Record<string, unknown>; size: number } {
  if (definition.template === "expr") {
    // Around each period constant: half to double, fewer steps when there are many constants.
    const known = exprPeriods(definition),
      factors = known.length > 4 ? [0.5, 1, 2] : [0.5, 0.75, 1, 1.5, 2],
      limit = Math.min(1000, Math.max(2, Math.floor(developmentBars / 3))),
      periods: Record<string, number[]> = {};
    for (const p of known) {
      const values = (search.grid?.periods?.[String(p)] ?? factors.map((f) => Math.round(p * f)))
        .map((v) => Math.max(p === 1 ? 1 : 2, v))
        .filter((v) => v <= limit);
      if (values.length) periods[String(p)] = [...new Set(values)].sort((a, b) => a - b);
    }
    return {
      grid: { periods },
      size: Object.keys(periods).length ? expandExprGrid(definition, periods, 1e6).length : 0,
    };
  }
  const template = definition.template as keyof typeof DEFAULT_GRID,
    limit = Math.max(2, Math.floor(developmentBars / 3)),
    grid: Record<string, number[]> = {};
  for (const key of Object.keys(DEFAULT_GRID[template])) {
    const values = (search.grid as Record<string, number[] | undefined> | undefined)?.[key] ??
      (DEFAULT_GRID[template] as Record<string, readonly number[]>)[key]!;
    grid[key] = [...new Set(values)].filter((v) => v <= limit).sort((a, b) => a - b);
  }
  const [a, b] = Object.values(grid) as [number[], number[]],
    size =
      template === "sma_cross"
        ? a.reduce((n, fast) => n + b.filter((slow) => slow > fast).length, 0)
        : a.length * b.length;
  return { grid, size };
}

/** Bounded, self-contained facts kept on the project for the later gate. */
export function summarizeSearch(result: SweepResult): Pick<
  ProjectSearch,
  "combinations" | "analysisHash" | "sharpe" | "statistics" | "best"
> {
  const daily = result.rows
      .map((r) => (r.sharpe === null ? NaN : r.sharpe / Math.sqrt(365)))
      .filter(Number.isFinite),
    top = result.confirmed[0];
  return {
    combinations: result.combinations,
    analysisHash: result.hash,
    sharpe: {
      count: daily.length,
      mean: daily.length ? round(mean(daily)) : 0,
      variance: daily.length > 1 ? round(stdev(daily) ** 2, 12) : 0,
    },
    statistics: result.statistics ? JSON.parse(JSON.stringify(result.statistics)) : null,
    best: top
      ? {
          params: { ...top.params },
          resultHash: top.resultHash,
          returnPct: top.metrics.returnPct,
          maxDrawdownPct: top.metrics.maxDrawdownPct,
          closedTrades: top.metrics.closedTrades,
        }
      : null,
  };
}

const round = (x: number, digits = 8) => Number(x.toFixed(digits));
const finite = (x: number) => (Number.isFinite(x) ? round(x, 6) : null);

/**
 * Window sizes for the frozen walk-forward: a training window twice the test
 * window, and exactly `folds` consecutive test windows filling the development range.
 */
export function walkForwardPlan(p: ResearchProject):
  | { input: { mode: "rolling" | "anchored"; trainBars: number; testBars: number; maxFolds: number } }
  | { reason: string }
  | null {
  const wf = p.protocol.search?.walkForward;
  if (!wf) return null;
  const bars = developmentBars(p),
    testBars = Math.floor(bars / (wf.folds + 2));
  if (testBars < MIN_FORWARD_TEST_BARS)
    return { reason: `开发区间 ${bars} 根，切成 ${wf.folds} 个测试窗口后每窗不足 ${MIN_FORWARD_TEST_BARS} 根，未做前推` };
  return { input: { mode: wf.mode, trainBars: testBars * 2, testBars, maxFolds: wf.folds } };
}

export function summarizeWalkForward(result: WalkResult): SearchWalkForward {
  const f = result.folds;
  return {
    status: "completed",
    reason: `${f.length} 个测试窗口，每窗口重新选参`,
    mode: result.mode,
    trainBars: result.trainBars,
    testBars: result.testBars,
    folds: f.length,
    analysisHash: result.hash,
    oosReturnPct: finite(result.outOfSample.returnPct),
    efficiency: result.efficiency === null ? null : finite(result.efficiency),
    positiveFolds: f.filter((x) => Number(x.returnPct) > 0).length,
    cashFolds: f.filter((x) => x.params === null).length,
    distinctParams: result.parameterStability.distinct,
    baselineReturnPct: result.staticBaseline.returnPct,
  };
}

/**
 * Walk-forward gate of the search protocol. Applies to the search that made
 * the selected candidate; when that candidate was never searched there is
 * nothing to test and the gate stays silent. It can only tighten the verdict.
 */
function walkForwardGate(p: ResearchProject): SearchCheck["walkForward"] | undefined {
  const wf = p.protocol.search?.walkForward;
  if (!wf) return undefined;
  const chosen = p.candidates.find((c) => c.id === p.selectedCandidateId),
    record =
      chosen &&
      (p.searches ?? []).find(
        (s) => s.status === "completed" && (s.id === chosen.searchId || (!chosen.searchId && s.candidateId === chosen.id)),
      );
  if (!record) return undefined;
  const w = record.walkForward,
    base = { minEfficiency: wf.minEfficiency };
  if (!w || w.status !== "completed")
    return {
      ...base,
      efficiency: null,
      oosReturnPct: null,
      folds: null,
      verdict: "insufficient",
      reason: `前推未能完成：${w?.reason ?? "没有前推记录"}`,
    };
  const eff = w.efficiency ?? null,
    oos = w.oosReturnPct ?? null,
    pass = oos !== null && oos > 0 && eff !== null && eff >= wf.minEfficiency;
  return {
    ...base,
    efficiency: eff,
    oosReturnPct: oos,
    folds: w.folds ?? null,
    verdict: pass ? "pass" : "insufficient",
    reason: pass
      ? `前推 ${w.folds} 个窗口的样本外收益 ${oos}%，效率 ${eff} 达到门槛 ${wf.minEfficiency}`
      : oos === null || eff === null
        ? "前推的样本外收益或效率无法计算（训练窗口内样本内收益不为正，或没有可比窗口），选参流程未被证明有效"
        : `前推样本外收益 ${oos}%、效率 ${eff}，未同时满足收益为正且效率不低于 ${wf.minEfficiency}，选参流程在未见窗口上不稳定`,
  };
}

/** Last equity of each UTC day, then simple returns. */
function dailyReturns(run: RunRecord) {
  const days = new Map<number, number>();
  for (const p of run.result!.state.curve)
    days.set(Math.floor(Math.max(0, p.at - 1) / 86400000), Number(p.equity));
  return toReturns([...days.values()]);
}

function alignedMatrix(series: number[][]) {
  const T = series.length ? Math.min(...series.map((s) => s.length)) : 0;
  if (T < 1) return [];
  return Array.from({ length: T }, (_, t) =>
    series.map((s) => s[s.length - T + t]!),
  );
}

/** Version 1 retains the frozen validation-plus-holdout calculation for old reports. */
export function searchCheck(p: ResearchProject, runs: RunRecord[]): SearchCheck | undefined {
  if (!needsSelectionBias(p)) return undefined;
  const protocol = p.protocol.search ?? {
    version: 2 as const,
    minDsr:
      p.protocol.selectionBias && typeof p.protocol.selectionBias === "object"
        ? p.protocol.selectionBias.minDsr
        : 0.95,
  };
  const legacy = protocol.version === 1;
  const completed = (candidateId: string | null, phase: string) => {
    const e = p.experiments.find(
        (e) => e.candidateId === candidateId && e.phase === phase && e.status === "completed",
      ),
      run = e && runs.find((r) => r.id === e.runId);
    return run?.status === "completed" && run.result ? run : undefined;
  };
  const groups = (p.searches ?? [])
    .filter((s) => s.status === "completed" && s.sharpe && s.sharpe.count > 0)
    .map((s) => s.sharpe!);
  const candidateSharpes = p.candidates
    .map((c) => completed(c.id, legacy ? "validation" : "development"))
    .map((run) => (run ? sharpe(dailyReturns(run)) : NaN))
    .filter(Number.isFinite);
  if (candidateSharpes.length)
    groups.push({
      count: candidateSharpes.length,
      mean: mean(candidateSharpes),
      variance: candidateSharpes.length > 1 ? stdev(candidateSharpes) ** 2 : 0,
    });
  const n = groups.reduce((a, g) => a + g.count, 0),
    grand = n ? groups.reduce((a, g) => a + g.count * g.mean, 0) / n : NaN,
    variance =
      n > 1
        ? groups.reduce((a, g) => a + (g.count - 1) * g.variance + g.count * (g.mean - grand) ** 2, 0) / (n - 1)
        : NaN;
  const phases = legacy ? ["validation", "holdout"] : ["holdout"];
  const searched = (p.searches ?? []).reduce((a, s) => a + (s.status === "completed" ? (s.combinations ?? 0) : 0), 0),
    trials = searched + p.candidates.length,
    series = phases.flatMap((phase) => {
      const run = completed(p.selectedCandidateId, phase);
      return run ? [dailyReturns(run)] : [];
    }),
    returns = series.flat();
  const wf = walkForwardGate(p),
    base = {
      version: protocol.version,
      trials,
      searched,
      observations: returns.length,
      minDsr: protocol.minDsr,
      ...(wf ? { walkForward: wf } : {}),
    };
  const insufficient = (reason: string): SearchCheck => ({
    ...base,
    observedSharpe: finite(sharpe(returns)),
    benchmarkSharpe: null,
    psr: null,
    dsr: null,
    verdict: "insufficient",
    reason,
  });
  if (series.length < phases.length)
    return insufficient(legacy ? "所选候选缺少完整的验证或最终区间结果" : "所选候选缺少完整的最终保留区间结果");
  if (returns.length < MIN_SEARCH_DAILY_RETURNS)
    return insufficient(`${legacy ? "验证与最终区间合计" : "最终保留区间"}不足 ${MIN_SEARCH_DAILY_RETURNS} 个日收益，无法计算紧缩 Sharpe`);
  if (!(variance > 0) || !Number.isFinite(sharpe(returns)))
    return insufficient("试验 Sharpe 没有可用的离散度，无法估计运气上限");
  const benchmark = expectedMaxSharpe(trials, variance),
    dsr = probabilisticSharpe(returns, benchmark);
  if (!Number.isFinite(dsr)) return insufficient("收益序列无法计算紧缩 Sharpe");
  const dsrPass = dsr >= protocol.minDsr;
  let pboValue: number | null = null,
    realityP: number | null = null,
    extraPass = true,
    extraReason = "";
  if (p.protocol.search) {
    const matrix = alignedMatrix(
      p.candidates
        .map((c) => completed(c.id, "development"))
        .filter((run): run is RunRecord => !!run)
        .map((run) => dailyReturns(run)),
    );
    const pboResult = matrix[0] && matrix[0].length >= 2 ? pbo(matrix) : null;
    const rc = matrix.length >= 10 ? realityCheck(matrix, { seed: p.protocol.search.seed }) : null;
    pboValue = pboResult?.pbo ?? null;
    realityP = rc?.pValue ?? null;
    if (pboResult == null && rc == null) {
      extraPass = false;
      extraReason = "搜索协议需要 PBO 或 Reality Check，当前样本无法计算";
    } else {
      const pboOk = pboResult != null && pboResult.pbo <= 0.5;
      const rcOk = rc != null && rc.pValue <= 0.05;
      extraPass = pboOk || rcOk;
      extraReason = extraPass
        ? `选择偏差附加检验通过${pboOk ? `（PBO ${pboResult!.pbo}）` : ""}${rcOk ? `（Reality Check p=${rc!.pValue}）` : ""}`
        : `选择偏差附加检验未通过${pboResult ? `（PBO ${pboResult.pbo}）` : ""}${rc ? `（Reality Check p=${rc.pValue}）` : ""}`;
    }
  }
  const pass = dsrPass && extraPass && (wf?.verdict ?? "pass") === "pass";
  return {
    ...base,
    observedSharpe: finite(sharpe(returns)),
    benchmarkSharpe: finite(benchmark),
    psr: finite(probabilisticSharpe(returns, 0)),
    dsr: finite(dsr),
    pbo: pboValue,
    realityCheckP: realityP,
    verdict: pass ? "pass" : "insufficient",
    reason: !dsrPass
      ? `计入 ${trials} 次试验后，样本外紧缩 Sharpe 低于协议门槛 ${protocol.minDsr}，不能排除选择偏差${wf && wf.verdict !== "pass" ? `；${wf.reason}` : ""}`
      : !extraPass
        ? extraReason
        : wf && wf.verdict !== "pass"
          ? `紧缩 Sharpe 达到门槛 ${protocol.minDsr}，但${wf.reason}`
          : `计入 ${trials} 次试验后，样本外紧缩 Sharpe 达到协议门槛 ${protocol.minDsr}${extraReason ? `；${extraReason}` : ""}${wf ? `；${wf.reason}` : ""}`,
  };
}

export function searchMarkdown(p: ResearchProject) {
  const check = p.searchCheck;
  if (!p.protocol.search || !check) return "";
  const name = (id?: string) => p.candidates.find((c) => c.id === id)?.name ?? "—",
    n = (v: number | null) => (v === null ? "样本不足" : String(v));
  return `## 参数搜索与选择偏差\n\n| 基础候选 | 状态 | 组合数 | 最优参数 | 搜索最优候选 | 分析 |\n| --- | --- | --- | --- | --- | --- |\n${(
    p.searches ?? []
  )
    .map(
      (s) =>
        `| ${name(s.candidateId)} | ${s.status} | ${s.combinations ?? "—"} | ${s.best ? JSON.stringify(s.best.params) : "—"} | ${s.tunedCandidateId ? name(s.tunedCandidateId) : "—"} | ${s.analysisHash ?? s.reason} |`,
    )
    .join("\n")}\n\n- 试验次数：${check.trials}（搜索 ${check.searched} 组，其余为精确评估的候选）\n- ${check.version === 2 ? "最终保留区间" : "样本外"}日收益数：${check.observations}\n- ${check.version === 2 ? "最终保留区间" : "样本外"}日 Sharpe：${n(check.observedSharpe)}；运气上限：${n(check.benchmarkSharpe)}\n- PSR：${n(check.psr)}；紧缩 Sharpe（DSR）：${n(check.dsr)}；门槛：${check.minDsr}\n${
    check.walkForward
      ? `- 前推：样本外收益 ${n(check.walkForward.oosReturnPct)}%，效率 ${n(check.walkForward.efficiency)}（门槛 ${check.walkForward.minEfficiency}），${check.walkForward.verdict}\n`
      : ""
  }- 判定：${check.verdict}。${check.reason}\n\n`;
}

export const searchLimitations = (p: ResearchProject) =>
  p.protocol.search
    ? [
        `参数搜索只使用开发区间，共 ${p.searchCheck?.searched ?? 0} 组；筛选数字来自快速估算，只用于排序，入选组合由精确引擎复核。`,
        p.protocol.search.version === 2
          ? "紧缩 Sharpe 用开发区间的筛选与精确回测估计运气上限，只检验所选候选在最终保留区间的日收益。参数组合高度相关时，按全部试验计数可能偏保守。"
          : "紧缩 Sharpe 以搜索试验的 Sharpe 离散度估计运气上限，并在所选候选的验证与最终区间日收益上检验；试验的离散度来自开发区间，参数组合高度相关时试验数被高估，结果偏保守。",
        ...(p.protocol.search.walkForward
          ? [
              "前推在开发区间内重复整个选参流程：训练窗口选参、其后窗口检验，因此测试窗口仍属于开发区间，网格与模板的选择本身见过这段数据；它检验“选参流程”是否稳定，不替代验证与最终保留区间。前推用的是与搜索相同的参数网格，不另计试验数。",
            ]
          : []),
        ...((p.searches ?? []).some((s) => s.status !== "completed")
          ? ["部分候选未做参数搜索（不支持的模板、风控或执行失败），其结果只代表原始参数。"]
          : []),
      ]
    : [];
export const developmentBars = (p: ResearchProject) =>
  Math.round((p.ranges.development.to - p.ranges.development.from) / INTERVAL_MS[p.protocol.interval]) + 1;
