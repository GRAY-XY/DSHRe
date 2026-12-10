window.__ModuleLoader__.load({
  id: "dsh-upstream-step-retry",
  factory(require) {
    const { createElement: h, useState, useSyncExternalStore } = require("react");
    const { Button } = require("@deepseek-ai/dsh-client-ui-primitives");
    const questionId = "dsh-upstream-step-retry/manual";

    function RetryCard({ pending }) {
      const [question] = pending.questions;
      const [retry, stop] = question.options;
      const snapshot = useSyncExternalStore(pending.subscribe, pending.getSnapshot);
      const [busy, setBusy] = useState(false);
      const [feedback, setFeedback] = useState("");
      const disabled = busy || snapshot.closed || snapshot.channel !== "waterfall";

      async function answer(label) {
        setBusy(true);
        setFeedback("");
        try {
          await pending.answer({ answers: [{ id: questionId, selected: [label] }] });
        } catch {
          setFeedback("Could not submit your choice. Try again.");
          setBusy(false);
        }
      }

      return h("section", {
        "aria-label": question.header,
        "aria-busy": busy,
        style: {
          width: "min(calc(100% - 32px), var(--dsh-chat-content-width, 760px))",
          margin: "0 auto 12px", padding: "12px 16px", boxSizing: "border-box",
          border: "1px solid var(--dsw-alias-border-l2)",
          borderRadius: "var(--dsw-radius-xl, 12px)",
          background: "var(--dsw-specific-input-major)",
        },
      },
      h("strong", null, question.question),
      h("p", { style: { margin: "4px 0 10px" } }, question.detail),
      h("div", { style: { display: "flex", gap: 8, justifyContent: "flex-end" } },
        h(Button, { variant: "outline", disabled, onClick: () => answer(stop.label) }, stop.label),
        h(Button, { variant: "primary", disabled, onClick: () => answer(retry.label) }, retry.label)),
      feedback && h("div", { role: "status" }, feedback));
    }

    return {
      name: "dsh-upstream-step-retry",
      inject: ["slots"],
      apply(ctx) {
        ctx.slots.inject("conversation.composer", () => ctx.slots.register({
          name: "conversation.composer",
          order: -100,
          select: ({ pendingInteraction }) =>
            pendingInteraction?.kind === "question" &&
            pendingInteraction.questions?.length === 1 &&
            pendingInteraction.questions[0].id === questionId
              ? pendingInteraction
              : null,
        }, ({ matched }) => h(RetryCard, { key: matched.key, pending: matched })));
      },
    };
  },
});
