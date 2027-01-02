import { claimSchema } from "../research/claims.js";
import { z } from "zod";
import {
  configInput,
  decimal,
  id,
  interval,
  strategySchema,
  symbol,
} from "./schemas.js";
import { INTERVAL_MS, type Metrics } from "./contracts.js";
import {
  robustnessInput,
  minimumExperiments,
  type DiagnosticMeta,
} from "./robustness.js";
import type { ResearchDiagnostics } from "../research/diagnostics.js";

export const projectStatus = z.enum([
  "draft",
  "ready",
  "running",
  "waiting_job",
  "waiting_agent",
  "waiting_input",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export const terminal = (s: string) =>
  ["completed", "failed", "cancelled"].includes(s);
const searchPeriods = z.array(z.number().int().min(2).max(2000)).min(1).max(60);
/**
 * Search protocol: parameters are screened on the development range only,
 * the best exactly-confirmed set joins the candidates, and the delivered
 * conclusion must clear a Deflated Sharpe gate that counts every trial.
 */
export const searchInput = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    /** Frozen optimisation target; changing it is a new protocol. */
    objective: z.enum(["sharpe", "returnPct", "calmar"]).default("sharpe"),
    /** Per-candidate cap; larger grids are sampled with the frozen seed. */
    maxCombinations: z.number().int().min(10).max(5000).default(600),
    seed: z.number().int().min(1).max(2 ** 31).default(1),
    minDsr: z.number().min(0.5).max(0.999).default(0.95),
    /**
     * Optional walk-forward over the development range: the whole search
     * procedure is repeated on rolling training windows and judged on the
     * windows that follow. Window sizes derive from the development length.
     */
    walkForward: z
      .object({
        mode: z.enum(["rolling", "anchored"]).default("rolling"),
        folds: z.number().int().min(3).max(12).default(4),
        minEfficiency: z.number().min(0).max(2).default(0.5),
      })
      .strict()
      .optional(),
    grid: z
      .object({
        fast: searchPeriods.optional(),
        slow: searchPeriods.optional(),
        entryPeriod: searchPeriods.optional(),
        exitPeriod: searchPeriods.optional(),
        /** Expression candidates: period constant in the rules -> values to try. */
        periods: z
          .record(
            z.string().regex(/^[1-9]\d{0,3}$/),
            z.array(z.number().int().min(1).max(1000)).min(1).max(60),
          )
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();
export type SearchProtocol = z.infer<typeof searchInput>;
/** Every searched base may add one tuned candidate with two experiments. */
export const searchExperiments = (candidates: number, search?: SearchProtocol) =>
  search ? candidates * 2 : 0;

export const MIN_SEARCH_DAILY_RETURNS = 30;
export const MIN_FORWARD_TEST_BARS = 25;

export function splitResearchRanges(from: number, to: number, step: number) {
  const count = Math.round((to - from) / step) + 1,
    developmentBars = Math.floor(count * 0.6),
    validationBars = Math.floor(count * 0.2),
    validationFrom = from + developmentBars * step,
    holdoutFrom = validationFrom + validationBars * step;
  return {
    development: { from, to: validationFrom - step },
    validation: { from: validationFrom, to: holdoutFrom - step },
    holdout: { from: holdoutFrom, to },
  };
}

export function checkSearchWindows(
  ranges: ReturnType<typeof splitResearchRanges>,
  step: number,
  search: SearchProtocol,
) {
  const day = 86400000,
    { holdout, development } = ranges;
  // UTC day-end valuation treats midnight as the end of the preceding day.
  const dailyReturns =
    Math.floor((holdout.to + step - 1) / day) -
    Math.floor(Math.max(0, holdout.from - 1) / day);
  if (dailyReturns < MIN_SEARCH_DAILY_RETURNS)
    return `最终保留区间最多只有 ${dailyReturns} 个日收益，紧缩 Sharpe 至少需要 ${MIN_SEARCH_DAILY_RETURNS} 个。请延长区间或关闭参数搜索。`;
  if (search.walkForward) {
    const bars = (development.to - development.from) / step + 1,
      testBars = Math.floor(bars / (search.walkForward.folds + 2));
    if (testBars < MIN_FORWARD_TEST_BARS)
      return `开发区间的前推测试窗只有 ${testBars} 根 K 线，至少需要 ${MIN_FORWARD_TEST_BARS} 根。`;
  }
  return undefined;
}

export const projectInput = z
  .object({
    submissionId: id,
    name: z.string().trim().min(1).max(100),
    objective: z.string().trim().min(5).max(4000),
    parentProjectId: id.optional(),
    simulationSource: z
      .object({
        accountId: id,
        reviewId: id,
        reviewHash: z.string().regex(/^[a-f0-9]{64}$/),
      })
      .strict()
      .optional(),
    symbols: z
      .array(symbol)
      .min(1)
      .max(5)
      .refine((a) => new Set(a).size === a.length),
    interval,
    from: z.number().int().nonnegative(),
    to: z.number().int().positive(),
    datasetIds: z.array(id).max(5).default([]),
    candidates: z.array(strategySchema).min(1).max(6).optional(),
    mode: z.enum(["agent", "protocol"]).default("agent"),
    robustness: robustnessInput.optional(),
    search: searchInput.optional(),
    acceptance: z
      .object({
        version: z.literal(1),
        benchmark: z.enum(["buy_hold", "cash"]),
        minReturnPct: z
          .string()
          .regex(/^-?\d+(\.\d+)?$/)
          .optional(),
        minDays: z.number().int().min(1).max(3650),
      })
      .strict()
      .optional(),
    budget: z
      .object({
        experiments: z.number().int().min(6).max(48).default(12),
        modelRequests: z.number().int().min(1).max(100).default(20),
        outputTokens: z.number().int().min(256).max(8192).default(4096),
        maxBars: z.number().int().min(180).max(1000000).default(100000),
        computeSeconds: z.number().int().min(10).max(3600).default(600),
        hours: z.number().int().min(1).max(168).default(24),
      })
      .strict()
      .default(() => ({
        experiments: 12,
        modelRequests: 20,
        outputTokens: 4096,
        maxBars: 100000,
        computeSeconds: 600,
        hours: 24,
      })),
    thresholds: z
      .object({
        minClosedTrades: z.number().int().min(1).max(10000).default(30),
        maxDrawdownPct: decimal.refine((v) => Number(v) <= 100).default("20"),
        minExcessReturnPct: z
          .string()
          .regex(/^-?\d+(\.\d+)?$/)
          .default("0"),
        stressMultiplier: z.number().min(1).max(10).default(2),
        /** Frozen on new protocols; omitted on legacy archives so hashes stay stable. */
        minHoldoutDailyReturns: z.number().int().min(1).max(3650).optional(),
      })
      .strict()
      .default(() => ({
        minClosedTrades: 30,
        maxDrawdownPct: "20",
        minExcessReturnPct: "0",
        stressMultiplier: 2,
      })),
    selectionBias: z
      .union([
        z.literal(false),
        z
          .object({
            version: z.literal(1),
            minDsr: z.number().min(0.5).max(0.999).default(0.95),
          })
          .strict(),
      ])
      .optional(),
    config: configInput.default(() => configInput.parse({})),
    resumeOnRestart: z.boolean().default(false),
  })
  .strict()
  .superRefine((p, ctx) => {
    const step = INTERVAL_MS[p.interval],
      count = (p.to - p.from) / step + 1;
    if (p.from % step || p.to % step || count < 180 || p.to + step > Date.now())
      ctx.addIssue({
        code: "custom",
        message: "研究区间须对齐已收盘K线，并至少包含180根",
      });
    if (count * p.symbols.length > p.budget.maxBars)
      ctx.addIssue({ code: "custom", message: "研究数据量超过委托预算" });
    if (p.config.from !== 0 || p.config.to !== 8640000000000000)
      ctx.addIssue({
        code: "custom",
        message: "研究区间由协议统一设置，请勿在资金配置中覆盖",
      });
    if (
      p.candidates?.some(
        (c) =>
          c.interval !== p.interval ||
          JSON.stringify([...c.symbols].sort()) !==
            JSON.stringify([...p.symbols].sort()),
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "候选的市场与周期必须与研究协议一致",
      });
    const required =
      minimumExperiments(p.candidates?.length ?? 2, p.robustness) +
      searchExperiments(p.candidates?.length ?? 2, p.search);
    if (p.budget.experiments < required)
      ctx.addIssue({
        code: "custom",
        message: `实验预算不足，当前协议至少需要 ${required} 个实验（含最终检验与所选稳健性研究${p.search ? "，以及每个候选的搜索最优复核" : ""}）`,
      });
    if (
      p.robustness &&
      p.robustness.costMultipliers.some(
        (m) =>
          Number(p.config.costs.feeBps) * m > 1000 ||
          Number(p.config.costs.slippageBps) * m > 1000,
      )
    )
      ctx.addIssue({
        code: "custom",
        message: "成本情景放大后的手续费或滑点超过引擎1000bps上限",
      });
  });

export type ProjectInput = z.infer<typeof projectInput>;
export type Phase =
  | "development"
  | "validation"
  | "holdout"
  | "stress"
  | "cost_sensitivity"
  | "parameter_sensitivity"
  | "walk_train"
  | "walk_test";
export interface ResearchCandidate {
  id: string;
  strategyId: string;
  definitionHash: string;
  name: string;
  reason: string;
  parentId?: string;
  /** Set on candidates produced by a parameter search. */
  searchId?: string;
}
export interface ProjectSearch {
  id: string;
  /** The base candidate whose parameters were searched. */
  candidateId: string;
  status: "running" | "completed" | "failed" | "skipped";
  attempts: number;
  reason: string;
  createdAt: string;
  /** Completed development run that fixed range, costs and data. */
  runId?: string;
  /** Sweep grid as submitted: template periods, or `{ periods }` for expressions. */
  grid?: Record<string, unknown>;
  sampled?: boolean;
  combinations?: number;
  analysisHash?: string;
  computeMs?: number;
  /** Daily (not annualised) screening Sharpe of every finite trial. */
  sharpe?: { count: number; mean: number; variance: number };
  /** In-sample selection statistics from the sweep; descriptive only. */
  statistics?: unknown;
  best?: {
    /** Template periods, plus the substituted `rules` for expressions. */
    params: Record<string, unknown>;
    resultHash: string;
    returnPct: string;
    maxDrawdownPct: string;
    closedTrades: number;
  } | null;
  tunedCandidateId?: string;
  /** Walk-forward of the same search over the development range, when the protocol asks for it. */
  walkForward?: SearchWalkForward;
  error?: string;
}
export interface SearchWalkForward {
  status: "completed" | "skipped";
  reason: string;
  mode?: "rolling" | "anchored";
  trainBars?: number;
  testBars?: number;
  folds?: number;
  analysisHash?: string;
  oosReturnPct?: number | null;
  efficiency?: number | null;
  positiveFolds?: number;
  cashFolds?: number;
  distinctParams?: number;
  baselineReturnPct?: string;
}
export interface SearchCheck {
  version: SearchProtocol["version"];
  /** Searched combinations plus every exactly evaluated candidate. */
  trials: number;
  searched: number;
  observations: number;
  observedSharpe: number | null;
  benchmarkSharpe: number | null;
  psr: number | null;
  dsr: number | null;
  minDsr: number;
  pbo?: number | null;
  realityCheckP?: number | null;
  /** Present only when the protocol asked for walk-forward and the selected candidate was searched. */
  walkForward?: {
    minEfficiency: number;
    efficiency: number | null;
    oosReturnPct: number | null;
    folds: number | null;
    verdict: Evaluation["verdict"];
    reason: string;
  };
  verdict: Evaluation["verdict"];
  reason: string;
}
export interface ProjectExperiment {
  id: string;
  candidateId: string;
  phase: Phase;
  runId: string;
  status:
    | "planned"
    | "queued"
    | "running"
    | "completed"
    | "failed"
    | "cancelled";
  from: number;
  to: number;
  reason: string;
  createdAt: string;
  error?: string;
  metrics?: Metrics;
  manifestHash?: string;
  resultHash?: string;
  evaluation?: Evaluation;
  computeMs?: number;
  diagnostic?: DiagnosticMeta;
}
export interface EvidenceRef {
  id: string;
  projectId: string;
  experimentId: string;
  runId: string;
  manifestHash: string;
  resultHash: string;
  path: string;
  value: string | number | null;
  from: number;
  to: number;
}
export interface Evaluation {
  verdict: "pass" | "fail" | "insufficient";
  reasons: { code: string; message: string }[];
}
export interface Analysis {
  claims?: import("../research/claims.js").Claim[];
  kind: "interpretation" | "hypothesis";
  text: string;
  evidenceIds: string[];
  author: "ai";
  at: string;
  template?: string;
}
export interface ProjectReport {
  version: 1;
  projectId: string;
  protocolHash: string;
  generatedAt: string;
  conclusion: "supported" | "rejected" | "inconclusive";
  summary: string;
  selectedCandidateId: string | null;
  synthetic: boolean;
  facts: EvidenceRef[];
  analyses: Analysis[];
  limitations: string[];
  experiments: {
    id: string;
    phase: Phase;
    candidateId: string;
    runId: string;
    status: string;
    evaluation?: Evaluation;
  }[];
  hash: string;
  markdown: string;
  diagnostics?: ResearchDiagnostics;
  search?: {
    protocol: SearchProtocol;
    searches: ProjectSearch[];
    check: SearchCheck;
  };
}
export interface ResearchProject {
  id: string;
  revision: number;
  generation: number;
  name: string;
  objective: string;
  sourceSessionId: string;
  executionSessionId: string;
  status: z.infer<typeof projectStatus>;
  stage: "planning" | "data" | "candidates" | "selection" | "final" | "report";
  protocol: Omit<ProjectInput, "submissionId" | "name" | "objective">;
  protocolHash: string;
  authorization?: {
    hash: string;
    at: string;
    expiresAt: number;
    actor: "user";
  };
  ranges: Record<
    "development" | "validation" | "holdout",
    { from: number; to: number }
  >;
  candidates: ResearchCandidate[];
  experiments: ProjectExperiment[];
  datasetIds: string[];
  dataJobIds: string[];
  budgetUsed: {
    experiments: number;
    modelRequests: number;
    computeMs: number;
    inputTokens: number;
    outputTokens: number;
    usageComplete: boolean;
  };
  selectedCandidateId: string | null;
  selectionHash: string | null;
  holdoutRevealedAt: string | null;
  analyses: Analysis[];
  report?: ProjectReport;
  answers?: { text: string; at: string }[];
  priorExposures?: string[];
  searches?: ProjectSearch[];
  searchCheck?: SearchCheck;
  activeDispatchId: string | null;
  error: string;
  reason: string;
  createdAt: string;
  updatedAt: string;
}
export interface DispatchToolTrace {
  name: string;
  action?: string;
  ok: boolean;
  error?: string;
}
export interface DispatchTrace {
  outputTokens: number;
  finishKinds: string[];
  tools: DispatchToolTrace[];
}
export interface ModelDispatch {
  id: string;
  projectId: string;
  generation: number;
  stage: "planning" | "selection" | "report";
  status:
    | "pending"
    | "delivered"
    | "completed"
    | "cancelled"
    | "outcome_unknown";
  sessionId: string;
  messageId: string;
  createdAt: string;
  requestKeys: string[];
  usageKeys: string[];
  error: string;
  /** Per-dispatch tool/stream facts for idle-failure diagnosis; optional for legacy rows. */
  trace?: DispatchTrace;
}
export const projectControl = z
  .object({
    submissionId: id,
    id,
    expectedRevision: z.number().int().positive(),
    action: z.enum(["start", "pause", "resume", "cancel"]),
  })
  .strict();
export const nextAction = z.discriminatedUnion("action", [
  z
    .object({ action: z.literal("begin"), reason: z.string().min(1).max(2000) })
    .strict(),
  z
    .object({
      action: z.literal("select"),
      candidateId: id,
      reason: z.string().min(1).max(2000),
      evidenceIds: z.array(id).min(1).max(30),
    })
    .strict(),
  z
    .object({
      action: z.literal("propose"),
      definition: strategySchema,
      parentId: id.optional(),
      reason: z.string().min(1).max(2000),
      evidenceIds: z.array(id).min(1).max(30),
    })
    .strict(),
  z
    .object({
      action: z.literal("analyze"),
      kind: z.enum(["interpretation", "hypothesis"]),
      text: z.string().min(1).max(3000),
      claims: z.array(claimSchema).min(1).max(10).optional(),
      evidenceIds: z.array(id).min(1).max(30),
    })
    .strict(),
  z.object({ action: z.literal("finish") }).strict(),
  z
    .object({
      action: z.literal("request_input"),
      question: z.string().min(1).max(2000),
    })
    .strict(),
]);
export function needsSelectionBias(p: ResearchProject) {
  const initial = p.protocol.candidates?.length ?? 2;
  const appended = p.candidates.filter((c) => !c.searchId);
  return !!(
    p.protocol.search ||
    p.protocol.selectionBias ||
    appended.length > initial ||
    appended.some((c) => c.parentId)
  );
}
export function visibleExperiments(p: ResearchProject) {
  if (p.selectionHash) return p.experiments;
  return p.experiments.map((e) =>
    ["holdout", "stress"].includes(e.phase)
      ? { ...e, metrics: undefined, evaluation: undefined }
      : e,
  );
}
export function defaultCandidates(
  p: Pick<ProjectInput, "symbols" | "interval">,
) {
  const base = { symbols: p.symbols, interval: p.interval };
  return [
    strategySchema.parse({
      ...base,
      template: "sma_cross",
      fast: 20,
      slow: 60,
    }),
    strategySchema.parse({
      ...base,
      template: "breakout",
      entryPeriod: 20,
      exitPeriod: 10,
    }),
  ];
}

export const PROJECT_TOOL_TITLES: Record<string, string> = {
  qt_project_create: "提出研究委托",
  qt_project_read: "研究项目",
  qt_project_action: "研究下一步",
  qt_evidence_read: "核对研究证据",
};
