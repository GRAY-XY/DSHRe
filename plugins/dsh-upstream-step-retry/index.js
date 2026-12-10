import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export const name = "dsh-upstream-step-retry";
export const inject = ["agents", "userQuestions"];

const delayMs = 1_000;
const maxRetries = 20;
const policyKey = "dsh-upstream-step-retry/v1";
const questionId = "dsh-upstream-step-retry/manual";
const retryLabel = "Retry manually";
const stopLabel = "End turn";
const closedQuestionCodes = new Set([
  "ASK_ABORTED", "ASK_CANCELLED", "CALLER_NOT_LIVE", "DELEGATED_CALLER", "NO_PROVIDER",
]);

function retryChain(session, turn, step, provider) {
  let last;
  for (let seq = session.seq - 1; seq >= 0; seq--) {
    const { type, data } = session.eventAt(seq);
    if (data?.turn !== turn || data.step !== step) continue;
    if (type === "step/start") break;
    if (type !== "llm/retry" || data.policyKey !== policyKey || data.provider !== provider) continue;
    last ??= data;
    // A V4 policy chain has one ID, including attempts written before a plugin reload.
    if (data.retry === 1) return { retry: last.retry + 1, retryId: data.retryId };
  }
  return { retry: (last?.retry ?? 0) + 1, retryId: last?.retryId };
}

async function waitForManualRetry(ctx, agent, turn, step, signal) {
  try {
    const { answers } = await ctx.userQuestions.ask({
      agent,
      signal,
      questions: [{
        id: questionId,
        header: "Upstream request failed",
        question: "Automatic retries exhausted",
        detail: `Retry manually to resume the model request at turn ${turn}, step ${step}.`,
        options: [{ label: retryLabel }, { label: stopLabel }],
      }],
    });
    return !signal.aborted && answers.some((answer) =>
      answer.id === questionId &&
      answer.selected.length === 1 &&
      answer.selected[0] === retryLabel &&
      answer.custom === undefined
    );
  } catch (error) {
    if (!signal.aborted && !closedQuestionCodes.has(error?.code)) {
      ctx.logger.warn("Could not display the same-step retry choice: %s", error?.message);
    }
    return false;
  }
}

export function apply(ctx) {
  const lifetime = new AbortController();
  ctx.effect(() => () => lifetime.abort(), "cancel upstream retry on unload");

  ctx.on("agent/request-error", async ({ agent, turn, step, provider, failure, signal }, next) => {
    if (failure.code !== "PI_AI_ERROR" ||
        !/^The upstream request failed\.?$/i.test(failure.message.trim())) {
      return next();
    }

    const retrySignal = AbortSignal.any([signal, lifetime.signal]);
    if (retrySignal.aborted) return;
    const { session } = agent;
    const { retry, retryId: priorId } = retryChain(session, turn, step, provider);
    if (retry > maxRetries) {
      if (await waitForManualRetry(ctx, agent, turn, step, retrySignal)) return { kind: "retry" };
      if (!retrySignal.aborted) return next();
      return;
    }

    const retryId = priorId ?? randomUUID();
    session.append("llm/retry", {
      retryId, turn, step, provider, policyKey, delayMs,
      mode: "normal", retry, maxRetries,
      failure: { code: failure.code, message: failure.message },
    });

    try {
      await sleep(delayMs, undefined, { signal: retrySignal });
    } catch (error) {
      if (retrySignal.aborted && error.name === "AbortError") return;
      throw error;
    }
    if (retrySignal.aborted) return;

    session.append("llm/retry-started", { retryId, turn, step, retry });
    return { kind: "retry" };
  }, { prepend: true });

  ctx.logger.info("Enabled up to %d automatic same-step upstream retries followed by a manual retry choice",
    maxRetries);
}
