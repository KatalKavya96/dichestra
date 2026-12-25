import type { ThreadEvent } from "../model.js";

/** One thread event in words. `label` says what kind of line it is. */
export function describe(event: ThreadEvent): { label: string; text: string; tone?: string } {
  switch (event.type) {
    case "message":
      return { label: "", text: event.text };
    case "tool":
      return { label: event.name, text: event.detail, tone: "tool" };
    case "warning":
      return { label: "Warning", text: event.message, tone: "caution" };
    case "switched":
      return { label: `${event.to} takes over`, text: event.reason, tone: "caution" };
    case "task_updated":
      return {
        label: "Task board",
        text: `${event.task.status.replace("_", " ")}${event.task.note ? `: ${event.task.note}` : ""}`,
        tone: "shared",
      };
    case "fact_added":
      return { label: "Shared a fact", text: event.fact.content, tone: "shared" };
    case "message_sent":
      return { label: `To ${event.to}`, text: event.message.summary, tone: "shared" };
    case "check":
      return {
        label: event.ok ? "Check passed" : "Check failed",
        text: event.ok ? event.command : `$ ${event.command}\n${event.output}`,
        tone: event.ok ? "good" : "bad",
      };
    case "proof":
      return {
        label: event.ok ? "Proven" : "Not proven",
        text: event.text,
        tone: event.ok ? "good" : "bad",
      };
    case "review": {
      const lines = event.findings.map(
        ({ severity, location, problem }) => `${severity}: ${location}\n${problem}`,
      );
      return {
        label: `Reviewed by ${event.reviewer}`,
        text: lines.length > 0 ? lines.join("\n\n") : "No problems found",
        tone: event.findings.some(({ severity }) => severity === "blocking") ? "bad" : "good",
      };
    }
    case "conflict":
      return { label: "Conflicts with merged work", text: event.files.join(", "), tone: "caution" };
    case "verdict":
      return {
        label: { merged: "Ready", rejected: "Left out", unchanged: "No changes" }[event.status],
        text: event.reason,
        tone: event.status === "rejected" ? "bad" : "good",
      };
    default:
      return { label: event.type, text: "" };
  }
}
