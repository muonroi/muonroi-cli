/**
 * The `gather` stage of runLoopDriver: write the resume digest, run the
 * interview while draining the askcards it emits, show what was captured, and
 * either persist the answers (gray-areas.md) or halt on insufficient resolution.
 */
import { phaseStart } from "../council/phase-events.js";
import { readArtifact, writeArtifact } from "../flow/artifact-io.js";
import { renderResumeDigest } from "../flow/run-artifacts.js";
import type { StreamChunk } from "../types/index.js";
import { clarifiedSpecFromContext, runGatherPhase } from "./gather.js";
import { buildGatherCompleteCard } from "./loop-driver-cards.js";
import type { LoopDriverEnv, LoopDriverState, StepOutcome } from "./loop-driver-env.js";
import { recordPhaseEnd, recordPhaseStart } from "./phase-budget.js";
import { SEED_DIMENSIONS } from "./seed-questions.js";

export async function* runGatherStep(
  env: LoopDriverEnv,
  st: LoopDriverState,
): AsyncGenerator<StreamChunk, StepOutcome, unknown> {
  const { ctx, runDir } = env;
  yield phaseStart({
    phaseId: "loop:gather",
    kind: "clarification",
    label: "Gathering Product Context",
  });
  const phaseMarker_gather = await recordPhaseStart({
    flowDir: ctx.flowDir,
    runId: ctx.runId,
    phase: "gather",
    sessionId: ctx.sessionId,
  });

  // Write Resume Digest to state.md
  const stateMap = (await readArtifact(runDir, "state.md")) ?? { preamble: "", sections: new Map() };
  stateMap.sections.set(
    "Resume Digest",
    renderResumeDigest({
      stage: "gather",
      lastCompleted: "discover",
      nextAction: "Answer clarification questions to define product dimensions",
      updatedAt: new Date().toISOString(),
    }),
  );
  await writeArtifact(runDir, "state.md", stateMap);

  // runGatherPhase is async (not a generator), but the discovery
  // interview emits askcard chunks via the io.emit callback. We collect
  // them into a queue and drain after each yield so the UI sees each
  // question and the user (or harness) can answer via
  // respondToCouncilQuestion → ctx.respondToQuestion.
  const gatherEmitted: StreamChunk[] = [];
  const gatherDone = { value: false };
  let gatherError: unknown;
  let gatherResult: Awaited<ReturnType<typeof runGatherPhase>> | undefined;
  const gatherTask = (async () => {
    try {
      gatherResult = await runGatherPhase(ctx.flowDir, ctx.runId, ctx.idea, ctx.llm, ctx.sessionModelId, {
        emit: (chunk) => gatherEmitted.push(chunk),
        respondToQuestion: ctx.respondToQuestion,
      });
    } catch (err) {
      gatherError = err;
    } finally {
      gatherDone.value = true;
    }
  })();

  // Drain emitted chunks while waiting for gatherTask to finish.
  const _drainDbg = process.env.MUONROI_DEBUG_LEADER === "1";
  let _drainTick = 0;
  let _emptyTicks = 0;
  while (!gatherDone.value) {
    while (gatherEmitted.length > 0) {
      const c = gatherEmitted.shift() as StreamChunk;
      if (_drainDbg) {
        const cq = (c as { councilQuestion?: { questionId?: string } }).councilQuestion;
        process.stderr.write(`[drain] yield-chunk: type=${c.type}, questionId=${cq?.questionId ?? "n/a"}\n`);
      }
      yield c;
      if (_drainDbg) {
        process.stderr.write(`[drain] post-yield, queue=${gatherEmitted.length}\n`);
      }
      _emptyTicks = 0;
    }
    // Queue empty — wait for gatherTask to push the next chunk or to
    // complete. setImmediate runs in the check phase of Node's event
    // loop, between poll phases where HTTP responses are handled, and
    // does NOT compete with OpenTUI's setInterval(16ms) macrotask queue
    // (which is what starved the original setTimeout(50) poll).
    // Adaptive backoff: hot setImmediate spinning at 30k ticks/sec was
    // starving CPU from network I/O on the leader fetch, blocking the
    // response for hundreds of seconds. After 100 empty ticks, escalate
    // to setTimeout(1) to give the OS scheduler and I/O subsystems room
    // to make progress. Resets to setImmediate the moment a chunk arrives.
    _drainTick++;
    _emptyTicks++;
    if (_emptyTicks > 100) {
      await new Promise<void>((r) => setTimeout(r, 1));
    } else {
      await new Promise<void>((r) => setImmediate(r));
    }
    if (_drainDbg && _drainTick % 200 === 0) {
      process.stderr.write(
        `[drain] tick=${_drainTick}, empty=${_emptyTicks}, queue=${gatherEmitted.length}, done=${gatherDone.value}\n`,
      );
    }
  }
  if (_drainDbg) {
    process.stderr.write(`[drain] gather-done, flushing ${gatherEmitted.length} chunks\n`);
  }
  while (gatherEmitted.length > 0) {
    const c = gatherEmitted.shift() as StreamChunk;
    if (_drainDbg) {
      const cq = (c as { councilQuestion?: { questionId?: string } }).councilQuestion;
      process.stderr.write(`[drain] final-flush: type=${c.type}, questionId=${cq?.questionId ?? "n/a"}\n`);
    }
    yield c;
  }
  await gatherTask;
  if (gatherError) throw gatherError;
  const projectContext = gatherResult as Awaited<ReturnType<typeof runGatherPhase>>;
  st.clarifiedSpec = clarifiedSpecFromContext(projectContext);

  // Confidence metric: unresolvedDimensions.length
  const unresolvedDimensionsCount = SEED_DIMENSIONS.filter(
    (d) => st.clarifiedSpec?.resolved?.[d.id] !== "answered",
  ).length;

  yield {
    type: "council_info_card",
    councilInfoCard: buildGatherCompleteCard(
      Object.keys(projectContext.context ?? {}).length,
      unresolvedDimensionsCount,
    ),
  } as StreamChunk;

  if (unresolvedDimensionsCount <= 1) {
    // Write resolved dimensions to gray-areas.md
    const grayMap = (await readArtifact(runDir, "gray-areas.md")) ?? { preamble: "", sections: new Map() };
    for (const qa of st.clarifiedSpec.rawQA) {
      grayMap.sections.set(qa.question, qa.answer);
    }
    await writeArtifact(runDir, "gray-areas.md", grayMap);

    const gatherWarn = await recordPhaseEnd({
      flowDir: ctx.flowDir,
      runId: ctx.runId,
      marker: phaseMarker_gather,
    });
    if (gatherWarn) {
      yield { type: "content", content: `\n> [spend] ${gatherWarn}\n` } as StreamChunk;
    }
  } else {
    yield {
      type: "council_question",
      content: "Insufficient resolution. Please provide manual answers for the missing dimensions.",
      councilQuestion: {
        questionId: "manual-answers",
        phase: "clarify",
        question: "Please provide manual answers for the missing dimensions.",
        isRequired: true,
        options: [],
      },
    } as StreamChunk;
    return {
      kind: "end",
      result: { runId: ctx.runId, stage: "halted", success: false, reason: "insufficient_resolution" },
    };
  }
  return { kind: "next" };
}
