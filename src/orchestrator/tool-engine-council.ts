import type { ModelMessage } from "ai";
import { appendCouncilCostLine, formatCouncilCostLine } from "../council/cost.js";
import { formatDegradedLine } from "../council/degraded.js";
import type { StreamChunk } from "../types/index";
import type { ProcessMessageObserver } from "./agent-options";
import type { MessageProcessorDeps } from "./tool-engine-deps.js";

/**
 * Run a workflow review council (plan review / verify review) inline and hand back what the
 * host needs to judge it: the synthesis, the leader fallbacks it recorded (F3: degraded),
 * and what it spent plus the optional work its budget skipped (FC3: NOT degraded).
 * A plain string means "no record to report". Exported for testing.
 */
export async function runWorkflowReviewCouncil(
  deps: Pick<MessageProcessorDeps, "runCouncilV2" | "councilManager">,
  topic: string,
  councilSignal: AbortSignal | undefined,
  callSignal: AbortSignal | undefined,
  synthesisOutputContract?: string,
): Promise<
  | string
  | {
      synthesis: string;
      degraded?: import("../council/types.js").CouncilDegradedStep[];
      cost?: import("../council/types.js").CouncilCost;
      budgetStop?: import("../council/types.js").CouncilBudgetStop;
    }
> {
  callSignal?.throwIfAborted();
  // Reset before draining so a generator that throws BEFORE setting synthesis
  // (orchestrator.setLastSynthesis) cannot return a STALE synthesis from a prior council run.
  deps.councilManager.setLastSynthesis(null);
  // F3 — the plan review must know when the council's leader steps fell back; the synthesis
  // text alone cannot say so.
  let councilDegraded: import("../council/types.js").CouncilDegradedStep[] = [];
  // FC3 — what the review spent and the optional work its budget skipped (NOT degraded).
  let councilCost: import("../council/types.js").CouncilCost | undefined;
  let councilBudgetStop: import("../council/types.js").CouncilBudgetStop | undefined;
  const gen = deps.runCouncilV2(topic, {
    infrastructure: true,
    abortSignal: councilSignal,
    skipClarification: true,
    skipPil: true,
    synthesisOutputContract,
    // R35 — workflow council (plan / verify review): fixed output language.
    languagePolicy: "fixed",
    userModelMessage: { role: "user", content: `/council ${topic}` },
    // Model-callable debate: no human is at the composer mid-tool-call (suppressPreDebateCards)
    // and the synthesis is returned to the model as the tool result so the model decides the
    // follow-up (suppressPostDebate) — same as convene_council.
    suppressPreDebateCards: true,
    suppressPostDebate: true,
    onCouncilRecord: (record: import("../council/types.js").CouncilMemoryRecord) => {
      councilDegraded = record.degraded ?? [];
      councilCost = record.cost;
      councilBudgetStop = record.budgetStop;
    },
  });
  // Capture a tail of content chunks so an empty-synthesis failure (provider unreachable /
  // sub-phase fail-open / abort — all of which yield a content hint then `return null`)
  // surfaces a real reason in the log instead of a silent "".
  let lastContentHint = "";
  for await (const chunk of gen) {
    callSignal?.throwIfAborted();
    const text = (chunk as { type?: string; content?: string })?.content;
    if ((chunk as { type?: string })?.type === "content" && typeof text === "string" && text.trim()) {
      lastContentHint = text.trim().slice(-200);
    }
  }
  callSignal?.throwIfAborted();
  const synthesis = deps.councilManager.lastSynthesis ?? "";
  if (!synthesis.trim()) {
    // No-Silent-Catch: the debate produced no synthesis. plan-council will retry then fall back
    // to the perspective path — log why here so the failure is diagnosable remotely.
    console.error(
      `[tool-engine] plan-review runDebate returned empty synthesis` +
        `${lastContentHint ? ` (last council chunk: ${lastContentHint})` : ""}`,
    );
  }
  return councilDegraded.length > 0 || councilCost || councilBudgetStop
    ? {
        synthesis,
        ...(councilDegraded.length > 0 ? { degraded: councilDegraded } : {}),
        ...(councilCost ? { cost: councilCost } : {}),
        ...(councilBudgetStop ? { budgetStop: councilBudgetStop } : {}),
      }
    : synthesis;
}

/**
 * Run the agent-convened council (convene_council) and return the text spliced back as the
 * tool result: the synthesis plus the one-line council cost (FC3), or the "could not
 * produce a conclusion" fallback. Exported so the splice value is testable without
 * driving the whole turn loop.
 *
 * The terminal `done` runCouncilV2 emits is filtered: letting it through would finalize the
 * UI turn BEFORE the caller restarts streamText, so the model's post-council continuation
 * would be orphaned/invisible (live-caught: council ran, synthesis produced, no final
 * answer rendered). The caller continues the SAME turn itself.
 */
export async function* runConveneCouncil(
  deps: Pick<MessageProcessorDeps, "runCouncilV2" | "councilManager">,
  userMessage: string,
  args: {
    observer?: ProcessMessageObserver;
    userModelMessage: ModelMessage;
    externalTopic: boolean;
    reason?: string;
  },
): AsyncGenerator<StreamChunk, { synthesis: string | null; spliceValue: string }, unknown> {
  let costLine = "";
  // F3c — the model reads this result as the council's verdict; a degraded run must say so.
  let degradedLine = "";
  for await (const chunk of deps.runCouncilV2(userMessage, {
    // convene_council: the model called this mid-turn with no human waiting at the composer,
    // and the synthesis is spliced back as the tool result for the model to reason about.
    // Both suppressions stay on — behaviour unchanged by the C2 split.
    suppressPreDebateCards: true,
    suppressPostDebate: true,
    skipClarification: true,
    skipPil: true,
    observer: args.observer,
    userModelMessage: args.userModelMessage,
    externalTopic: args.externalTopic,
    onCouncilRecord: (record: import("../council/types.js").CouncilMemoryRecord) => {
      costLine = formatCouncilCostLine(record.cost, record.budgetStop);
      degradedLine = formatDegradedLine(record.degraded);
    },
  })) {
    if ((chunk as { type?: string }).type === "done") continue;
    yield chunk;
  }
  const synthesis = deps.councilManager.lastSynthesis;
  const spliceValue =
    synthesis && synthesis.trim().length > 0
      ? appendCouncilCostLine(degradedLine ? `${degradedLine}\n\n${synthesis}` : synthesis, costLine)
      : `[Council could not produce a conclusion${args.reason ? ` for: ${args.reason}` : ""}. Proceed using your own judgment.]`;
  return { synthesis, spliceValue };
}

/**
 * Replace the `result` value of a single tool-result part (matched by
 * toolCallId) in an AI-SDK message history, in place, preserving the
 * tool-call/tool-result pairing. Used by the convene_council path to splice the
 * council synthesis into the placeholder tool_result the model saw, so on the
 * restarted step the model reads the conclusion as that tool's result. Pure +
 * exported for unit testing. Returns the same array reference untouched when the
 * toolCallId is absent (with a caller-visible `replaced` flag).
 */
export function spliceConveneToolResult<T extends { role: string; content?: any }>(
  messages: T[],
  toolCallId: string | null,
  value: string,
): { messages: T[]; replaced: boolean } {
  if (!toolCallId) return { messages, replaced: false };
  let replaced = false;
  const out = messages.map((m) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    let changed = false;
    const newContent = m.content.map((part: any) => {
      if (part?.type === "tool-result" && part?.toolCallId === toolCallId) {
        changed = true;
        replaced = true;
        // SDK v6 validates output as a typed value before the next model call.
        // Keep the legacy result field for older consumers and preserve pairing.
        return { ...part, isError: false, output: { type: "text", value }, result: value };
      }
      return part;
    });
    return changed ? ({ ...m, content: newContent } as T) : m;
  });
  return { messages: replaced ? out : messages, replaced };
}
