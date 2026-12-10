window.__ModuleLoader__.load({
  id: "dsh-step-regenerate",
  factory(require) {
    const { createElement: h, useEffect, useMemo, useState, useSyncExternalStore } = require("react");
    const { Button, DisclosureRow, MarkdownText, TextShimmer } = require("@deepseek-ai/dsh-client-ui-primitives");
    const markdownLabels = {
      code: {
        copyLabel: "Copy",
        copiedLabel: "Copied",
        toolbarLabels: { codeLabel: "Code", wrapLabel: "Wrap lines", unwrapLabel: "Unwrap lines" },
      },
      footnotes: "Footnotes",
    };
    const versionLabels = { original: "original reply", retry: "turn retry reply", step: "step retry reply" };
    const slotSource = "dsh-step-regenerate-slot";

    function hideContextSlots(ctx) {
      if (typeof document === "undefined") return;
      ctx.effect(() => {
        const selector = "[data-context-source]";
        function hideLabel(label) {
          if (label.textContent !== slotSource) return;
          const row = label.closest('[data-chat-flow-kind="context"]');
          if (row) row.hidden = true;
        }
        function hideSlots(root) {
          if (root.matches?.(selector)) hideLabel(root);
          root.querySelectorAll?.(selector).forEach(hideLabel);
        }
        hideSlots(document);
        const observer = new MutationObserver((changes) => {
          for (const change of changes) {
            const label = (change.target.parentElement ?? change.target).closest?.(selector);
            if (label) hideLabel(label);
            change.addedNodes.forEach(hideSlots);
          }
        });
        observer.observe(document.body, { childList: true, subtree: true });
        return () => observer.disconnect();
      });
    }

    function replyPreview(text) {
      const line = text.trim().replace(/\s+/gu, " ");
      const excerpt = line.match(/^.{0,96}/u)[0];
      return excerpt.length < line.length ? `${excerpt}…` : excerpt;
    }

    function call(ctx, method, args, signal) {
      return ctx.connection.rpc.call("/api", `stepRegenerator/${method}`, { args }, signal);
    }

    const emptyMonitor = { subscribe: () => () => {}, getSnapshot: () => null };
    const statusTimeoutMs = 15_000;

    function monitorSession(ctx, sourceId, release) {
      const listeners = new Set();
      let controller;
      let unsubscribeGeneration;
      let snapshot = null;

      function publish(job) {
        snapshot = job;
        for (const listener of listeners) listener();
      }

      function checkAgain() {
        if (snapshot?.running) publish({ ...snapshot, running: false, phase: "checking" });
      }

      async function follow(signal) {
        let cursor = null;
        while (!signal.aborted) {
          try {
            const request = AbortSignal.any([signal, AbortSignal.timeout(statusTimeoutMs)]);
            const result = await call(ctx, "progress", { sourceId, after: cursor }, request);
            if (signal.aborted) return;
            request.throwIfAborted();
            if (!result.ok) {
              if (result.error?.code === "remote-access/denied") {
                publish(null);
                return;
              }
              throw new Error("Could not read retry progress.");
            }
            const { cursor: next, job } = result.value;
            if (cursor === next) continue;
            cursor = next;
            publish(job);
          } catch {
            if (signal.aborted) return;
            checkAgain();
            cursor = null;
            await new Promise((resolve) => setTimeout(resolve, 700));
          }
        }
      }

      function refresh() {
        if (!listeners.size) return;
        controller?.abort();
        controller = new AbortController();
        void follow(controller.signal);
      }

      return {
        getSnapshot: () => snapshot,
        refresh,
        subscribe(listener) {
          listeners.add(listener);
          if (!controller) {
            unsubscribeGeneration = ctx.connection.generation.subscribe(() => {
              checkAgain();
              refresh();
            });
            refresh();
          }
          return () => {
            listeners.delete(listener);
            queueMicrotask(() => {
              if (listeners.size || !controller) return;
              controller.abort();
              controller = undefined;
              unsubscribeGeneration();
              release();
            });
          };
        },
      };
    }

    function retryStatus(job, starting) {
      if (starting) return "Submitting retry request…";
      switch (job?.phase) {
        case "checking": return "Checking retry status…";
        case "preparing": return "Preparing retry…";
        case "reasoning": return "Model is reasoning…";
        case "tools": return job.toolNames.length ? `Running tools: ${job.toolNames.join(", ")}` : "Running tools…";
        case "generating": return job.text ? "Generating reply…" : "Waiting for the model…";
        case "cancelling": return "Cancelling retry…";
        case "cancelled": return "Retry cancelled.";
        case "error": return job.message;
        case "complete": return job.saved ? "" : "The reply was generated but could not be saved.";
        default: return "";
      }
    }

    const secondaryText = "var(--dsw-alias-label-secondary)";
    const detailStyle = { color: secondaryText, overflowWrap: "anywhere" };
    const toolLabels = { complete: "Complete", error: "Failed" };

    function ProcessDisclosure({ title, children, active, expanded }) {
      const [choice, setChoice] = useState(null);
      const open = choice ?? expanded ?? false;
      return h(DisclosureRow, {
        title: active ? h(TextShimmer, null, title) : title,
        open, expandable: true, expandOnRowClick: true, onToggle: () => setChoice(!open),
      }, h("div", { style: { ...detailStyle, padding: "4px 0 8px 20px" } }, children));
    }

    function RetryTrace({ reply, running, checking = false, renderFactorySlot }) {
      if (!reply?.trace?.length) {
        return reply?.text ? h(MarkdownText, { text: reply.text, streaming: running, labels: markdownLabels }) : null;
      }
      const last = reply.trace.at(-1);
      const process = [];
      for (const [step, { blocks, tools }] of reply.trace.entries()) {
        const isTail = step === reply.trace.length - 1;
        for (const [index, { type, text }] of blocks.entries()) {
          if (isTail && type === "text" && !tools.length) continue;
          const active = running && isTail && !tools.length && index === blocks.length - 1;
          const body = type === "reasoning" && renderFactorySlot ?
            renderFactorySlot("conversation.chat.reasoning.content", { text, running: active, labels: markdownLabels }) :
            h(MarkdownText, { text, streaming: active, labels: markdownLabels, variant: "compact" });
          process.push(h("div", { key: `block:${step}:${index}` }, body));
        }
        for (const { id, name, result, status } of tools) {
          const label = `${name} · ${toolLabels[status] ?? (running ? "Waiting for result" : checking ? "Checking status" : "Incomplete")}`;
          process.push(result ? h(ProcessDisclosure, { key: id, title: label },
            h("pre", { style: { whiteSpace: "pre-wrap", maxHeight: 280, overflow: "auto", margin: 0 } }, result)) :
            h("div", { key: id, style: detailStyle }, label));
        }
      }
      const waitingTool = last.tools.find(({ status }) => status === "pending");
      const activity = waitingTool ? `Calling ${waitingTool.name}` :
        last.blocks.at(-1)?.type === "reasoning" ? "Model reasoning" : "Execution details";
      const finalText = last.tools.length ? (!running ? reply.text : "") :
        last.blocks.filter(({ type }) => type === "text").map(({ text }) => text).join("\n\n");
      return h("div", { style: { display: "grid", gap: 8 } },
        process.length > 0 && h(ProcessDisclosure, { title: running ? activity : "Execution details", active: running, expanded: running }, ...process),
        finalText && h(MarkdownText, { text: finalText, streaming: running && !last.tools.length, labels: markdownLabels }),
        reply.truncated && h("small", { style: detailStyle }, "Reply was truncated"));
    }

    function RegenerateAction({ ctx, getMonitor, sessionId, seq, turn, useAccess, renderFactorySlot }) {
      const visible = useAccess("session/prompt") && Boolean(sessionId) &&
        Number.isSafeInteger(seq) && Boolean(turn?.steps?.length);
      const monitor = useMemo(() => visible ? getMonitor(sessionId) : emptyMonitor, [getMonitor, sessionId, visible]);
      const activeJob = useSyncExternalStore(monitor.subscribe, monitor.getSnapshot);
      const job = activeJob?.anchorSeq === seq || (activeJob?.turn !== undefined && activeJob.turn === turn?.turn) ? activeJob : null;
      const [starting, setStarting] = useState(false);
      const [error, setError] = useState("");
      const [answer, setAnswer] = useState(null);
      const [choice, setChoice] = useState(null);
      const [switching, setSwitching] = useState(false);
      const pending = job?.running === true;
      const checking = job?.phase === "checking";
      const controlsBusy = Boolean(starting || activeJob?.running || activeJob?.phase === "checking");
      const jobId = job?.id;

      useEffect(() => {
        if (!visible) return;
        const read = new AbortController();
        call(ctx, "saved", { sourceId: sessionId, anchorSeq: seq }, read.signal).then((result) => {
          if (result.ok && result.value && !read.signal.aborted) {
            setAnswer((previous) => {
              if (!previous) return result.value;
              // A retry that finished while disconnected can expire before the next poll.
              if (!monitor.getSnapshot()) return { ...previous, ...result.value,
                variants: { ...previous.variants, ...result.value.variants } };
              return { ...result.value, ...previous, variants: { ...result.value.variants, ...previous.variants } };
            });
          }
        }).catch(() => {});
        return () => read.abort();
      }, [ctx, sessionId, seq, visible, monitor, jobId]);
      useEffect(() => {
        if (job?.phase === "complete") {
          setAnswer((previous) => ({ ...previous, selected: job.selected, originalPreview: job.originalPreview,
            variants: { ...previous?.variants, [job.version ?? "retry"]: job } }));
        }
      }, [job]);
      useEffect(() => {
        setChoice(null);
        if (jobId) setError("");
      }, [jobId]);
      if (!visible) return null;

      async function regenerate(version) {
        if (controlsBusy) return;
        setStarting(true);
        setError("");
        const signal = AbortSignal.timeout(statusTimeoutMs);
        try {
          const result = await call(ctx, version === "step" ? "startStep" : "start", { sourceId: sessionId, anchorSeq: seq }, signal);
          signal.throwIfAborted();
          if (!result.ok) throw new Error(result.error?.message ?? "Could not start the retry.");
        } catch (cause) {
          setError(signal.aborted ? "Timed out submitting the retry." : cause instanceof Error ? cause.message : "Could not start the retry.");
        } finally {
          monitor.refresh();
          setStarting(false);
        }
      }

      async function cancel() {
        setError("");
        try {
          const result = await call(ctx, "cancel", { sourceId: sessionId, jobId: job.id });
          if (!result.ok) throw new Error(result.error?.message ?? "Could not cancel the retry.");
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "Could not cancel the retry.");
        }
      }

      const completedJob = job?.phase === "complete" ? job : null;
      const variants = { ...answer?.variants,
        ...(completedJob ? { [completedJob.version ?? "retry"]: completedJob } : {}) };
      const hasVariants = Boolean(variants.retry || variants.step);
      const selected = choice ?? (completedJob?.canContinue === false ? completedJob.version : completedJob?.selected ?? answer?.selected ?? "original");
      const showingRetry = Boolean(variants[selected]);
      const runningVersion = pending ? job.version ?? "retry" : null;
      const displayedVersion = runningVersion ?? (checking ? job.version ?? "retry" : showingRetry ? selected : null);
      const turnNumber = Number.isSafeInteger(turn.turn) ? turn.turn : undefined;
      const hideOriginal = displayedVersion !== null && turnNumber !== undefined;
      const canUseOriginal = Object.values(variants).some((variant) => variant.canContinue);
      const canContinue = (version) => version === "original" ? canUseOriginal : variants[version]?.canContinue;
      async function choose(selectedVersion) {
        if (selectedVersion === selected || switching) return;
        if (!canContinue(selectedVersion)) {
          setChoice(selectedVersion);
          return;
        }
        setSwitching(true);
        setError("");
        try {
          const result = await call(ctx, "choose", { sourceId: sessionId, anchorSeq: seq, selected: selectedVersion });
          if (!result.ok) throw new Error(result.error?.message ?? "Could not switch reply versions.");
          setChoice(result.value.selected);
          setAnswer((previous) => previous && { ...previous, selected: result.value.selected });
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "Could not switch reply versions.");
        } finally {
          setSwitching(false);
        }
      }

      const preview = pending || checking ? job : null;
      const reply = preview ?? (!pending && showingRetry ? variants[selected] : null);
      const status = error || retryStatus(job, starting);
      const interrupted = (job?.phase === "error" || job?.phase === "cancelled") &&
        job.trace?.some(({ blocks, tools }) => blocks.length || tools.length);
      return h("div", {
        "aria-busy": pending,
        "data-dsh-retry-selected-turn": hideOriginal ? turnNumber : undefined,
      },
      reply && h("div", { style: { marginBottom: 8, minWidth: 0 } },
        h(RetryTrace, { key: reply.id, reply, running: pending, checking, renderFactorySlot })),
      interrupted && h("details", { style: detailStyle },
        h("summary", null, "Retry execution details"),
        h(RetryTrace, { reply: job, running: false, renderFactorySlot })),
      h("div", { style: { display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 } },
        h(Button, {
          variant: "outline", size: "small", disabled: controlsBusy || answer?.canRetryTurn === false,
          onClick: () => regenerate("retry"),
          title: answer?.canRetryTurn === false ? "No input is available to retry" : answer?.receipt ?
            "Regenerate from the subagent notification that triggered this turn" : "Regenerate from the user input for this turn. The model may call tools again.",
        }, runningVersion === "retry" ? "Retrying this turn…" : "Retry this turn"),
        (answer?.canRetryStep || runningVersion === "step" || job?.version === "step" && checking) && h(Button, {
          variant: "outline", size: "small", disabled: controlsBusy, onClick: () => regenerate("step"),
          title: "Resume from the failed or interrupted model request with completed steps retained",
        }, runningVersion === "step" ? "Retrying this step…" : "Retry this step"),
        job?.running && h(Button, {
          variant: "outline", size: "small", disabled: job.phase === "cancelling", onClick: cancel,
        }, "Cancel"),
        status && h("span", { role: "status" }, status)),
      hasVariants && !pending && !checking && h("div", {
        role: "group", "aria-label": "Reply versions",
        style: { display: "grid", gap: 8, marginTop: 10 },
      }, h("strong", { "aria-live": "polite" }, `Showing: ${versionLabels[selected]}`),
      h("div", {
        style: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 8 },
      }, ...Object.entries(versionLabels).filter(([version]) => version === "original" || variants[version]).map(([version, label]) => {
        const excerpt = version === "original" ? (answer?.originalPreview ?? completedJob?.originalPreview) : replyPreview(variants[version].text);
        return h("div", {
          key: version,
          style: { minWidth: 0, padding: "8px 10px", border: "1px solid var(--dsw-alias-border-l2)",
            borderRadius: "var(--dsw-radius-sm, 6px)" },
        }, h(Button, {
          variant: selected === version ? "primary" : "outline", size: "small",
          "aria-pressed": selected === version, disabled: switching || controlsBusy,
          onClick: () => choose(version),
        }, canContinue(version) ? `Continue with ${label}` : `View ${label}`),
        h("p", { style: { margin: "6px 0 0", color: "var(--dsw-alias-label-secondary)", overflowWrap: "anywhere" } },
          excerpt || "This version has no reply text."));
      }))),
      hideOriginal && h("style", null, `
        :is([data-conversation-scroll], [data-slot="conversation.chat.flow"]):has([data-dsh-retry-selected-turn="${turnNumber}"])
        [data-chat-turn="${turnNumber}"]:is([data-chat-flow-kind="turn-error"], [data-chat-flow-kind="turn-max-tokens"]${displayedVersion === "retry" ? ', [data-chat-flow-kind="assistant-step"], [data-chat-flow-kind="turn-process"], [data-chat-flow-kind="tool-call"], [data-chat-flow-kind="tool-result"]' : ""}) { display: none; }
        [data-turn-tail="${turnNumber}"]:has([data-dsh-retry-selected-turn="${turnNumber}"]) > [data-clock="end"] { display: none; }
      `));
    }

    return {
      name: "dsh-step-regenerate",
      inject: ["slots", "connection"],
      apply(ctx) {
        hideContextSlots(ctx);
        const monitors = new Map();
        function getMonitor(sessionId) {
          if (!monitors.has(sessionId)) {
            monitors.set(sessionId, monitorSession(ctx, sessionId, () => monitors.delete(sessionId)));
          }
          return monitors.get(sessionId);
        }
        ctx.slots.inject("conversation.chat.turnTail", () => ctx.slots.register({
          name: "conversation.chat.turnTail", id: "dsh-step-regenerate", order: 10,
        }, (props) => h(RegenerateAction, { ...props, ctx, getMonitor, key: `${props.sessionId}:${props.seq}` })));
      },
    };
  },
});
