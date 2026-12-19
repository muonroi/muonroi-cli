/**
 * runDebate's opening step.
 *
 * One job: collect every panelist's opening statement in parallel (each seeded
 * with its stance's experience recall when one landed), bill each attempt to the
 * panel ledger, and record who opened (`active`, `archive`) and who failed
 * (`openingFailures`). Skipped on resume, where `active` came from the checkpoint.
 */
import type { StreamChunk } from "../types/index.js";
import { openingWithRetry } from "./debate-calls.js";
import { formatSpeakerRoster } from "./debate-conductor.js";
import type { DebatePanelEnv } from "./debate-run-state.js";
import { emitCouncilTurnLength, makeExcerpt } from "./debate-transcript.js";
import { logCouncilInteraction } from "./interaction-sink.js";
import { councilStreamLivenessReader, tracedAsync } from "./llm.js";
import { phaseDone, phaseStart } from "./phase-events.js";
import { buildOpeningPrompt } from "./prompts.js";

export async function* runOpeningsStep(
  env: DebatePanelEnv,
  stanceRecallPromise: Promise<Map<string, string> | null> | null,
): AsyncGenerator<StreamChunk, void, unknown> {
  const {
    spec,
    config,
    llm,
    participants,
    debatePlan,
    resumed,
    turnCorrelationId,
    debateLanguage,
    active,
    openingFailures,
    archive,
    enrichedContext,
    panelLedger,
  } = env;
  // ── Phase 1: Parallel opening statements ───────────────────────────────────
  // Skipped entirely on resume — `active` was restored from the checkpoint so
  // re-running openings would both waste tokens and reset the debated positions.
  if (!resumed) {
    const p1Start = Date.now();
    yield phaseStart({
      phaseId: "phase:opening",
      kind: "opening",
      label: "Opening analysis",
      detail: `${participants.length} participants in parallel`,
    });

    // Sprint-2 item 3 — per-stance recall. Fire one stance-weighted recall per
    // unique role before openings; fold each role's seed into that participant's
    // opening context so every stance opens grounded in the experience its lens
    // cares about. Bounded + failure-tolerant inside the injected fn; a null/empty
    // result leaves openings unchanged.
    // Await the recall prefetched before the research phase (stanceRecallPromise
    // above) — its latency was hidden behind research, not paid cold here. Null
    // when there is no client, on resume, or when the recall failed.
    const stanceSeeds: Map<string, string> | null = stanceRecallPromise ? await stanceRecallPromise : null;

    // Telemetry baseline for the shipped per-stance weighting: how many unique
    // roles asked for a seed vs how many actually landed one (+ total seed chars).
    // Fires only when a recall was attempted (stanceRecallPromise set), so the
    // direct-runDebate tests that pass no stanceRecall stay silent. Consistently
    // empty seededRoles in prod = the recall path is broken again (the ~9.3s-vs-
    // timeout guillotine this feature fixed). logInteraction is fail-open.
    if (stanceRecallPromise) {
      const seededRoles = stanceSeeds ? [...stanceSeeds.keys()] : [];
      const seedChars = stanceSeeds ? [...stanceSeeds.values()].reduce((n, s) => n + s.length, 0) : 0;
      logCouncilInteraction(config.runId, "council", {
        eventSubtype: "stance_recall",
        data: { uniqueRoles: new Set(participants.map((p) => p.role)).size, seededRoles, seedChars },
      });
    }

    const openingPromises = participants.map((self) => {
      const partner = participants.find((c) => c.role !== self.role) ?? participants[0];
      const seed = stanceSeeds?.get(self.role)?.trim();
      const selfContext = seed
        ? `${enrichedContext}\n\n---\n\n## Experience recall — ${self.stance?.name ?? self.role} lens\n${seed}`
        : enrichedContext;
      const { system, prompt } = buildOpeningPrompt({
        speakerRole: self.role,
        partnerRole: partner.role,
        speakerStance: self.stance,
        partnerStance: partner.stance,
        spec,
        outputShape: debatePlan?.outputShape,
        conversationContext: selfContext,
        language: debateLanguage,
      });
      const startedAt = Date.now();
      const openingLabel = self.stance?.name ?? self.role;
      return openingWithRetry(
        llm,
        self.model,
        system,
        prompt,
        (usage, modelUsed) => panelLedger.recordUsage(openingLabel, modelUsed, usage, "opening"),
        config.runId,
      ).then((r) => ({
        role: self.role,
        model: self.model,
        stance: self.stance,
        position: r.text,
        error: r.text ? null : (r.error ?? "empty completion after retries"),
        attempts: r.attempts,
        durationMs: Date.now() - startedAt,
      }));
    });

    const openings = yield* tracedAsync(() => Promise.all(openingPromises), {
      phase: "opening",
      label: `Generating opening statements (${participants.length} participants in parallel)`,
      // Newline-joined "Name — lens" roster so the composing placeholder shows WHAT
      // each speaker is tasked to argue (A: live debate preview) instead of a bare
      // spinner during the atomic generateText window.
      detail: formatSpeakerRoster(participants),
      // Promise.all does not pump this generator, so `elapsedMs` freezes while
      // the openings run. Push-based stream counters keep the heartbeat honest.
      liveness: councilStreamLivenessReader(),
    });

    yield { type: "content", content: "\n── Opening Analysis ──\n" };
    for (const o of openings) {
      const speakerRole = o.stance?.name ?? o.role;
      if (o.error) {
        openingFailures.push({ model: o.model, role: speakerRole, error: o.error });
        yield {
          type: "council_message",
          councilMessage: {
            kind: "debate",
            speaker: { role: speakerRole, model: o.model },
            round: 0,
            text: `[Error: ${o.error}]`,
            attempts: o.attempts,
            failureReason: o.error,
            durationMs: o.durationMs,
          },
        };
      } else {
        active.push({ role: o.role as any, model: o.model, position: o.position, stance: o.stance });
        archive.push({
          round: 0,
          role: o.role as any,
          model: o.model,
          stanceName: o.stance?.name,
          ...makeExcerpt(o.position),
        });
        yield {
          type: "council_message",
          councilMessage: {
            kind: "debate",
            speaker: { role: speakerRole, model: o.model },
            round: 0,
            text: o.position,
            attempts: o.attempts,
            durationMs: o.durationMs,
          },
        };
        emitCouncilTurnLength({
          role: speakerRole,
          round: 0,
          text: o.position,
          model: o.model,
          correlationId: turnCorrelationId,
        });
      }
    }

    yield phaseDone({
      phaseId: "phase:opening",
      kind: "opening",
      label: "Opening analysis",
      startedAt: p1Start,
      detail: `${active.length}/${participants.length} participants succeeded`,
    });
  }
}
