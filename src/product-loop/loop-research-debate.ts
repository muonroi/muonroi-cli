/**
 * The research debate of runLoopDriver: persist the debate inputs for a
 * cross-session resume, run the debate (from a checkpoint when one exists, and
 * once more from a fresh checkpoint after a mid-debate throw), log every
 * speaker turn, resolve the summary and write the council_summary audit row.
 */
import { councilCostDelta, createCouncilBudgetGuard, snapshotCouncilCost } from "../council/cost.js";
import { runDebate } from "../council/debate.js";
import { readDebateCheckpoint, writeDebateInputs } from "../council/debate-checkpoint.js";
import { resolveDebateSummary } from "../council/debate-summary.js";
import { makeStanceRecall } from "../council/stance-recall.js";
import type { ClarifiedSpec, CouncilParticipant, DebateState } from "../council/types.js";
import { getDefaultEEClient } from "../ee/intercept.js";
import type { StreamChunk } from "../types/index.js";
import { type LoopDriverEnv, type LoopDriverState, logLoopEvent } from "./loop-driver-env.js";
import type { RepoAudit } from "./repo-audit.js";

// Council usage_events recording (source="council") now happens at the single
// source of truth inside createCouncilLLM (src/council/llm.ts → recordCouncilUsage),
// so it covers EVERY council entry point — the /council slash path, auto-council,
// and all /ideal phases (clarifier, research, generate, sprint) — not just this
// driver's runDebate call site. The former loop-driver-local wrapper only wrapped
// the debate llm and double-counted nothing else; recording at the source removes
// both the leak and the risk of a double count here.

export async function* runResearchDebate(
  env: LoopDriverEnv,
  st: LoopDriverState,
  args: {
    clarifiedSpec: ClarifiedSpec;
    participants: CouncilParticipant[];
    audit: RepoAudit | undefined;
    researchPhaseStartMs: number;
  },
): AsyncGenerator<StreamChunk, { debateState: DebateState; resolvedDebateSummary: string }, unknown> {
  const { ctx, runDir, leaderModelId } = env;
  const { clarifiedSpec, participants, audit, researchPhaseStartMs } = args;
  let debateState: DebateState | undefined;
  let resolvedDebateSummary = "";
  // C-v2 — persist the minimal gather outputs so a fresh session can
  // re-enter the debate (the resume entry in loop-driver.ts) without re-running
  // the interactive discovery + interview. Written once here at debate start,
  // captures the final conversationContext (after project + BB context).
  // Deleted after scoping writes the spec. Non-fatal on failure.
  await writeDebateInputs(runDir, {
    version: 1,
    problemStatement: clarifiedSpec.problemStatement,
    clarifiedSpec,
    conversationContext: st.conversationContext,
    savedAt: new Date().toISOString(),
  });

  // C (mid-debate checkpoint) — runDebate snapshots its per-round state to
  // `<runDir>/debate-checkpoint.json` after each completed round and deletes
  // it on normal completion. If a prior attempt (this process, or a crashed
  // earlier run of the SAME runId) left a checkpoint, seed it so the debate
  // resumes from the last completed round instead of re-running rounds 1..N.
  let resumeCheckpoint = (await readDebateCheckpoint(runDir)) ?? undefined;
  // In-process resilience: a mid-debate throw (provider 5xx after the
  // fallback budget, transient network) re-runs runDebate ONCE (default)
  // from the freshly-written checkpoint, so a round-5 break loses one round,
  // not five. Only retried when a checkpoint exists (≥1 round completed) —
  // a pre-round-1 failure has nothing to resume and rethrows immediately.
  const maxDebateRetries = (() => {
    const raw = process.env.MUONROI_DEBATE_RESUME_RETRIES;
    const n = raw ? Number.parseInt(raw, 10) : Number.NaN;
    return Number.isFinite(n) && n >= 0 ? n : 1;
  })();

  // FC3 — this debate's own spend and budget. The product loop's stats object is
  // shared by every council of the run, so both count from here.
  const debateStats = ctx.llm.councilStats;
  const debateCostBefore = debateStats ? snapshotCouncilCost(debateStats) : undefined;
  const debateBudget = debateStats ? createCouncilBudgetGuard(debateStats) : undefined;

  for (let attempt = 0; ; attempt++) {
    const debateGen = runDebate(
      clarifiedSpec,
      {
        topic: ctx.idea,
        conversationContext: st.conversationContext,
        leaderModelId,
        participants,
        runId: ctx.sessionId ?? ctx.runId,
        checkpointDir: runDir,
        resumeCheckpoint,
        // Item 3 — per-stance recall: each participant opens grounded in the
        // stance-weighted slice of the brain its lens cares about. Bounded +
        // failure-tolerant; unavailable EE leaves openings unchanged.
        // Intentionally always-on here: the autonomous /ideal loop has no
        // interactive experience-mode switch. runCouncil, by contrast, gates
        // this on experienceMode !== "off" to honor the user's /council
        // toggle. Divergence is deliberate, not an oversight.
        stanceRecall: makeStanceRecall(getDefaultEEClient(), {
          cwd: ctx.flowDir,
          sourceSession: ctx.sessionId ?? ctx.runId,
        }),
        // Without this, runGroundingVerify (src/council/debate.ts:2511-2517)
        // is gated on a config field /ideal never set, so the debate's only
        // citation-enforcement check was silently dead here — how the
        // council cited Microsoft.CodeAnalysis.Testing@1.1.1 (a NuGet
        // package that 404s) in a plan. /council already passes this
        // (src/council/index.ts:1499); this makes /ideal match.
        runIsolatedTask: ctx.runIsolatedTask,
        // S1c — grounding-verify citations resolve against the target repo.
        cwd: ctx.cwd,
        // R3 — feeds research-mode.ts's decideInternetFirst (debate.ts:855
        // defaults this to false when unset). Without it /ideal always ran
        // research codebase-first, even against a truly empty repo, where
        // the model was told to grep nothing instead of reading docs/web —
        // a plan built from no sources is how a hallucinated dependency
        // gets in.
        //
        // Content-based `audit.hasProject`, NOT `discovery.hasProject`:
        // discover.ts's hand-maintained MANIFESTS list has no .NET entry,
        // so discoverProject on a real 506-file C# repo reports
        // hasProject === false — false-empty for whole stacks.
        //
        // `audit` is only assigned in the "discover" case. The C-v2
        // cross-session resume path in loop-driver.ts (readDebateCheckpoint) skips
        // discovery entirely and jumps straight here, so `audit` can be
        // `undefined`. `!audit?.hasProject` would collapse that to `true`,
        // declaring a real, populated repo "empty" purely because
        // discovery never ran on THIS process. Leave the field unset when
        // there is no evidence — `undefined` restores today's (safe)
        // default rather than guessing.
        repoIsEmpty: audit ? !audit.hasProject : undefined,
        ...(debateBudget ? { budget: debateBudget } : {}),
      },
      ctx.llm,
    );

    // Suppress raw debate content so the user is not confused by inter-role
    // monologue ("Researcher → Architect ... Question back to you?") which
    // is NOT addressed to them. We still pass through phase/status events
    // so the UI keeps a live progress indicator. After the debate completes
    // we emit a single condensed summary.
    try {
      while (true) {
        const { value, done } = await debateGen.next();
        if (done) {
          debateState = value as DebateState;
          break;
        }
        const chunk = value as StreamChunk;
        if (chunk.type === "content") continue;
        // Persist debate speaker turns to interaction_logs so forensics
        // can replay the debate text without relying on TUI scrollback
        // (which currently holds the only copy — messages/usage_events
        // tables stay empty for the debate path).
        if (chunk.type === "council_message" && chunk.councilMessage) {
          const cm = chunk.councilMessage;
          logLoopEvent(
            ctx,
            "council_message",
            {
              phase: "research",
              kind: cm.kind,
              speakerRole: cm.speaker.role,
              speakerModel: cm.speaker.model,
              partnerRole: cm.partner?.role ?? null,
              round: cm.round ?? null,
              attempts: cm.attempts ?? 1,
              failureReason: cm.failureReason ?? null,
              toolCalls: cm.toolCalls?.map((tc) => tc.name) ?? [],
              // Cap at 4000 chars so a single row stays well under SQLite
              // text limits even for the most verbose speaker turn.
              textExcerpt: cm.text.slice(0, 4000),
              textLength: cm.text.length,
              durationMs: cm.durationMs ?? null,
            },
            { model: cm.speaker.model, durationMs: cm.durationMs },
          );
        }
        yield chunk;
      }
      break; // debate completed — exit the retry loop.
    } catch (err) {
      // The debate iterator hit an exception (e.g. provider 5xx after the
      // retry budget). Persist an audit row so we have a forensics trail —
      // without it the FSM unwinds silently and the session looks like
      // "research = 0 word" in the DB.
      const freshCp = (await readDebateCheckpoint(runDir)) ?? undefined;
      logLoopEvent(ctx, "council_error", {
        phase: "research",
        stage: "debate",
        error: err instanceof Error ? err.message : String(err),
        roundCount: debateState?.roundCount ?? freshCp?.roundCount ?? 0,
        participantCount: participants.length,
        elapsedMs: Date.now() - researchPhaseStartMs,
      });
      // C — resume-from-checkpoint retry: only when a completed round was
      // checkpointed and retries remain. Otherwise rethrow unchanged.
      if (attempt < maxDebateRetries && freshCp && freshCp.roundCount >= 1) {
        resumeCheckpoint = freshCp;
        yield {
          type: "content",
          content: `\n> Debate interrupted (${err instanceof Error ? err.message : String(err)}); resuming from round ${freshCp.roundCount + 1}…\n`,
        };
        continue;
      }
      throw err;
    }
  }

  // F9 — resolve the debate summary once (runningSummary or a fallback
  // synthesized from participant positions) for reuse across the research
  // artifacts + scoping synthesis.
  if (debateState) resolvedDebateSummary = resolveDebateSummary(debateState);

  // Forensics row mirrors the council/index.ts council_summary record
  // (which only fires for sprint planning via runCouncil). The /ideal
  // initial debate goes through runDebate here and was previously
  // invisible to `usage forensics`. Excerpts are capped at 4000 chars
  // to match council_message rows so the summary captures the full
  // final stance, not just the first paragraph. metadata_json stays
  // bounded (~16-20KB per debate with 4 stances).
  if (debateState) {
    const stancesForLog = participants.slice(0, 8).map((p, i) => {
      const finalPosition = debateState!.active?.[i]?.position ?? "";
      return {
        role: p.role,
        model: p.model,
        stanceName: p.stance?.name,
        finalPositionExcerpt: finalPosition.slice(0, 4000),
      };
    });
    const debateBudgetStop = debateBudget?.stop();
    logLoopEvent(ctx, "council_summary", {
      phase: "research",
      topic: ctx.idea,
      roundCount: debateState.roundCount ?? 0,
      participantCount: participants.length,
      stances: stancesForLog,
      ...(st.panelTierPolicy ? { panelTierPolicy: st.panelTierPolicy } : {}),
      // T-obs — the grounding-verify citation check, auditable after the run.
      ...(debateState.groundingVerify ? { groundingVerify: debateState.groundingVerify } : {}),
      // FC3 — this debate's spend, and the optional work its budget skipped.
      ...(debateStats && debateCostBefore
        ? { cost: councilCostDelta(debateCostBefore, snapshotCouncilCost(debateStats)) }
        : {}),
      ...(debateBudgetStop ? { budgetStop: debateBudgetStop } : {}),
      summaryExcerpt: (debateState.runningSummary ?? "").slice(0, 4000),
      researchFindingsExcerpt: (debateState.researchFindings ?? "").slice(0, 4000),
      durationMs: Date.now() - researchPhaseStartMs,
    });
  }

  return { debateState, resolvedDebateSummary };
}
