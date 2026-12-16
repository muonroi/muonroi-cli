/**
 * S1d — council members default to balanced/fast catalog tiers.
 *
 * Council probe 3 ($1.74): the leader's task-aware panel selection saw tier but
 * no price and picked the flagship gpt-6-astra as a MEMBER at $0.10–0.11 per
 * call (vs $0.02 balanced, $0.0012 fast) with shorter outputs than the balanced
 * member. Policy: the pool shows catalog price; a premium-tier (flagship)
 * member is kept only when the user pinned it (roleModels) or the leader gave
 * a `flagshipReason` in its selection, and that basis is recorded for the
 * council trace. Otherwise the flagship pick is replaced by an unpicked
 * balanced/fast pool model. The leader itself is untouched.
 */
import { describe, expect, it, vi } from "vitest";
import type { CouncilCandidate } from "../leader.js";
import { enforceMemberTierPolicy, selectTaskAwarePanel } from "../panel-select.js";
import type { CouncilDegradedStep, CouncilLLM, CouncilPanelTierDecision } from "../types.js";

const FLAG: CouncilCandidate = {
  model: "m-flag",
  tier: "premium",
  provider: "p1",
  description: "flagship",
  inputPrice: 10,
  outputPrice: 50,
};
const BAL: CouncilCandidate = {
  model: "m-bal",
  tier: "balanced",
  provider: "p1",
  description: "balanced",
  inputPrice: 2,
  outputPrice: 10,
};
const FAST: CouncilCandidate = {
  model: "m-fast",
  tier: "fast",
  provider: "p2",
  description: "fast",
  inputPrice: 0.1,
  outputPrice: 0.4,
};
const POOL = [FLAG, BAL, FAST];

async function select(reply: string, opts: { pool?: CouncilCandidate[]; pinned?: string[] } = {}) {
  const degraded: CouncilDegradedStep[] = [];
  const decisions: CouncilPanelTierDecision[] = [];
  const calls: Array<{ system: string; prompt: string }> = [];
  const llm = {
    generate: vi.fn(async (_m: string, system: string, prompt: string) => {
      calls.push({ system, prompt });
      return reply;
    }),
  } as unknown as CouncilLLM;
  const gen = selectTaskAwarePanel({
    topic: "review plan",
    pool: opts.pool ?? POOL,
    leaderModelId: "leader",
    llm,
    onDegraded: (s) => degraded.push(s),
    pinnedModels: new Set(opts.pinned ?? []),
    onTierDecision: (d) => decisions.push(d),
  });
  let r = await gen.next();
  while (!r.done) r = await gen.next();
  return { roster: r.value, degraded, decisions, calls };
}

describe("S1d — selectTaskAwarePanel tier policy", () => {
  it("the pool shows catalog price and the selection rule names the flagship condition", async () => {
    const { calls } = await select('{"members":[{"model":"m-bal"},{"model":"m-fast"}]}');
    expect(calls[0]!.prompt).toContain("- m-flag [premium] (p1) $10/$50 per 1M tokens: flagship");
    expect(calls[0]!.prompt).toContain("- m-fast [fast] (p2) $0.1/$0.4 per 1M tokens: fast");
    expect(calls[0]!.system).toContain("flagshipReason");
  });

  it("flagship + balanced + fast pool, no reason → flagship member excluded and replaced", async () => {
    const { roster, decisions, degraded } = await select('{"members":[{"model":"m-flag"},{"model":"m-bal"}]}');
    expect(roster?.map((r) => r.model)).toEqual(["m-fast", "m-bal"]);
    // The replacement keeps the excluded member's routing slot.
    expect(roster?.[0]?.role).toBe("implement");
    expect(decisions).toEqual([
      {
        source: "leader_selection",
        flagshipMembers: [],
        excludedFlagship: [{ model: "m-flag", replacedBy: "m-fast" }],
      },
    ]);
    expect(degraded).toEqual([]);
  });

  it("no unpicked cheaper model → the flagship pick is dropped (panel still ≥ 2)", async () => {
    const { roster, decisions } = await select('{"members":[{"model":"m-flag"},{"model":"m-bal"},{"model":"m-fast"}]}');
    expect(roster?.map((r) => r.model)).toEqual(["m-bal", "m-fast"]);
    expect(decisions[0]!.excludedFlagship).toEqual([{ model: "m-flag" }]);
  });

  it("leader states a flagshipReason → flagship allowed and the reason recorded", async () => {
    const reply =
      '{"members":[{"model":"m-flag","why":"deep","flagshipReason":"needs long-context proof over 3 files"},{"model":"m-bal"}]}';
    const { roster, decisions } = await select(reply);
    expect(roster?.map((r) => r.model)).toEqual(["m-flag", "m-bal"]);
    expect(decisions[0]!.flagshipMembers).toEqual([
      { model: "m-flag", basis: "leader_reason", reason: "needs long-context proof over 3 files" },
    ]);
    expect(decisions[0]!.excludedFlagship).toEqual([]);
  });

  it("a blank flagshipReason is not a reason", async () => {
    const { roster } = await select('{"members":[{"model":"m-flag","flagshipReason":"  "},{"model":"m-bal"}]}');
    expect(roster?.map((r) => r.model)).not.toContain("m-flag");
  });

  it("user-pinned flagship is respected without a leader reason", async () => {
    const { roster, decisions } = await select('{"members":[{"model":"m-flag"},{"model":"m-bal"}]}', {
      pinned: ["m-flag"],
    });
    expect(roster?.map((r) => r.model)).toEqual(["m-flag", "m-bal"]);
    expect(decisions[0]!.flagshipMembers).toEqual([{ model: "m-flag", basis: "user_pin" }]);
  });

  it("no flagship in the selection → no decision recorded", async () => {
    const { roster, decisions } = await select('{"members":[{"model":"m-bal"},{"model":"m-fast"}]}');
    expect(roster?.map((r) => r.model)).toEqual(["m-bal", "m-fast"]);
    expect(decisions).toEqual([]);
  });

  it("selection failure is still degraded and makes no tier decision (F3 intact)", async () => {
    const { roster, degraded, decisions } = await select("no json here");
    expect(roster).toBeNull();
    expect(degraded.map((d) => d.phase)).toEqual(["panel_select"]);
    expect(decisions).toEqual([]);
  });
});

describe("S1d — enforceMemberTierPolicy (default roster path)", () => {
  it("replaces a flagship in the default roster with an unpicked cheaper pool model", () => {
    const { roster, decision } = enforceMemberTierPolicy(
      [
        { role: "implement", model: "m-bal" },
        { role: "verify", model: "m-flag" },
      ],
      POOL,
      { pinned: new Set(), source: "default_roster" },
    );
    expect(roster).toEqual([
      { role: "implement", model: "m-bal" },
      { role: "verify", model: "m-fast" },
    ]);
    expect(decision).toEqual({
      source: "default_roster",
      flagshipMembers: [],
      excludedFlagship: [{ model: "m-flag", replacedBy: "m-fast" }],
    });
  });

  it("an all-flagship pool keeps the panel runnable and records why", () => {
    const flag2 = { ...FLAG, model: "m-flag2" };
    const { roster, decision } = enforceMemberTierPolicy(
      [
        { role: "implement", model: "m-flag" },
        { role: "verify", model: "m-flag2" },
      ],
      [FLAG, flag2],
      { pinned: new Set(), source: "default_roster" },
    );
    expect(roster.map((r) => r.model)).toEqual(["m-flag", "m-flag2"]);
    expect(decision?.flagshipMembers).toEqual([
      { model: "m-flag", basis: "no_cheaper_candidate" },
      { model: "m-flag2", basis: "no_cheaper_candidate" },
    ]);
  });

  it("untiered models are never treated as flagship (catalog-driven only)", () => {
    const { roster, decision } = enforceMemberTierPolicy(
      [
        { role: "implement", model: "x" },
        { role: "verify", model: "y" },
      ],
      [
        { model: "x", description: "" },
        { model: "y", description: "" },
      ],
      { pinned: new Set(), source: "default_roster" },
    );
    expect(roster.map((r) => r.model)).toEqual(["x", "y"]);
    expect(decision).toBeUndefined();
  });
});

// Fix round 1, I4 — the replacement keeps the leader's provider diversity:
// the excluded member's OWN provider first, then a provider not yet on the
// panel, then any.
describe("S1d — flagship replacement respects provider diversity", () => {
  const cand = (model: string, tier: CouncilCandidate["tier"], provider: string): CouncilCandidate => ({
    model,
    tier,
    provider,
    description: model,
  });
  const policy = (
    roster: Array<{ role: "implement" | "verify" | "research"; model: string }>,
    pool: CouncilCandidate[],
  ) => enforceMemberTierPolicy(roster, pool, { pinned: new Set(), source: "default_roster" });

  it("prefers a cheaper model from the excluded member's own provider", () => {
    const pool = [
      cand("p1-flag", "premium", "p1"),
      cand("p2-bal", "balanced", "p2"),
      cand("p3-bal", "balanced", "p3"),
      cand("p1-fast", "fast", "p1"),
    ];
    const { roster } = policy(
      [
        { role: "implement", model: "p1-flag" },
        { role: "verify", model: "p2-bal" },
      ],
      pool,
    );
    expect(roster.map((r) => r.model)).toEqual(["p1-fast", "p2-bal"]);
  });

  it("no own-provider option → a provider not yet on the panel beats one already seated", () => {
    const pool = [
      cand("p1-flag", "premium", "p1"),
      cand("p2-bal", "balanced", "p2"),
      cand("p2-fast", "fast", "p2"),
      cand("p3-fast", "fast", "p3"),
    ];
    const { roster } = policy(
      [
        { role: "implement", model: "p1-flag" },
        { role: "verify", model: "p2-bal" },
      ],
      pool,
    );
    expect(roster.map((r) => r.model)).toEqual(["p3-fast", "p2-bal"]);
  });

  it("only seated providers left → any cheaper model (balanced first)", () => {
    const pool = [
      cand("p1-flag", "premium", "p1"),
      cand("p2-bal", "balanced", "p2"),
      cand("p2-fast", "fast", "p2"),
      cand("p2-bal2", "balanced", "p2"),
    ];
    const { roster } = policy(
      [
        { role: "implement", model: "p1-flag" },
        { role: "verify", model: "p2-bal" },
      ],
      pool,
    );
    expect(roster.map((r) => r.model)).toEqual(["p2-bal2", "p2-bal"]);
  });

  it("two excluded flagships on distinct providers each get their own provider's model", () => {
    const pool = [
      cand("p1-flag", "premium", "p1"),
      cand("p2-flag", "premium", "p2"),
      cand("p2-fast", "fast", "p2"),
      cand("p1-bal", "balanced", "p1"),
    ];
    const { roster } = policy(
      [
        { role: "implement", model: "p1-flag" },
        { role: "verify", model: "p2-flag" },
      ],
      pool,
    );
    expect(roster.map((r) => r.model)).toEqual(["p1-bal", "p2-fast"]);
  });
});
