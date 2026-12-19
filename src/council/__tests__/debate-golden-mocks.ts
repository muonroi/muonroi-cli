/**
 * Module-mock factories for the runDebate goldens (see debate-golden.ts).
 *
 * Deliberately imports NO product module: a vi.mock factory that (transitively)
 * imports the module it is mocking waits on itself and the test file never loads.
 * The factories write into `golden`, which debate-golden.ts reads and resets.
 */

/** Shared sink the module mocks write into; reset by every `runDebateGolden`. */
export const golden = {
  writes: [] as string[],
  calls: [] as string[],
  /** When set, the mocked `buildLeaderEvidenceBundle` throws this message. */
  evidenceBundleThrows: undefined as string | undefined,
};

type Mod = Record<string, unknown>;

export function mockCheckpoint(orig: Mod): Mod {
  return {
    ...orig,
    writeDebateCheckpoint: async (dir: string, cp: Record<string, unknown>) => {
      const { savedAt, ...rest } = cp;
      golden.writes.push(`checkpoint:write:${dir}:savedAt=${typeof savedAt}:${JSON.stringify(rest)}`);
    },
    deleteDebateCheckpoint: async (dir: string) => {
      golden.writes.push(`checkpoint:delete:${dir}`);
    },
  };
}

export function mockInteractionSink(orig: Mod): Mod {
  return {
    ...orig,
    logCouncilInteraction: (runId: string | undefined, type: string, payload: unknown) => {
      golden.writes.push(`interaction:${runId}:${type}:${JSON.stringify(payload)}`);
    },
  };
}

export function mockSpendLog(orig: Mod): Mod {
  return {
    ...orig,
    recordCouncilCallSpend: (sessionId: string, row: Record<string, unknown>) => {
      golden.writes.push(`spend:${sessionId}:${JSON.stringify(row)}`);
    },
  };
}

export function mockTranscript(orig: Mod): Mod {
  const real = orig.buildLeaderEvidenceBundle as (...args: unknown[]) => string;
  return {
    ...orig,
    buildLeaderEvidenceBundle: (...args: unknown[]) => {
      if (golden.evidenceBundleThrows) throw new Error(golden.evidenceBundleThrows);
      return real(...args);
    },
  };
}

/**
 * No web-capable model, no Tavily key: research routing is the same on every machine.
 * `fast-*` ids are fast-tier, so their debate turns run with verification tools
 * (and can trip the tool circuit breaker); every other id is uncatalogued.
 */
export function mockRegistry(orig: Mod): Mod {
  return {
    ...orig,
    getModelInfo: (id: string) => (id.startsWith("fast-") ? { id, tier: "fast" } : undefined),
    getWebResearchModel: () => undefined,
  };
}
