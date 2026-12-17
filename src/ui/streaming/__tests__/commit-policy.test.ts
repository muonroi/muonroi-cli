import { describe, expect, it } from "vitest";
import {
  CommitPolicy,
  ENTER_OLDEST_AGE_MS,
  ENTER_QUEUE_DEPTH_LINES,
  EXIT_HOLD_MS,
  EXIT_OLDEST_AGE_MS,
  EXIT_QUEUE_DEPTH_LINES,
  REENTER_CATCH_UP_HOLD_MS,
  SEVERE_OLDEST_AGE_MS,
  SEVERE_QUEUE_DEPTH_LINES,
} from "../commit-policy";

const snap = (depth: number, oldestAgeMs: number) => ({ depth, oldestAgeMs });

describe("CommitPolicy constants", () => {
  it("match the Codex values", () => {
    expect(ENTER_QUEUE_DEPTH_LINES).toBe(8);
    expect(ENTER_OLDEST_AGE_MS).toBe(120);
    expect(EXIT_QUEUE_DEPTH_LINES).toBe(2);
    expect(EXIT_OLDEST_AGE_MS).toBe(40);
    expect(EXIT_HOLD_MS).toBe(250);
    expect(REENTER_CATCH_UP_HOLD_MS).toBe(250);
    expect(SEVERE_QUEUE_DEPTH_LINES).toBe(64);
    expect(SEVERE_OLDEST_AGE_MS).toBe(300);
  });
});

describe("CommitPolicy", () => {
  it("starts smooth and drains a single line for a small fresh queue", () => {
    const p = new CommitPolicy();
    expect(p.decide(snap(1, 0), 0)).toEqual({ kind: "single" });
    expect(p.mode).toBe("smooth");
  });

  it("enters catchup on depth threshold", () => {
    const p = new CommitPolicy();
    expect(p.decide(snap(8, 10), 0)).toEqual({ kind: "batch" });
    expect(p.mode).toBe("catchup");
  });

  it("enters catchup on age threshold with depth 1", () => {
    const p = new CommitPolicy();
    expect(p.decide(snap(1, 120), 0)).toEqual({ kind: "batch" });
    expect(p.mode).toBe("catchup");
  });

  it("stays smooth just below the enter thresholds", () => {
    const p = new CommitPolicy();
    expect(p.decide(snap(7, 119), 0)).toEqual({ kind: "single" });
    expect(p.mode).toBe("smooth");
  });

  it("stays in catchup until pressure is below exit thresholds for the hold", () => {
    const p = new CommitPolicy();
    p.decide(snap(9, 10), 0);
    expect(p.mode).toBe("catchup");
    // below exit thresholds starts the hold timer
    expect(p.decide(snap(2, 40), 200)).toEqual({ kind: "batch" });
    expect(p.mode).toBe("catchup");
    // held for 249 ms (< 250) -> still catchup
    expect(p.decide(snap(2, 40), 449)).toEqual({ kind: "batch" });
    expect(p.mode).toBe("catchup");
    // held for 250 ms -> smooth
    expect(p.decide(snap(2, 40), 450)).toEqual({ kind: "single" });
    expect(p.mode).toBe("smooth");
  });

  it("resets the exit hold timer when pressure rises again", () => {
    const p = new CommitPolicy();
    p.decide(snap(9, 10), 0);
    p.decide(snap(2, 40), 100); // timer starts at 100
    p.decide(snap(3, 40), 200); // above exit depth -> timer cleared
    p.decide(snap(2, 40), 300); // timer restarts at 300
    expect(p.decide(snap(2, 40), 500).kind).toBe("batch"); // only 200 ms held
    expect(p.mode).toBe("catchup");
    expect(p.decide(snap(2, 40), 550).kind).toBe("single");
    expect(p.mode).toBe("smooth");
  });

  it("does not start the exit timer when only one signal is low", () => {
    const p = new CommitPolicy();
    p.decide(snap(9, 10), 0);
    p.decide(snap(1, 41), 100); // age above exit threshold
    expect(p.decide(snap(1, 41), 1000).kind).toBe("batch");
    expect(p.mode).toBe("catchup");
  });

  it("drops to smooth with a single plan when the queue empties", () => {
    const p = new CommitPolicy();
    p.decide(snap(9, 10), 0);
    expect(p.decide(snap(0, 0), 20)).toEqual({ kind: "single" });
    expect(p.mode).toBe("smooth");
  });

  it("empty queue in smooth mode changes nothing", () => {
    const p = new CommitPolicy();
    expect(p.decide(snap(0, 0), 0)).toEqual({ kind: "single" });
    expect(p.mode).toBe("smooth");
    // no exit recorded, so an immediate burst still enters catchup
    expect(p.decide(snap(8, 10), 1).kind).toBe("batch");
  });

  it("holds re-entry for 250 ms after a catchup exit", () => {
    const p = new CommitPolicy();
    p.decide(snap(8, 20), 0);
    p.decide(snap(0, 0), 20); // exit recorded at 20
    expect(p.decide(snap(8, 20), 120)).toEqual({ kind: "single" });
    expect(p.mode).toBe("smooth");
    expect(p.decide(snap(8, 20), 269)).toEqual({ kind: "single" });
    expect(p.decide(snap(8, 20), 270)).toEqual({ kind: "batch" });
    expect(p.mode).toBe("catchup");
  });

  it("holds re-entry after an exit via the hold timer too", () => {
    const p = new CommitPolicy();
    p.decide(snap(9, 10), 0);
    p.decide(snap(2, 40), 100);
    p.decide(snap(2, 40), 350); // exits at 350
    expect(p.mode).toBe("smooth");
    expect(p.decide(snap(8, 20), 400).kind).toBe("single");
    expect(p.decide(snap(8, 20), 600).kind).toBe("batch");
  });

  it("severe depth bypasses the re-entry hold", () => {
    const p = new CommitPolicy();
    p.decide(snap(8, 20), 0);
    p.decide(snap(0, 0), 20);
    expect(p.decide(snap(64, 20), 120)).toEqual({ kind: "batch" });
    expect(p.mode).toBe("catchup");
  });

  it("severe age bypasses the re-entry hold", () => {
    const p = new CommitPolicy();
    p.decide(snap(8, 20), 0);
    p.decide(snap(0, 0), 20);
    expect(p.decide(snap(1, 300), 120)).toEqual({ kind: "batch" });
    expect(p.mode).toBe("catchup");
  });

  it("age below the severe cutoff does not bypass the hold", () => {
    const p = new CommitPolicy();
    p.decide(snap(8, 20), 0);
    p.decide(snap(0, 0), 20);
    expect(p.decide(snap(1, 299), 120).kind).toBe("single");
    expect(p.mode).toBe("smooth");
  });
});
