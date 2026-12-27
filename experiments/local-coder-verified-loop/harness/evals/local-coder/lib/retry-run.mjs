// Retry until the story's acceptance test passes: a hosted model writes one test before any code, then the coder gets fresh attempts
// (it never sees the test, so a wrong test cannot steer it) and the first that passes is delivered; if none does, the first one is.
// The first attempt is also what a run without retries would have delivered, so one run shows what retrying changed.
export async function runWithRetries({ attempt, write, accepts, maximumAttempts = 3 }) {
  const started = Date.now();
  const written = await write();
  const tried = [];
  let delivered = null;
  while (tried.length < maximumAttempts && delivered === null) {
    const record = await attempt();
    let accepted = null;
    if (written.content) {
      try { accepted = Boolean(record.patch?.trim()) && accepts(written, record.patch); } catch { accepted = false; }
    }
    tried.push({ record, accepted });
    // Without a usable test there is nothing to retry against.
    if (accepted || !written.content) delivered = tried.length - 1;
  }
  const chosen = tried[delivered ?? 0];
  const grade = ({ score, success, components }) => ({ score, success, components });
  return { ...chosen.record, seconds: Math.round((Date.now() - started) / 100) / 10,
    tokens: tried.reduce((sum, { record }) => ({ prompt: sum.prompt + record.tokens.prompt, completion: sum.completion + record.tokens.completion }), { prompt: 0, completion: 0 }),
    first: grade(tried[0].record),
    retry: { usableTest: Boolean(written.content), test: written.content, writerAttempts: written.writerAttempts, writerTokens: written.tokens, passedTest: delivered !== null && Boolean(chosen.accepted), delivered: delivered ?? 0,
      attempts: tried.map(({ record, accepted }) => ({ ...grade(record), accepted, endReason: record.endReason, seconds: record.seconds, turns: record.turns })) } };
}
