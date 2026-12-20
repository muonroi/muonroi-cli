/**
 * One headless run of a prompt (`-p` / `--verify`): construct the agent, stream its turn to stdout /
 * stderr through the text or JSONL emitter (EPIPE ends quietly), auto-answer council askcards that
 * have no TUI to render in, then clean the agent up.
 */
import { type CouncilAutoAnswerer, handleCouncilChunk } from "../../headless/council-answers";
import {
  createHeadlessJsonlEmitter,
  createHeadlessTextEmitter,
  type HeadlessOutputFormat,
  renderHeadlessPrelude,
} from "../../headless/output";
import { Agent } from "../../orchestrator/orchestrator";
import { processAtMentions } from "../../utils/at-mentions.js";
import type { PermissionMode } from "../../utils/permission-mode.js";
import { formatSkippedModelPinNotice, takeSkippedModelPin } from "../../utils/settings";
import { exitBootError } from "./boot-exit.js";

export async function runHeadless(
  prompt: string,
  apiKey: string,
  baseURL: string,
  model: string | undefined,
  maxToolRounds: number,
  batchApi: boolean,
  format: HeadlessOutputFormat,
  session?: string,
  permissionMode: PermissionMode = "safe",
  councilAutoAnswer?: CouncilAutoAnswerer | null,
  explicitStepLimit?: number,
) {
  let agent: Agent;
  try {
    agent = new Agent(apiKey, baseURL, model, maxToolRounds, {
      session,
      batchApi,
      permissionMode,
      explicitStepLimit,
      ownsSessionCost: true,
    });
  } catch (err) {
    exitBootError(err);
  }
  // A disabled ambient pin (MUONROI_MODEL / project / mode / defaultModel) was skipped: say so once.
  const skippedPin = takeSkippedModelPin();
  if (skippedPin) process.stderr.write(`[muonroi-cli] ${formatSkippedModelPinNotice(skippedPin, agent.getModel())}\n`);
  const prelude = renderHeadlessPrelude(format, agent.getSessionId() || undefined);
  if (prelude.stdout) process.stdout.write(prelude.stdout);
  if (prelude.stderr) process.stderr.write(prelude.stderr);

  function writeSafe(stream: NodeJS.WriteStream, data: string): void {
    try {
      stream.write(data);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException).code === "EPIPE") process.exit(0);
      throw e;
    }
  }

  // Council askcards have no TUI to render them in headless mode. When
  // auto-answer is enabled, resolve the responder promises with either the
  // scripted answer or `defaultIndex` — otherwise the process hangs forever.
  const councilSink = {
    respondToQuestion: (id: string, a: string) => agent.respondToCouncilQuestion(id, a),
    respondToPreflight: (id: string, ok: boolean) => agent.respondToCouncilPreflight(id, ok),
  };
  function maybeAutoAnswer(chunk: {
    type: string;
    councilQuestion?: import("../../types/index.js").CouncilQuestionData;
    councilPreflight?: { preflightId: string };
  }): void {
    const auditLine = handleCouncilChunk(chunk, councilAutoAnswer ?? null, councilSink);
    if (auditLine) writeSafe(process.stderr, `${auditLine}\n`);
  }

  try {
    const { enhancedMessage } = processAtMentions(prompt, process.cwd());

    if (format === "json") {
      const { observer, consumeChunk, flush } = createHeadlessJsonlEmitter(agent.getSessionId() || undefined);
      for await (const chunk of agent.processMessage(enhancedMessage, observer)) {
        maybeAutoAnswer(chunk);
        const writes = consumeChunk(chunk);
        if (writes.stdout) writeSafe(process.stdout, writes.stdout);
        if (writes.stderr) writeSafe(process.stderr, writes.stderr ?? "");
      }
      const tail = flush();
      if (tail.stdout) writeSafe(process.stdout, tail.stdout);
      if (tail.stderr) writeSafe(process.stderr, tail.stderr ?? "");
      return;
    }

    const textEmitter = createHeadlessTextEmitter();
    for await (const chunk of agent.processMessage(enhancedMessage)) {
      maybeAutoAnswer(chunk);
      const writes = textEmitter.consumeChunk(chunk);
      if (writes.stdout) writeSafe(process.stdout, writes.stdout);
      if (writes.stderr) writeSafe(process.stderr, writes.stderr);
    }
    const textTail = textEmitter.flush();
    if (textTail.stdout) writeSafe(process.stdout, textTail.stdout);
    if (textTail.stderr) writeSafe(process.stderr, textTail.stderr ?? "");
  } finally {
    await agent.cleanup();
  }
}
