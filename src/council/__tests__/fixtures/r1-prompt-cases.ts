/**
 * R1 — fixed inputs for the council prompt-layout tests.
 *
 * `r1-prompts-before.json` (next to this file) holds every builder's output for
 * these inputs, rendered by the builders BEFORE the R1 layout change (HEAD
 * 649be47b). The instruction-preservation test re-renders the same inputs with
 * the current builders and checks that no instruction line was lost.
 *
 * All data values are single-line and distinctive so a test can tell a data
 * line (it contains one of DATA_VALUES) from an instruction line.
 */

import type { ClarifiedSpec, DebatePlan, DebateStance, OutputShape } from "../../types.js";

export const PROBLEM = "PROBLEM-SENTINEL decide whether the council should share one cached brief across calls";
export const CONSTRAINTS = ["CONSTRAINT-ONE keep PostgreSQL as the store", "CONSTRAINT-TWO no new provider calls"];
export const CRITERIA = ["CRITERION-ONE every call starts with the brief", "CRITERION-TWO no instruction text is lost"];
export const SCOPE = "SCOPE-SENTINEL council prompt builders only";
export const PARENT = "PARENT-SENTINEL earlier the session settled on measuring before changing";
export const CONVERSATION = "CONVERSATION-SENTINEL project snapshot and recent turns";

/** Every input value a builder renders as data (problem, constraints, criteria, scope). */
export const DATA_VALUES: readonly string[] = [PROBLEM, ...CONSTRAINTS, ...CRITERIA, SCOPE];

/** Full spec: constraints mention PostgreSQL so the STACK LOCK section renders. */
export function fullSpec(): ClarifiedSpec {
  return {
    problemStatement: PROBLEM,
    constraints: [...CONSTRAINTS],
    successCriteria: [...CRITERIA],
    scope: SCOPE,
    rawQA: [],
    parentContext: PARENT,
  };
}

/** Bare spec: no constraints, no scope, no parent context, no stack lock. */
export function bareSpec(): ClarifiedSpec {
  return {
    problemStatement: PROBLEM,
    constraints: [],
    successCriteria: [...CRITERIA],
    scope: "",
    rawQA: [],
  };
}

export const STANCE_A: DebateStance = { name: "Cost Auditor", lens: "what each call costs", focus: "price the wire" };
export const STANCE_B: DebateStance = { name: "Quality Skeptic", lens: "what quality we lose" };
export const STANCE_C: DebateStance = { name: "Product Owner", lens: "what the user needs on day one" };

export const GUARDED_SHAPE: OutputShape = {
  kind: "implementation_plan",
  sections: [
    { key: "plan", heading: "Plan", prompt: "the plan", shape: "text" },
    { key: "risks", heading: "Risks", prompt: "the risks", shape: "objectList" },
    { key: "steps", heading: "Steps", prompt: "the steps", shape: "list" },
  ],
  guardrails: ["GUARDRAIL-SENTINEL cite the source for any numeric claim"],
};

export const PLAN: DebatePlan = {
  intentSummary: "INTENT-SENTINEL the user wants a cheaper council",
  stances: [STANCE_A, STANCE_B],
  outputShape: GUARDED_SHAPE,
} as DebatePlan;

/** Builder name → named cases. Each case is the builder's argument object. */
export const R1_CASES = {
  opening: {
    full: {
      speakerRole: "implement",
      partnerRole: "verify",
      speakerStance: STANCE_A,
      partnerStance: STANCE_B,
      spec: fullSpec(),
      outputShape: GUARDED_SHAPE,
      conversationContext: CONVERSATION,
    },
    autoBare: { speakerRole: "implement", partnerRole: "verify", spec: bareSpec(), language: "auto" },
    pinned: {
      speakerRole: "implement",
      partnerRole: "verify",
      speakerStance: STANCE_A,
      partnerStance: STANCE_C,
      spec: fullSpec(),
      language: "vietnamese",
    },
  },
  response: {
    full: {
      speakerRole: "implement",
      partnerRole: "verify",
      speakerStance: STANCE_A,
      partnerStance: STANCE_B,
      speakerPosition: "POSITION-A",
      partnerPosition: "POSITION-B",
      spec: fullSpec(),
      focus: "FOCUS-SENTINEL item one",
    },
    autoBare: {
      speakerRole: "implement",
      partnerRole: "verify",
      speakerPosition: "POSITION-A",
      partnerPosition: "POSITION-B",
      spec: bareSpec(),
      language: "auto",
    },
  },
  followup: {
    full: {
      speakerRole: "implement",
      partnerRole: "verify",
      speakerStance: STANCE_A,
      partnerStance: STANCE_B,
      partnerPosition: "POSITION-B2",
      speakerLastPosition: "POSITION-A1",
      round: 2,
      runningSummary: "SUMMARY-SENTINEL agreed on brief-first",
      spec: fullSpec(),
      language: "vietnamese",
      steering: "STEERING-SENTINEL stop widening scope",
      leaderDirective: "DIRECTIVE-SENTINEL settle criterion two",
      focus: "FOCUS-SENTINEL item two",
    },
    bare: {
      speakerRole: "implement",
      partnerRole: "verify",
      partnerPosition: "POSITION-B2",
      round: 3,
      spec: bareSpec(),
    },
  },
  evaluation: {
    full: {
      spec: fullSpec(),
      exchangeLogs: "**Cost Auditor**: EXCHANGE-SENTINEL",
      round: 2,
      priorVerdicts: [
        { criterion: CRITERIA[0], met: true, deferred: false, evidence: "VERDICT-SENTINEL tail only" },
        { criterion: CRITERIA[1], met: false, deferred: true, evidence: "" },
      ],
      language: "auto",
      participants: ["Cost Auditor", "Quality Skeptic"],
      focus: "FOCUS-SENTINEL item two",
      verifiedEvidence: "- [CONFIRMED via read_file:src/council/prompts.ts:416] EVIDENCE-SENTINEL",
    },
    bare: { spec: bareSpec(), exchangeLogs: "**qa**: EXCHANGE-SENTINEL", round: 1 },
  },
  synthesis: {
    full: {
      spec: fullSpec(),
      finalPositions: "**Cost Auditor**: FINAL-SENTINEL",
      allExchanges: "EXCHANGES-SENTINEL",
      debatePlan: PLAN,
      outputStyle: "concise",
      refineContext: "REFINE-SENTINEL keep it small",
      planEmphasis: true,
      language: "vietnamese",
      verifiedEvidence: "- [CONFIRMED via read_file:src/council/prompts.ts:416] EVIDENCE-SENTINEL",
    },
    contract: {
      spec: fullSpec(),
      finalPositions: "**Cost Auditor**: FINAL-SENTINEL",
      allExchanges: "EXCHANGES-SENTINEL",
      synthesisOutputContract: "CONTRACT-SENTINEL emit one fenced json block",
      language: "auto",
    },
    bare: {
      spec: bareSpec(),
      finalPositions: "**qa**: FINAL-SENTINEL",
      allExchanges: "EXCHANGES-SENTINEL",
      outputStyle: "detailed",
    },
  },
  plan: {
    full: fullSpec(),
    bare: bareSpec(),
  },
  summary: {
    english: { allExchanges: "SUMMARY-EXCHANGES-SENTINEL", spec: fullSpec(), round: 1 },
    pinned: { allExchanges: "SUMMARY-EXCHANGES-SENTINEL", spec: bareSpec(), round: 2, language: "vietnamese" },
  },
  researchNeed: {
    full: { spec: fullSpec(), conversationContext: CONVERSATION },
  },
  panelSelect: {
    full: { topic: PROBLEM },
  },
} as const;

export type R1BuilderName = keyof typeof R1_CASES;
