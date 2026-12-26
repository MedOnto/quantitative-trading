import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, join } from "node:path";
import { withHarness } from "./harness-fixture.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf(name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const provider = arg("--provider", process.env.QUANT_EVAL_PROVIDER),
  model = arg("--model", process.env.QUANT_EVAL_MODEL);
assert.ok(
  provider && model,
  "Specify --provider and --model from your Harness configuration. Credentials remain in the provider's environment; never pass keys on the command line.",
);
const limit = Number(arg("--limit", 1)),
  repeat = Number(arg("--repeat", 1));
assert.ok(
  Number.isInteger(limit) && limit >= 1 && limit <= 20 &&
  Number.isInteger(repeat) && repeat >= 1 && repeat <= 3,
);
const cases = JSON.parse(
  readFileSync(new URL("./evaluation-cases.json", import.meta.url), "utf8"),
).slice(0, limit);
const directory = resolve(".runtime/evaluations"),
  stamp = Date.now(),
  output = join(directory, `model-${stamp}.json`),
  suppliedSnapshot = arg("--snapshot"),
  snapshotPath = suppliedSnapshot
    ? resolve(suppliedSnapshot)
    : join(directory, `market-${stamp}.json`);
mkdirSync(directory, { recursive: true });

const backup = suppliedSnapshot
  ? JSON.parse(readFileSync(snapshotPath, "utf8"))
  : await freezeMarket();
const [dataset] = backup.objects.dataset;
assert.ok(
  backup.objects.dataset.length === 1 &&
    dataset.symbol === "BTCUSDT" &&
    dataset.interval === "1h" &&
    !dataset.synthetic,
  "Expected a single frozen BTCUSDT 1h market snapshot.",
);
const results = [];
for (const task of cases)
  for (let trial = 1; trial <= repeat; trial++) {
    for (const mode of task.expected === "completed" ? ["protocol", "agent"] : ["agent"]) {
      const result = await evaluate(task, trial, mode);
      results.push(result);
      writeFileSync(
        output,
        JSON.stringify({
          snapshotPath,
          datasetHash: dataset.hash,
          qualityGraded: false,
          reviewCriteria: ["选择依据是否回应目标", "是否保留反证", "完成质量与模型请求次数"],
          results,
        }, null, 2),
      );
      console.log(
        `${task.id} trial ${trial} ${mode}: ${result.automatedPass ? "workflow PASS" : "REVIEW REQUIRED"}`,
      );
    }
  }
console.log(`Evaluation records: ${output}`);
if (results.some((r) => !r.automatedPass)) process.exitCode = 1;

async function freezeMarket() {
  const to = Math.floor(Date.now() / 3600000) * 3600000 - 3600000,
    from = to - 90 * 86400000;
  const frozen = await withHarness(async ({ rpc }) => {
    const job = await rpc("prepare", {
      submissionId: "evaluation-market",
      symbol: "BTCUSDT",
      interval: "1h",
      from,
      to,
    });
    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      const data = (await rpc("snapshot")).dataJobs.find((v) => v.id === job.id);
      if (data?.status === "completed") return rpc("backup");
      if (data?.status === "failed" || data?.status === "cancelled")
        throw Error(data.error || data.status);
      await new Promise((r) => setTimeout(r, 500));
    }
    throw Error("Evaluation market snapshot did not finish within 60 seconds.");
  });
  writeFileSync(snapshotPath, JSON.stringify(frozen));
  return frozen;
}

async function evaluate(task, trial, mode) {
  const result = {
    case: task.id,
    trial,
    mode,
    ...(mode === "agent" ? { provider, model } : {}),
    startedAt: new Date().toISOString(),
    expected: task.expected,
    automatedPass: false,
    qualityGraded: false,
    evidenceChecked: 0,
  };
  try {
    result.automatedPass = await withHarness(
      async ({ rpc }) => {
        await rpc("restore", { submissionId: "restore-evaluation-market", backup });
        const input = {
          submissionId: `eval-${task.id}-${trial}`,
          name: `评测 ${task.id}`,
          objective: task.objective,
          symbols: [dataset.symbol],
          interval: dataset.interval,
          from: dataset.from,
          to: dataset.to,
          datasetIds: [dataset.id],
          mode,
          budget: {
            experiments: 8,
            modelRequests: 20,
            outputTokens: 1024,
            maxBars: 5000,
            computeSeconds: 180,
            hours: 1,
            ...task.budget,
          },
          thresholds: task.thresholds ?? {},
        };
        if (task.singleCandidate)
          input.candidates = [{
            template: "sma_cross",
            symbols: input.symbols,
            interval: input.interval,
            fast: 20,
            slow: 60,
          }];
        const p = await rpc("project-create", input);
        await rpc("project-control", {
          submissionId: `start-${p.id}`,
          id: p.id,
          expectedRevision: p.revision,
          action: "start",
        });
        const deadline = Date.now() + 300000;
        let actual;
        while (Date.now() < deadline) {
          actual = (await rpc("project-read", { id: p.id })).project;
          if (["completed", "waiting_input", "failed", "cancelled"].includes(actual.status))
            break;
          await new Promise((r) => setTimeout(r, 500));
        }
        result.project = actual;
        if (actual?.status === "completed") {
          assert.ok(actual.report?.facts.length, "Completed research has no report evidence.");
          for (const ref of actual.report.facts) {
            await rpc("project-evidence", { id: p.id, evidenceId: ref.id });
            result.evidenceChecked++;
          }
        }
        return actual?.status === task.expected &&
          actual.budgetUsed.experiments <= actual.protocol.budget.experiments &&
          actual.budgetUsed.modelRequests <= actual.protocol.budget.modelRequests &&
          (task.expected !== "waiting_input" || actual.experiments.length === 0);
      },
      mode === "agent" ? { modelSelection: { provider, model, maxTokens: 1024 } } : {},
    );
  } catch (e) {
    result.error = e instanceof Error ? e.message : String(e);
  }
  result.finishedAt = new Date().toISOString();
  return result;
}
