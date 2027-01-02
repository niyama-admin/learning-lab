/**
 * The statistics the eval decides on. Variance is part of the score, not a footnote: a model that is excellent half the time and
 * poor the other half is worse for an unattended loop than one that is steadily good, so a model is ranked by its mean minus one
 * sample standard deviation (the risk-adjusted score), and a task counts as reliably solved only when it passes on every repeat.
 */
export const mean = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : 0);

/** Sample standard deviation (n - 1); 0 for fewer than two values. */
export function standardDeviation(values) {
  if (values.length < 2) return 0;
  const centre = mean(values);
  return Math.sqrt(values.reduce((sum, value) => sum + (value - centre) ** 2, 0) / (values.length - 1));
}

export const round = (value, places = 3) => Math.round(value * 10 ** places) / 10 ** places;

/** One model on one task over its repeats. */
export function summarizeRuns(runs) {
  const scores = runs.map((run) => run.score);
  const sd = standardDeviation(scores);
  return {
    repeats: runs.length,
    mean: round(mean(scores)), sd: round(sd), min: round(Math.min(...scores)), max: round(Math.max(...scores)),
    riskAdjusted: round(Math.max(0, mean(scores) - sd)),
    successRate: round(runs.filter((run) => run.success).length / runs.length),
    reliable: runs.length > 0 && runs.every((run) => run.success),
    turns: round(mean(runs.map((run) => run.turns)), 1),
    seconds: round(mean(runs.map((run) => run.seconds)), 1),
  };
}

/**
 * How alike a model's answers are across repeats: the mean pairwise Jaccard similarity of the sets of added lines. 1 means it wrote
 * the same code every time; near 0 means every run was different. Reported beside the score, never instead of it.
 */
export function consistency(patchLineSets) {
  const sets = patchLineSets.filter((set) => set.size > 0);
  if (sets.length < 2) return sets.length === 1 ? 1 : 0;
  const similarities = [];
  for (let i = 0; i < sets.length; i += 1) {
    for (let j = i + 1; j < sets.length; j += 1) {
      const shared = [...sets[i]].filter((line) => sets[j].has(line)).length;
      similarities.push(shared / (sets[i].size + sets[j].size - shared));
    }
  }
  return round(mean(similarities));
}

/** Per-model, per-family and per-task aggregates from the run records. */
export function aggregate(allRuns) {
  // A suite without hidden tests (graded: false) has no meaningful score: its records are kept for traces and efficiency, never pooled.
  const runs = allRuns.filter((run) => !run.ungraded);
  const byModel = new Map();
  for (const run of runs) {
    if (!byModel.has(run.model)) byModel.set(run.model, []);
    byModel.get(run.model).push(run);
  }
  return [...byModel].map(([model, modelRuns]) => {
    const tasks = {};
    for (const taskId of [...new Set(modelRuns.map((run) => run.task))].sort()) {
      const taskRuns = modelRuns.filter((run) => run.task === taskId);
      tasks[taskId] = { family: taskRuns[0].family, ...summarizeRuns(taskRuns),
        consistency: consistency(taskRuns.map((run) => new Set(run.addedLines ?? []))) };
    }
    const families = {};
    for (const family of [...new Set(Object.values(tasks).map((task) => task.family))].sort()) {
      const members = Object.values(tasks).filter((task) => task.family === family);
      families[family] = { tasks: members.length, mean: round(mean(members.map((task) => task.mean))), sd: round(mean(members.map((task) => task.sd))),
        riskAdjusted: round(mean(members.map((task) => task.riskAdjusted))), reliableTasks: members.filter((task) => task.reliable).length };
    }
    const all = Object.values(tasks);
    return { model, tasks, families, overall: { tasks: all.length, mean: round(mean(all.map((task) => task.mean))), sd: round(mean(all.map((task) => task.sd))),
      riskAdjusted: round(mean(all.map((task) => task.riskAdjusted))), reliableTasks: all.filter((task) => task.reliable).length,
      successRate: round(mean(all.map((task) => task.successRate))), turns: round(mean(all.map((task) => task.turns)), 1), seconds: round(mean(all.map((task) => task.seconds)), 1) } };
  });
}

/** Protocol results: pass rate per model and per case, and the rate of server errors (HTTP 5xx), which no later retry can recover. */
export function aggregateProtocol(records) {
  const models = {};
  for (const record of records) {
    const model = (models[record.model] ??= { cases: {}, total: 0, passed: 0, serverErrors: 0 });
    const entry = (model.cases[record.case] ??= { total: 0, passed: 0, serverErrors: 0 });
    for (const target of [model, entry]) {
      target.total += 1;
      if (record.pass) target.passed += 1;
      if (record.httpStatus >= 500) target.serverErrors += 1;
    }
  }
  for (const model of Object.values(models)) {
    model.passRate = round(model.passed / model.total);
    model.serverErrorRate = round(model.serverErrors / model.total);
    for (const entry of Object.values(model.cases)) { entry.passRate = round(entry.passed / entry.total); entry.serverErrorRate = round(entry.serverErrors / entry.total); }
  }
  return models;
}

/**
 * The gate a model must clear before its task scores count: a protocol pass rate of at least `minimumPassRate` and a server-error
 * rate of at most `maximumServerErrorRate`. A model that cannot emit a well-formed tool call reliably is out, however good its code is.
 */
export function clearsProtocolGate(protocolModel, { minimumPassRate = 0.9, maximumServerErrorRate = 0.02 } = {}) {
  return Boolean(protocolModel) && protocolModel.passRate >= minimumPassRate && protocolModel.serverErrorRate <= maximumServerErrorRate;
}
