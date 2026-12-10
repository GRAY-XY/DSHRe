import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

export const name = "dsh-step-regenerate";
export const inject = ["agents", "llm", "profileContext", "sessionController", "sessionQuery", "sessions", "tools"];
const variantType = "plugin:dsh-step-regenerate/variant";
const selectionType = "plugin:dsh-step-regenerate/selection";
const slotSource = "dsh-step-regenerate-slot";
const receiptSources = new Set(["subagent-settled", "agent-message", "team-message"]);

function turnAt(events, seq) {
  const event = events[seq];
  return event?.type === "assistant/message" || event?.type === "turn/end" ? event.data.turn : undefined;
}

function retryPosition(events, anchorSeq) {
  const anchor = events[anchorSeq];
  const turn = turnAt(events, anchorSeq);
  if (turn === undefined) return;
  const turnEnd = anchor.type === "turn/end" ? anchor : events.slice(anchorSeq + 1).find((event) =>
    event.type === "turn/end" && event.data.turn === turn);
  if (!turnEnd) return;
  const turnStart = events.slice(0, turnEnd.seq).findLast((event) =>
    event.type === "turn/start" && event.data.turn === turn);
  if (!turnStart) return;
  const body = events.slice(turnStart.seq + 1, turnEnd.seq);
  const userIndex = body.findLastIndex((event) =>
    event.type === "user/message" && event.data.source.kind === "user");
  const inputIndex = userIndex >= 0 ? userIndex : body.findIndex((event) =>
    event.type === "user/message" && receiptSources.has(event.data.source.kind));
  if (inputIndex < 0) return;
  const stepStart = body.slice(0, inputIndex).findLast((event) => event.type === "step/start");
  if (!stepStart) return;
  const boundary = body.slice(inputIndex + 1).find((event) =>
    (event.type === "assistant/message" || event.type === "assistant/attempt" || event.type === "step/end") &&
    event.data.turn === turn && event.data.step === stepStart.data.step);
  if (!boundary) return;
  const lastStep = body.findLast((event) => event.type === "step/start");
  let failed;
  if (lastStep && ["error", "aborted"].includes(turnEnd.data.reason.kind)) {
    const finalStep = body.filter((event) => event.seq > lastStep.seq && event.data.step === lastStep.data.step);
    const settled = finalStep.findLast(({ type }) => type === "assistant/message" || type === "assistant/attempt");
    // A completed assistant message can have executed tools and must stay in the prefix.
    if (settled?.type === "assistant/attempt" || settled?.data.interrupted === true) {
      failed = settled.seq;
    } else if (!settled && !finalStep.some(({ type }) => type === "tool/call" || type === "tool/result")) {
      failed = finalStep.find(({ type }) => type === "step/end")?.seq;
    }
  }
  return { before: boundary.seq, failed, turn, end: turnEnd.seq, receipt: userIndex < 0 };
}

export async function apply(ctx) {
  const require = createRequire(ctx.profileContext.installAnchor);
  const load = (dependency) => import(pathToFileURL(require.resolve(dependency)).href);
  const [protocol, session, llm, { writeFileAtomic }] = await Promise.all([
    load("@deepseek-ai/dsh-typert-protocol"),
    load("@deepseek-ai/dsh-session"),
    load("@deepseek-ai/dsh-llm"),
    load("@deepseek-ai/dsh-atomic-write"),
  ]);
  // Committed selections remain readable across a reload of the UI/RPC plugin.
  if (!ctx.sessions.messageProjections.some(({ type }) => type === selectionType)) {
    ctx.root.sessions.registerMessageProjection({
      type: selectionType,
      project(event, surface) {
        const get = (seq) => surface.events[seq - surface.baseSeq];
        const variant = get(event.data.variantSeq);
        if (variant?.type !== variantType) return new Map();
        const { original, messages, slots } = variant.data;
        const useRetry = event.data.selected === "retry";
        const projected = new Map(original.map(({ seq, override }) => [seq,
          useRetry ? null : override === undefined ? session.deriveEventMessage(get(seq)) : override]));
        slots.forEach((seq, index) => projected.set(seq, useRetry ? messages[index] ?? null : null));
        return projected;
      },
    });
  }
  const { TypertRemoteService, Remote, RemoteError } = protocol;
  const root = join(ctx.profileContext.home, "storages", name);
  const lifecycle = new AbortController();
  const jobs = new Map();
  ctx.effect(() => () => {
    for (const [sourceId, job] of jobs) {
      if (job.snapshot.running) ctx.emit("dsh-step-regenerate/notch-status", sourceId, null);
    }
    lifecycle.abort();
  }, "cancel regeneration on unload");
  const followers = new Map();
  const toolObservers = new WeakMap();
  ctx.on("tools/result", (execution, result) => {
    const observer = toolObservers.get(execution.signal);
    if (observer && observer.agent === execution.agent && execution.parent === undefined) {
      observer.result(execution.callId, result);
    }
  });
  const initializers = [];
  const generation = randomUUID();
  let revision = 0;

  function requireOwner(host, sourceId) {
    if (host.invocation?.peer.principal.kind !== "owner") {
      throw new RemoteError("remote-access/denied", "Only the local owner can access regenerated replies.", {});
    }
    if (typeof sourceId !== "string" || !sourceId.length || sourceId.length > 200) {
      throw new RemoteError("gateway/bad-request", "Invalid conversation.", {});
    }
  }

  function resultPath(host, sourceId, anchorSeq, version = "retry") {
    requireOwner(host, sourceId);
    if (!Number.isSafeInteger(anchorSeq) || anchorSeq < 0) {
      throw new RemoteError("gateway/bad-request", "Invalid conversation or step.", {});
    }
    const sessionFolder = createHash("sha256").update(sourceId).digest("hex");
    return join(root, sessionFolder, version === "step" ? `${anchorSeq}.step.json` : `${anchorSeq}.json`);
  }

  function update(sourceId, job, patch) {
    job.snapshot = { ...job.snapshot, ...patch, revision: ++revision };
    const { running, phase } = job.snapshot;
    const notchStatus = running ? "working" : phase === "complete" ? "done" : phase === "error" ? "error" : null;
    if (!lifecycle.signal.aborted && job.notchStatus !== notchStatus) {
      job.notchStatus = notchStatus;
      ctx.emit("dsh-step-regenerate/notch-status", sourceId, notchStatus);
    }
    for (const notify of followers.get(sourceId) ?? []) notify();
  }

  function progressSnapshot(sourceId) {
    const job = jobs.get(sourceId)?.snapshot ?? null;
    return { cursor: `${generation}:${job?.revision ?? revision}`, job };
  }

  function visibleText(blocks) {
    return blocks.filter((part) => part.type === "text").map((part) => part.text).join("\n\n");
  }

  function originalPreview(events, anchorSeq) {
    const anchor = events[anchorSeq];
    const message = anchor?.type === "assistant/message" ? anchor : events.slice(0, anchorSeq).findLast((event) =>
      event.type === "assistant/message" && event.data.turn === anchor?.data.turn &&
      event.data.message.content.some((part) => part.type === "text" && part.text.trim()));
    if (!message) return "";
    const text = visibleText(message.data.message.content).trim().replace(/\s+/gu, " ");
    const excerpt = text.match(/^.{0,96}/u)[0];
    return excerpt.length < text.length ? `${excerpt}…` : excerpt;
  }

  function turnRecord(events, event, type, anchorSeq) {
    if (event.type !== type) return false;
    const turn = turnAt(events, anchorSeq);
    return event.data.anchorSeq === anchorSeq || (turn !== undefined && turnAt(events, event.data.anchorSeq) === turn);
  }

  function variantFor(events, anchorSeq, version) {
    return events.findLast((event) => turnRecord(events, event, variantType, anchorSeq) &&
      (event.data.version ?? "retry") === version);
  }

  function selectedVariant(events, anchorSeq) {
    const selection = events.findLast((event) => turnRecord(events, event, selectionType, anchorSeq));
    const variant = events[selection?.data.variantSeq];
    return selection?.data.selected === "retry" && variant?.type === variantType ? variant : undefined;
  }

  function versionOf(variant) {
    return variant ? variant.data.version ?? "retry" : "original";
  }

  function placeVariant(live, anchorSeq, position, version, messages, response) {
    const events = live.snapshotEvents();
    const existing = variantFor(events, anchorSeq, version)?.data;
    const slots = [...(existing?.slots ?? [])];
    const nodes = new Set(live.surface.nodes);
    if ((!isLatestTurn(events, position) && slots.length < messages.length) ||
        (existing && !variantOnSurface(existing, nodes))) return;
    const active = selectedVariant(events, anchorSeq);
    const previousOriginal = new Map(active?.data.original.map((item) => [item.seq, item]));
    const original = existing?.original ?? [...nodes].filter((seq) => seq >= position.before && seq < position.end &&
      (events[seq].type === "assistant/message" || events[seq].type === "tool/result")).map((seq) => {
      if (previousOriginal.has(seq)) return previousOriginal.get(seq);
      const raw = session.deriveEventMessage(events[seq]);
      const current = live.deriveEventMessage(events[seq]);
      return raw === current ? { seq } : { seq, override: current };
    });
    // Empty native surface entries reserve the regenerated messages' position without adding a user turn.
    // One ignorable selection event switches the entire model-visible response at once.
    while (slots.length < messages.length) {
      slots.push(live.append("user/message", llm.createUserMessage({
        source: { kind: slotSource }, content: [],
      }), { surfaceOp: "append" }).seq);
    }
    return session.appendPluginRecord(live, variantType, { anchorSeq, version, original, slots, messages, response });
  }

  function selectVersion(live, anchorSeq, oldVariant, newVariantSeq) {
    if (oldVariant?.seq === newVariantSeq) return;
    if (oldVariant && newVariantSeq !== undefined) {
      // A step retry may replace a smaller span than the previously selected whole turn.
      session.appendPluginRecord(live, selectionType, { anchorSeq, variantSeq: oldVariant.seq, selected: "original" });
    }
    const variantSeq = newVariantSeq ?? oldVariant?.seq;
    if (variantSeq !== undefined) {
      session.appendPluginRecord(live, selectionType, { anchorSeq, variantSeq,
        selected: newVariantSeq === undefined ? "original" : "retry" });
    }
  }

  function isLatestTurn(events, position) {
    return position !== undefined && events.findLast((event) => event.type === "step/start")?.data.turn === position.turn;
  }

  function variantOnSurface(variant, nodes) {
    return !variant.viewOnly && variant.slots.every((seq) => nodes.has(seq)) && variant.original.every(({ seq }) => nodes.has(seq));
  }

  function requestWithoutOldImages(messages, count) {
    if (!Number.isSafeInteger(count) || count <= 0) return;
    let remaining = count;
    const updated = messages.map((message) => {
      if (remaining <= 0 || (message.role !== "user" && message.role !== "tool")) return message;
      let changed = false;
      const content = message.content.map((block) => {
        if (remaining <= 0 || block.type !== "image" || block.offloaded === true) return block;
        remaining--;
        changed = true;
        return { ...block, offloaded: true };
      });
      return changed ? { ...message, content } : message;
    });
    return remaining < count ? updated : undefined;
  }

  async function readAnswer(filename, signal) {
    try {
      const value = JSON.parse(await readFile(filename, { encoding: "utf8", signal }));
      if (typeof value?.text !== "string" || typeof value.truncated !== "boolean") throw new Error("invalid stored variant");
      return { text: value.text, truncated: value.truncated,
        toolCalls: Number.isSafeInteger(value.toolCalls) ? value.toolCalls : 0,
        ...(Array.isArray(value.trace) ? { trace: value.trace } : {}) };
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      if (signal.aborted) throw error;
      throw new RemoteError("step-regenerate/read-failed", "Could not read the saved retry result.", {});
    }
  }

  function previewText(text, limit) {
    return text.length > limit ? text.slice(0, limit) + "…" : text;
  }

  function toolPreview(result) {
    return previewText(result.content.map((block) =>
      block.type === "text" ? previewText(block.text, 4000) : block.type === "image" ? "[Image]" : "[Attachment]"
    ).join("\n"), 4000);
  }

  function reasoningPreview(text) {
    const opening = "<signature>";
    const closing = "</signature>";
    if (opening.startsWith(text)) return "";
    if (text.startsWith(opening)) {
      const end = text.indexOf(closing, opening.length);
      if (end < 0) return "";
      text = text.slice(end + closing.length).replace(/^(?:\r?\n)+/u, "");
    }
    return previewText(text, 24000);
  }

  async function modelStep(host, request, showBlocks) {
    const assembler = new llm.BlockAssembler();
    let timer;
    function publish() {
      clearTimeout(timer);
      timer = undefined;
      const blocks = assembler.interruptedBlocks().map(({ type, text }) => ({
        type, text: type === "reasoning" ? reasoningPreview(text) : text,
      })).filter(({ text }) => text.trim());
      if (blocks.length) showBlocks(blocks);
    }
    try {
      for await (const chunk of host.llm.stream(llm.markAgentLoopRequest(Object.freeze(request)))) {
        request.signal.throwIfAborted();
        assembler.push(chunk);
        if (chunk.type === "reasoning-delta" || chunk.type === "text-delta" ||
            (chunk.type === "block-end" && ["text", "reasoning"].includes(chunk.block.type))) {
          timer ??= setTimeout(publish, 80);
        }
      }
      request.signal.throwIfAborted();
    } finally {
      if (timer !== undefined) publish();
    }
    const { finish, replayState } = assembler;
    const content = finish.kind === "error" || finish.kind === "aborted" ? [] : assembler.blocks();
    return { finish, replayState, content };
  }

  async function generate(host, request, agent, progress) {
    const { provider, model, reasoningEffort, signal } = request;
    let messages = [...request.messages];
    const seen = new Set(messages.flatMap((message) => message.role === "assistant"
      ? message.content.filter((part) => part.type === "tool-call").map((part) => part.id)
      : []));
    let toolCalls = 0;
    let trace = [];
    while (true) {
      let attempt = { blocks: [], tools: [] };
      trace = [...trace, attempt];
      const show = (patch, frame = {}) => {
        attempt = { ...attempt, ...patch };
        trace = [...trace.slice(0, -1), attempt];
        progress({ ...frame, trace });
      };
      show({}, { phase: "generating", text: "", toolCalls, toolNames: [] });
      const { finish, replayState, content } = await modelStep(host, { ...request, messages: [...messages] }, (blocks) => {
        const text = visibleText(blocks);
        show({ blocks }, { phase: text ? "generating" : "reasoning", text });
      });
      if (finish.kind === "error" || finish.kind === "aborted") {
        const failure = finish.failure;
        const shortened = failure?.code === llm.IMAGE_OFFLOAD_REQUIRED_CODE &&
          requestWithoutOldImages(messages, failure.offloadImages);
        if (shortened) {
          messages = shortened;
          if (!attempt.blocks.length) trace = trace.slice(0, -1);
          continue;
        }
        throw new RemoteError("step-regenerate/upstream", `Retry failed (${failure?.code ?? finish.kind}).`, {});
      }
      const truncated = finish.kind === "max-tokens";
      const text = visibleText(content);
      const calls = content.filter((part) => part.type === "tool-call");
      const assistant = (blocks) => llm.createAssistantMessage({
        content: blocks,
        source: { provider, model, ...(replayState === undefined ? {} : { replayState }) },
      });
      if (truncated || (calls.length === 0 && finish.kind !== "tool-calls")) {
        if (!text.trim()) {
          throw new RemoteError("step-regenerate/no-output", "The model returned no displayable reply.", {});
        }
        messages.push(assistant(truncated ? content.filter((part) => part.type !== "tool-call") : content));
        return { text, truncated, toolCalls, trace, messages: messages.slice(request.messages.length) };
      }
      if (calls.length === 0) {
        throw new RemoteError("step-regenerate/incomplete-tool", "The model requested a tool, but the stream did not return a complete tool call.", {});
      }
      for (const call of calls) {
        if (seen.has(call.id)) {
          throw new RemoteError("step-regenerate/duplicate-tool", "The model reused a tool call ID.", {});
        }
        seen.add(call.id);
      }
      messages.push(assistant(content));

      show({ tools: calls.map(({ id, name }) => ({ id, name, status: "pending" })) },
        { phase: "tools", text, toolNames: [...new Set(calls.map((call) => call.name))] });
      const showResult = (callId, result) => {
        if (!attempt.tools.some((tool) => tool.id === callId && tool.status === "pending")) return;
        show({ tools: attempt.tools.map((tool) => tool.id === callId ?
          { ...tool, status: result.isError ? "error" : "complete", result: toolPreview(result) } : tool) });
      };
      const toolSet = await host.tools.resolve({
        agent, signal,
        modelSelection: { provider, model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) },
      });
      toolObservers.set(signal, { agent, result: showResult });
      let batch;
      try {
        batch = await host.tools.execute({ calls, signal, agent, toolSet });
      } finally {
        toolObservers.delete(signal);
        toolSet.dispose();
      }
      toolCalls += batch.results.length;
      for (const { callId, result } of batch.results) {
        showResult(callId, result);
        messages.push(llm.createToolResultMessage({
          callId, content: result.content, isError: result.isError,
        }));
      }
      messages.push(...batch.additionalContexts);
      signal.throwIfAborted();
      if (batch.concluded) {
        return { text: text.trim() ? text : "Tool calls completed.", truncated: false, toolCalls, trace,
          messages: messages.slice(request.messages.length) };
      }
    }
  }

  class StepRegenerator extends TypertRemoteService {
    constructor(host) {
      super(host, "stepRegenerator");
      for (const init of initializers) init.call(this);
    }

    async saved(sourceId, anchorSeq, signal) {
      const host = this.ctx;
      const filename = resultPath(host, sourceId, anchorSeq);
      const live = host.sessions.get(sourceId);
      const observation = live ? undefined : await host.sessionQuery.observeSession(sourceId, { signal });
      try {
        const events = live?.snapshotEvents() ?? observation.events;
        const header = live?.header ?? observation.header;
        const position = retryPosition(events, anchorSeq);
        const allowed = header.origin !== "subagent" && position !== undefined;
        const latest = allowed && isLatestTurn(events, position);
        const variants = {};
        const whole = variantFor(events, anchorSeq, "retry");
        const step = variantFor(events, anchorSeq, "step");
        if (whole || step) {
          const nodes = new Set(live?.surface.nodes ??
            session.foldSurface(events, host.sessions.messageProjections).nodes);
          for (const [key, variant] of [["retry", whole], ["step", step]]) {
            if (variant) variants[key] = { ...variant.data.response, canContinue: variantOnSurface(variant.data, nodes) };
          }
        }
        if (!whole) {
          const legacy = await readAnswer(filename, signal);
          if (legacy) variants.retry = { ...legacy, canContinue: latest };
        }
        const selected = versionOf(selectedVariant(events, anchorSeq));
        return { ...(variants[selected] ?? variants.retry ?? variants.step), variants, selected,
          canRetryTurn: allowed,
          canRetryStep: allowed && position.failed !== undefined,
          receipt: position?.receipt === true,
          originalPreview: originalPreview(events, anchorSeq) };
      } finally {
        observation?.[Symbol.dispose]();
      }
    }

    async choose(sourceId, anchorSeq, selected, signal) {
      const host = this.ctx;
      const filename = resultPath(host, sourceId, anchorSeq);
      if (selected !== "original" && selected !== "retry" && selected !== "step") {
        throw new RemoteError("gateway/bad-request", "Invalid reply version.", {});
      }
      if (jobs.get(sourceId)?.snapshot.running) {
        throw new RemoteError("step-regenerate/agent-active", "Wait for this retry to finish before switching versions.", {});
      }
      const observation = await host.sessionQuery.observeSession(sourceId, { signal });
      try {
        const agent = host.agents.get(sourceId) ?? await host.sessionController.agents.resume(sourceId, observation);
        signal.throwIfAborted();
        if (agent.status === "running") {
          throw new RemoteError("step-regenerate/agent-active", "Wait for the current reply to finish before switching versions.", {});
        }
        const chosen = await agent.runMaintenance(async (maintenanceSignal) => {
          const live = agent.session;
          const events = live.snapshotEvents();
          const position = retryPosition(events, anchorSeq);
          if (!position || observation.header.origin === "subagent") {
            throw new RemoteError("step-regenerate/unavailable", "No switchable reply was found.", {});
          }
          const active = selectedVariant(events, anchorSeq);
          const existing = selected === "original" ? active : variantFor(events, anchorSeq, selected);
          let variantSeq = existing?.seq;
          const choiceSignal = AbortSignal.any([signal, maintenanceSignal]);
          if (variantSeq === undefined && selected === "retry") {
            const savedReply = await readAnswer(filename, choiceSignal);
            const config = session.foldRequestHeader(events.slice(0, position.before))?.config;
            if (savedReply && config?.provider && config.model) {
              choiceSignal.throwIfAborted();
              variantSeq = placeVariant(live, anchorSeq, position, "retry", [llm.createAssistantMessage({
                source: { provider: config.provider, model: config.model }, content: [{ type: "text", text: savedReply.text }],
              })], savedReply);
            }
          }
          if (selected === "original" && !active) return { selected };
          if (variantSeq === undefined || (existing && !variantOnSurface(existing.data, new Set(live.surface.nodes)))) {
            throw new RemoteError("step-regenerate/unavailable", "This retry version can no longer be used to continue the conversation.", {});
          }
          choiceSignal.throwIfAborted();
          if (active?.seq !== (selected === "original" ? undefined : variantSeq)) {
            selectVersion(live, anchorSeq, active, selected === "original" ? undefined : variantSeq);
            await host.sessions.flush(live);
          }
          return { selected };
        });
        const job = jobs.get(sourceId);
        if (job?.snapshot.phase === "complete" && job.snapshot.anchorSeq === anchorSeq) update(sourceId, job, chosen);
        return chosen;
      } finally {
        observation[Symbol.dispose]();
      }
    }

    start(sourceId, anchorSeq, signal) {
      return this.startJob(sourceId, anchorSeq, "retry", signal);
    }

    startStep(sourceId, anchorSeq, signal) {
      return this.startJob(sourceId, anchorSeq, "step", signal);
    }

    startJob(sourceId, anchorSeq, version, signal) {
      const host = this.ctx;
      const filename = resultPath(host, sourceId, anchorSeq, version);
      signal.throwIfAborted();
      lifecycle.signal.throwIfAborted();
      const current = jobs.get(sourceId);
      if (current?.snapshot.running) {
        const live = host.sessions.get(sourceId);
        const turn = live && turnAt(live.snapshotEvents(), anchorSeq);
        if (current.snapshot.anchorSeq === anchorSeq || (turn !== undefined && current.snapshot.turn === turn)) return current.snapshot;
        throw new RemoteError("step-regenerate/agent-active", "This conversation is already retrying a different turn.", {});
      }
      clearTimeout(current?.expire);
      const job = { controller: new AbortController(), snapshot: {
        id: randomUUID(), anchorSeq, version, running: true, phase: "preparing", text: "", toolCalls: 0, toolNames: [], trace: [],
      } };
      jobs.set(sourceId, job);
      update(sourceId, job, {});
      void this.run(host, sourceId, anchorSeq, filename, job).catch((error) => {
        host.logger.warn("Could not release the turn retry: %s", error);
      });
      return job.snapshot;
    }

    progress(sourceId, after, signal) {
      requireOwner(this.ctx, sourceId);
      const subscription = AbortSignal.any([signal, lifecycle.signal]);
      subscription.throwIfAborted();
      const current = progressSnapshot(sourceId);
      if (current.cursor !== after) return current;
      return new Promise((resolve) => {
        const listeners = followers.get(sourceId) ?? new Set();
        followers.set(sourceId, listeners);
        const timer = setTimeout(finish, 10_000);
        listeners.add(finish);
        subscription.addEventListener("abort", finish, { once: true });
        function finish() {
          clearTimeout(timer);
          subscription.removeEventListener("abort", finish);
          listeners.delete(finish);
          if (!listeners.size) followers.delete(sourceId);
          resolve(progressSnapshot(sourceId));
        }
      });
    }

    cancel(sourceId, jobId) {
      requireOwner(this.ctx, sourceId);
      const job = jobs.get(sourceId);
      if (job?.snapshot.running && job.snapshot.id === jobId) {
        update(sourceId, job, { phase: "cancelling" });
        job.controller.abort();
      }
      return job?.snapshot ?? null;
    }

    async run(host, sourceId, anchorSeq, filename, job) {
      let requestSignal = AbortSignal.any([job.controller.signal, lifecycle.signal]);
      const progress = (patch) => {
        if (!requestSignal.aborted) update(sourceId, job, patch);
      };
      let observation;
      try {
        requestSignal.throwIfAborted();
        observation = await host.sessionQuery.observeSession(sourceId, { signal: requestSignal });
        const position = retryPosition(observation.events, anchorSeq);
        if (!position || observation.header.origin === "subagent") {
          throw new RemoteError("step-regenerate/unavailable", "No user input or subagent notification is available to replay for this turn.", {});
        }
        progress({ turn: position.turn });
        const { version } = job.snapshot;
        const before = version === "step" ? position.failed : position.before;
        if (before === undefined) {
          throw new RemoteError("step-regenerate/unavailable", "This turn has no failed model step that can be retried separately.", {});
        }
        const prefix = session.buildForkSeed(observation.events, before - 1);
        const closers = prefix.slice(before + 1);
        if (closers.length !== 2 || closers[0].type !== "step/end" || closers[1].type !== "turn/end") {
          throw new RemoteError("step-regenerate/unavailable", "The tool calls preceding this input have not finished.", {});
        }
        const replay = host.sessions.prepare(`regen-preview-${randomUUID()}`, {
          seed: prefix,
          inheritedEventCount: before,
          meta: { isSeeded: true, cwd: observation.header.cwd },
        });
        const header = replay.requestHeader();
        if (!header?.config?.provider || !header.config.model) {
          throw new RemoteError("step-regenerate/unavailable", "This turn is missing the model configuration required to retry it.", {});
        }
        const request = {
          ...header.config,
          messages: replay.deriveMessages(),
          toolHistory: replay.toolHistory(),
          ...(header.tools === undefined ? {} : { tools: header.tools }),
          sessionId: sourceId,
          signal: requestSignal,
        };
        const agent = host.agents.get(sourceId) ??
          await host.sessionController.agents.resume(sourceId, observation);
        requestSignal.throwIfAborted();
        if (agent.status === "running") {
          throw new RemoteError("step-regenerate/agent-active", "The main agent is processing another turn. Wait for it to finish before retrying.", {});
        }
        const answer = await agent.runMaintenance(async (maintenanceSignal) => {
          requestSignal = AbortSignal.any([requestSignal, maintenanceSignal]);
          const model = agent.model.current();
          const { reasoningEffort: _oldEffort, ...base } = request;
          const rerun = model?.provider && model.model ? { ...base, ...model } : request;
          const { messages, ...response } = await host.agents.withInitiator(agent,
            () => generate(host, { ...rerun, signal: requestSignal }, agent, progress));
          requestSignal.throwIfAborted();
          const events = agent.session.snapshotEvents();
          const active = selectedVariant(events, anchorSeq);
          const previous = variantFor(events, anchorSeq, version);
          const variantSeq = placeVariant(agent.session, anchorSeq, { ...position, before }, version, messages, response);
          if (variantSeq !== undefined) {
            selectVersion(agent.session, anchorSeq, active, variantSeq);
            await host.sessions.flush(agent.session);
          } else if (!previous || previous.data.viewOnly) {
            session.appendPluginRecord(agent.session, variantType, {
              anchorSeq, version, original: [], slots: [], messages: [], response, viewOnly: true,
            });
            await host.sessions.flush(agent.session);
          }
          return { ...response, selected: variantSeq === undefined ? "original" : version, canContinue: variantSeq !== undefined,
            originalPreview: originalPreview(observation.events, anchorSeq) };
        });

        let saved = true;
        try {
          await mkdir(dirname(filename), { recursive: true });
          await writeFileAtomic(filename, JSON.stringify(answer), { mode: 0o600 });
        } catch (error) {
          host.logger.warn("Could not save the regenerated reply: %s", error);
          saved = false;
        }
        update(sourceId, job, { ...answer, running: false, phase: "complete", saved });
      } catch (error) {
        if (requestSignal.aborted) {
          update(sourceId, job, { running: false, phase: "cancelled" });
        } else {
          const message = error instanceof RemoteError ? error.message : "Retry failed. Try again.";
          if (!(error instanceof RemoteError)) host.logger.warn("Could not retry the turn: %s", error);
          update(sourceId, job, { running: false, phase: "error", message });
        }
      } finally {
        observation?.[Symbol.dispose]();
        job.expire = setTimeout(() => {
          if (jobs.get(sourceId) === job) {
            jobs.delete(sourceId);
            ++revision;
            for (const notify of followers.get(sourceId) ?? []) notify();
          }
        }, 5 * 60_000);
        job.expire.unref();
      }
    }
  }

  // Use Typert's native source-mode method registration for this installed plugin.
  for (const method of ["saved", "start", "startStep", "progress", "cancel", "choose"]) {
    Remote(StepRegenerator.prototype[method], {
      kind: "method", name: method, private: false, static: false,
      addInitializer(init) { initializers.push(init); },
    });
  }
  await ctx.plugin(StepRegenerator);
  ctx.logger.info("Enabled in-session retry with v4-compatible continuation records");
}
