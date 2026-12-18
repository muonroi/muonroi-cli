import { describe, expect, it, vi } from "vitest";
import { resolveTestWorkers } from "../../vitest.workers";

describe("resolveTestWorkers", () => {
  it("defaults to min(cap, cpus) for one process per worker", () => {
    expect(resolveTestWorkers("X_WORKERS", 8, { env: {}, cpus: 20 })).toBe(8);
    expect(resolveTestWorkers("X_WORKERS", 8, { env: {}, cpus: 4 })).toBe(4);
  });

  it("divides cores by procsPerWorker (a harness worker drives a TUI child)", () => {
    expect(resolveTestWorkers("X_WORKERS", 4, { procsPerWorker: 2, env: {}, cpus: 20 })).toBe(4);
    expect(resolveTestWorkers("X_WORKERS", 4, { procsPerWorker: 2, env: {}, cpus: 4 })).toBe(2);
    expect(resolveTestWorkers("X_WORKERS", 4, { procsPerWorker: 2, env: {}, cpus: 3 })).toBe(1);
  });

  it("never returns less than 1", () => {
    expect(resolveTestWorkers("X_WORKERS", 8, { env: {}, cpus: 0 })).toBe(1);
    expect(resolveTestWorkers("X_WORKERS", 4, { procsPerWorker: 2, env: {}, cpus: 1 })).toBe(1);
  });

  it("honours a positive integer override, including above the cap", () => {
    expect(resolveTestWorkers("X_WORKERS", 8, { env: { X_WORKERS: "1" }, cpus: 20 })).toBe(1);
    expect(resolveTestWorkers("X_WORKERS", 8, { env: { X_WORKERS: " 12 " }, cpus: 20 })).toBe(12);
  });

  it("warns and falls back on an invalid override", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const bad of ["0", "-2", "1.5", "many"]) {
        expect(resolveTestWorkers("X_WORKERS", 8, { env: { X_WORKERS: bad }, cpus: 20 })).toBe(8);
      }
      expect(warn).toHaveBeenCalledTimes(4);
      expect(String(warn.mock.calls[0]?.[0])).toContain("X_WORKERS");
    } finally {
      warn.mockRestore();
    }
  });

  it("treats an empty override as unset", () => {
    expect(resolveTestWorkers("X_WORKERS", 8, { env: { X_WORKERS: "  " }, cpus: 20 })).toBe(8);
  });
});
