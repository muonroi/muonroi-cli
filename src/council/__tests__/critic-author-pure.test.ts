/**
 * F6 fix round 1 — separateCriticFromAuthor / reflectReplacementInTierDecision:
 * every adversarial stance, name-only detection, leader exclusion, provider order,
 * and the panel tier trace. Pure, no mocks.
 */
import { describe, expect, it } from "vitest";
import { reflectReplacementInTierDecision, separateCriticFromAuthor } from "../critic-author.js";

const seat = (role: string, model: string, name: string, lens = "lens") =>
  ({ role, model, position: "", stance: { name, lens } }) as never;

describe("separateCriticFromAuthor", () => {
  it("handles EVERY adversarial stance, and knows contrarian / challenger", () => {
    const out = separateCriticFromAuthor({
      active: [
        seat("implement", "a1", "Contrarian"),
        seat("verify", "a1", "Challenger"),
        seat("research", "b1", "Analyst"),
        seat("explore", "c1", "Pragmatist"),
      ],
      authorModelId: "a1",
      pool: [
        { model: "a1", provider: "pa", description: "" },
        { model: "b1", provider: "pb", description: "" },
        { model: "c1", provider: "pc", description: "" },
      ],
      pinned: new Set(),
      isBlocked: () => false,
    });
    const models = Object.fromEntries(out.active.map((p) => [p.stance!.name, p.model]));
    expect(models.Contrarian).not.toBe("a1");
    expect(models.Challenger).not.toBe("a1");
    expect(out.changes).toHaveLength(2);
    expect(out.criticIsAuthor).toBeUndefined();
  });

  it("recognises a critic by stance NAME only; lens text never makes a plain analyst the critic", () => {
    const out = separateCriticFromAuthor({
      active: [
        seat("implement", "a1", "Primary Analyst", "Critically weigh the options and stress-test each claim."),
        seat("verify", "b1", "Pragmatist"),
      ],
      authorModelId: "a1",
      pool: [
        { model: "a1", provider: "pa", description: "" },
        { model: "b1", provider: "pb", description: "" },
      ],
      pinned: new Set(),
      isBlocked: () => false,
    });
    expect(out.changes).toEqual([]);
    expect(out.active[0]!.model).toBe("a1");
  });

  it("replacement never takes the leader's model and prefers a provider not already on the panel", () => {
    const run = (leaderModelId: string) =>
      separateCriticFromAuthor({
        active: [seat("implement", "a1", "Critic"), seat("verify", "a1", "Analyst")],
        authorModelId: "a1",
        leaderModelId,
        pool: [
          { model: "a1", provider: "pa", tier: "balanced", description: "" },
          { model: "a2", provider: "pa", tier: "balanced", description: "" }, // sibling of the author
          { model: "b1", provider: "pb", tier: "fast", description: "" },
          { model: "c1", provider: "pc", tier: "fast", description: "" },
        ],
        pinned: new Set(),
        isBlocked: () => false,
      }).active[0]!.model;
    // A balanced sibling (a2) loses to a fast model on another provider.
    expect(run("nobody")).toBe("b1");
    expect(run("b1")).toBe("c1");
  });

  it("prefers an off-panel provider over another provider already seated", () => {
    const out = separateCriticFromAuthor({
      active: [seat("implement", "a1", "Critic"), seat("verify", "a1", "Analyst")],
      authorModelId: "a1",
      pool: [
        { model: "a1", provider: "pa", tier: "balanced", description: "" },
        { model: "b1", provider: "pb", tier: "balanced", description: "" },
        { model: "b2", provider: "pb", tier: "balanced", description: "" },
        { model: "c1", provider: "pc", tier: "fast", description: "" },
      ],
      pinned: new Set(),
      isBlocked: () => false,
    });
    // Seats are all a1 (provider pa); pb and pc are both off-panel, balanced beats fast.
    expect(out.active[0]!.model).toBe("b1");
  });
});

describe("reflectReplacementInTierDecision", () => {
  const pool = [
    { model: "flag", provider: "pa", tier: "premium", description: "" },
    { model: "bal", provider: "pb", tier: "balanced", description: "" },
  ];
  const decision = {
    source: "default_roster" as const,
    flagshipMembers: [{ model: "flag", basis: "user_pin" as const }],
    excludedFlagship: [],
  };
  const change = { action: "replaced" as const, stance: "Critic", from: "flag", to: "bal" };

  it("moves a replaced flagship member to excludedFlagship with replacedBy", () => {
    expect(
      reflectReplacementInTierDecision(decision, [change], new Set(["bal"]), pool, new Set(["flag"]), "default_roster"),
    ).toEqual({
      source: "default_roster",
      flagshipMembers: [],
      excludedFlagship: [{ model: "flag", replacedBy: "bal" }],
    });
  });

  it("keeps the flagship a member when another seat still holds it", () => {
    const kept = reflectReplacementInTierDecision(
      decision,
      [change],
      new Set(["flag", "bal"]),
      pool,
      new Set(["flag"]),
      "default_roster",
    );
    expect(kept?.flagshipMembers).toEqual([{ model: "flag", basis: "user_pin" }]);
    expect(kept?.excludedFlagship).toEqual([]);
  });

  it("records a pinned flagship brought in as the replacement", () => {
    const out = reflectReplacementInTierDecision(
      undefined,
      [{ action: "replaced", stance: "Critic", from: "bal", to: "flag" }],
      new Set(["flag"]),
      pool,
      new Set(["flag"]),
      "leader_selection",
    );
    expect(out).toEqual({
      source: "leader_selection",
      flagshipMembers: [{ model: "flag", basis: "user_pin" }],
      excludedFlagship: [],
    });
  });

  it("swaps change nothing", () => {
    expect(
      reflectReplacementInTierDecision(
        decision,
        [{ action: "swapped", stance: "Critic", from: "flag", to: "bal" }],
        new Set(["flag", "bal"]),
        pool,
        new Set(),
        "default_roster",
      ),
    ).toEqual(decision);
  });
});
