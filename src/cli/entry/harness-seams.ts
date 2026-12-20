/**
 * Agent-harness test seams, installed before any TUI or model work: `--agent-mode` starts the JSONL
 * sidechannel runtime, `--mock-llm <dir>` installs the fixture mock LLM (refusing, exit 78, to fall back
 * to a real provider) and, with MUONROI_MOCK_MODEL_DUMP, keeps its call recordings dumped to a file.
 */
import type { OptionValues } from "commander";

export async function installHarnessSeams(options: OptionValues): Promise<void> {
  // Agent-mode: start the sidechannel runtime BEFORE any TUI or model work.
  // The runtime is exposed on globalThis so the renderer wiring (Task 1.6c)
  // can pick it up without a direct import dependency.
  if (options.agentMode) {
    const { startAgentMode } = await import("@muonroi/agent-harness-opentui");
    const runtime = await startAgentMode({
      cols: options.agentCols as number,
      rows: options.agentRows as number,
      idleMs: options.agentIdleMs as number,
      fakeClock: !!options.agentFakeClock,
    });
    (globalThis as Record<string, unknown>).__muonroiAgentRuntime = runtime;
  }

  // Mock-LLM: load fixture directory and inject into globalThis BEFORE any
  // provider call. Dynamic import keeps startup lean when flag is absent.
  if (typeof options.mockLlm === "string") {
    const { createMockLlm } = await import("@muonroi/agent-harness-core/mock-llm");
    (globalThis as Record<string, unknown>).__muonroiMockLlm = createMockLlm({ dir: options.mockLlm });

    // Phase H1: AI-SDK-level mock. If any fixture declares a `model` block
    // it is installed so `resolveModelRuntime` returns it instead of the
    // real provider model. This enables cost-leak verification (G1, F1,
    // B3/B4, C1) through the orchestrator's streamText path.
    //
    // Failure mode (silent until 2026-05-26): the original
    // `.catch(() => null)` swallowed every load error — directory
    // missing, JSON parse fail, no `model` block in any file — and
    // the orchestrator silently fell back to the real provider, which
    // failed because tests use a FAKE_KEY. The dump file then contained
    // `[]`, producing the cryptic "expected 0 to be greater than or
    // equal to 3" failures in cost-leak-b3/b4 TUI specs. Logging every
    // failure path makes the root cause visible in CI stderr.
    const { loadMockModelFromDir } = await import("../../agent-harness/mock-model.js");
    const modelHandle = await loadMockModelFromDir(options.mockLlm).catch((err) => {
      process.stderr.write(
        `[muonroi-cli] mock-llm: loadMockModelFromDir(${options.mockLlm}) threw: ${
          err instanceof Error ? `${err.name}: ${err.message}` : String(err)
        }\n`,
      );
      return null;
    });
    if (!modelHandle) {
      // The user explicitly passed `--mock-llm <dir>` — they EXPECT the
      // mock to be installed. Silent fallback to the real provider is the
      // wrong default for test environments. Refuse to continue so the
      // failure is loud, not a dump full of zero calls.
      process.stderr.write(
        `[muonroi-cli] mock-llm: no fixture in ${options.mockLlm} declared a {model:...} block — refusing to fall back to real provider. ` +
          `Verify the fixture JSON has a top-level "model" key with a "stream" array.\n`,
      );
      // Exit code chosen to differ from the AI SDK's typical 1/2 so test
      // harnesses can distinguish "mock didn't install" from "test
      // assertion failed". 78 = EX_CONFIG per BSD sysexits.
      process.exit(78);
    }
    if (modelHandle) {
      // Install all three globals atomically so the runtime sees a
      // consistent picture: model + the OAuth-registry-equivalent
      // unsupportedParams / defaultProviderOptions parsed from the fixture.
      const g = globalThis as Record<string, unknown>;
      g.__muonroiMockModel = modelHandle.model;
      g.__muonroiMockUnsupportedParams = modelHandle.unsupportedParams;
      g.__muonroiMockDefaultProviderOptions = modelHandle.defaultProviderOptions;

      // Phase H3 — exfiltrate recordings to a file at exit so the parent
      // vitest spec can assert across the child-process boundary. Activated
      // only when MUONROI_MOCK_MODEL_DUMP is set; otherwise no-op.
      const dumpBase = process.env.MUONROI_MOCK_MODEL_DUMP;
      if (typeof dumpBase === "string" && dumpBase.length > 0) {
        const { dumpRecordings, resolveMockDumpPath } = await import("../../agent-harness/mock-model.js");
        // A background worker inherits the parent's dump env; give it its own
        // sibling file so it never overwrites the orchestrator's recording.
        const dumpPath = resolveMockDumpPath(dumpBase, process.env, process.pid);
        let dumped = false;
        const doDump = (): void => {
          if (dumped) return;
          dumped = true;
          try {
            dumpRecordings(dumpPath, modelHandle.model);
          } catch (err) {
            // Last-ditch: surface on stderr so the parent test can see why.
            process.stderr.write(`[muonroi-cli] dumpRecordings failed: ${String(err)}\n`);
          }
        };
        // Continuous dump: write after every streamText completes so tests
        // can read the dump without relying on a graceful exit handler. On
        // Windows + Bun + named pipes, `process.on("exit")` handlers may
        // not fire when process.exit() is called from deep async chains
        // (observed empirically — exit event reaches the parent, but the
        // exit-handler callbacks in the child never run). Patching
        // doStream guarantees the dump exists after at least one call.
        //
        // A failed write must be retried, not dropped. On Windows the rename
        // inside dumpRecordings fails EPERM whenever the parent spec has the
        // dump open for its poll (measured: 309 of 889 renames of a 5 MB file
        // under a 20 ms reader). Dropping it left the dump one call behind
        // until the NEXT model call, so a spec waiting on the LAST call of a
        // phase timed out (compaction-reasoning-collapse.spec, 2026-12-19).
        // The retry re-dumps the then-current recordings, so it can only
        // bring the file forward.
        let dumpRetry: ReturnType<typeof setTimeout> | null = null;
        const writeDumpAlways = (attempt = 0): void => {
          try {
            dumpRecordings(dumpPath, modelHandle.model);
          } catch (err) {
            process.stderr.write(
              `[muonroi-cli] mock dump write failed (attempt ${attempt + 1}, ${dumpPath}): ${String(err)}\n`,
            );
            if (dumpRetry || attempt >= 40) return;
            dumpRetry = setTimeout(
              () => {
                dumpRetry = null;
                writeDumpAlways(attempt + 1);
              },
              Math.min(50 * 2 ** attempt, 500),
            );
          }
        };
        const origDoStream = modelHandle.model.doStream.bind(modelHandle.model);
        modelHandle.model.doStream = async (options: unknown) => {
          // biome-ignore lint/suspicious/noExplicitAny: AI SDK call options
          const r = await origDoStream(options as any);
          writeDumpAlways();
          return r;
        };
        process.on("exit", doDump);
        process.on("SIGINT", () => {
          doDump();
          process.exit(130);
        });
        process.on("SIGTERM", () => {
          doDump();
          process.exit(143);
        });
      }
    }
  }
}
