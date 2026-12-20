/**
 * app-render-characterization.test.tsx — pins what `App` renders for a set of view-model states, so moving
 * App's derivation and JSX into app-view/ modules (one job each) can be proven output-identical.
 *
 * @opentui/react's testRender needs the Bun runtime, so — like markdown-chunks.test.tsx — the element tree
 * is expanded structurally: React's hooks are replaced by inert stand-ins (state = its initial value,
 * effects never run, memos computed inline), `App` and the app-view components split out of it are invoked
 * and flattened, and every other component is recorded as a node with its props (functions as `ƒ`, the
 * theme as `[theme]`, element-valued props expanded in place). The real `useAppLogic` runs under the same
 * inert hooks against a fake agent; each scenario overrides only the view-model keys its surface reads.
 * The snapshot text is the contract: a move that changes it changed what the user sees.
 */
import type { ReactNode } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

const vm = vi.hoisted(() => ({ overrides: {} as Record<string, unknown> }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  const init = (v: unknown) => (typeof v === "function" ? (v as () => unknown)() : v);
  const inert = {
    useState: (v: unknown) => [init(v), () => undefined],
    useReducer: (_r: unknown, a: unknown, i?: (x: unknown) => unknown) => [i ? i(a) : a, () => undefined],
    useEffect: () => undefined,
    useLayoutEffect: () => undefined,
    useInsertionEffect: () => undefined,
    useImperativeHandle: () => undefined,
    useMemo: (f: () => unknown) => f(),
    useCallback: (f: unknown) => f,
    useRef: (v: unknown) => ({ current: v }),
    useContext: (c: { _currentValue: unknown }) => c._currentValue,
    use: (c: { _currentValue: unknown }) => c._currentValue,
    useSyncExternalStore: (_s: unknown, get: () => unknown) => get(),
    useId: () => "id",
    useTransition: () => [false, (f: () => void) => f()],
    useDeferredValue: (v: unknown) => v,
    useEffectEvent: (f: unknown) => f,
  };
  return { ...actual, ...inert, default: { ...actual, ...inert } };
});

// Same shape as the suite-wide stub (vitest-setup.ts), with a renderer the runtime wiring can call.
vi.mock("@opentui/react", () => {
  const renderer = { addPostProcessFn: () => undefined, removePostProcessFn: () => undefined };
  return {
    useAppContext: () => ({ keyHandler: undefined }),
    useKeyboard: () => undefined,
    useRenderer: () => renderer,
    useTerminalDimensions: () => ({ width: (vm.overrides.__width as number | undefined) ?? 120, height: 40 }),
  };
});

// @opentui/core's entry imports tree-sitter .scm assets Node cannot load; the UI value-imports only these
// three (scanned over src/ and packages/agent-harness-opentui/src), none of them called during render.
vi.mock("@opentui/core", () => ({
  parseKeypress: () => undefined,
  decodePasteBytes: () => "",
  TextBufferRenderable: class TextBufferRenderable {},
}));

// src/index.ts is the CLI entry point (it parses argv and boots on load); the UI only takes two functions.
vi.mock("../../index.js", () => ({ appendCrashLog: () => undefined, setActiveEeYield: () => undefined }));

vi.mock("../use-app-logic.js", async (importOriginal) => {
  // use-app-logic.tsx resolves the default model at module load, which needs the (fixture) catalog.
  const { loadCatalog } = await import("../../models/registry.js");
  await loadCatalog();
  const actual = await importOriginal<typeof import("../use-app-logic.js")>();
  return {
    ...actual,
    useAppLogic: (props: Parameters<typeof actual.useAppLogic>[0]) => ({
      ...actual.useAppLogic(props),
      ...Object.fromEntries(Object.entries(vm.overrides).filter(([k]) => !k.startsWith("__"))),
    }),
  };
});

// The watchlist baseline is snapshot-on-lock state (an effect sets it); the inert hooks never run effects,
// so stand in a baseline taken before every debate turn landed.
vi.mock("../components/council-watchlist.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/council-watchlist.js")>();
  return {
    ...actual,
    useWatchlistBaseline: (active: boolean, state: Record<string, unknown>) =>
      active ? { state: { ...state, met: [], split: [], usd: 0, turns: 0 }, at: 0 } : null,
  };
});

const FIXED_NOW = new Date("2026-12-20T10:00:00.000Z");
// App and the stateless app-view components split out of it are flattened (their output is App's
// output); every other component is recorded as a node with its props.
const APP_VIEW_COMPONENTS = new Set<string>(["App", "ModalsLayer", "HomeScreen", "TranscriptLog", "ChatScreen"]);

interface AnyElement {
  type: unknown;
  props: Record<string, unknown>;
  key?: string | null;
}

function isElement(v: unknown): v is AnyElement {
  return !!v && typeof v === "object" && "$$typeof" in (v as object) && "props" in (v as object);
}

let theme: unknown;

function propText(v: unknown, seen: WeakSet<object>): string {
  return (
    JSON.stringify(v, (_k, val) => {
      if (typeof val === "function") return "ƒ";
      if (val === theme) return "[theme]";
      if (isElement(val)) return "[element]";
      if (val instanceof Set) return { set: [...val] };
      if (val instanceof Map) return { map: [...val.entries()] };
      if (val && typeof val === "object") {
        if (seen.has(val)) return "[seen]";
        seen.add(val);
      }
      return val;
    }) ?? "undefined"
  );
}

function componentName(type: unknown): string {
  if (typeof type === "function") return (type as { displayName?: string; name: string }).displayName || type.name;
  if (type && typeof type === "object") {
    const t = type as { type?: unknown; render?: unknown; _context?: unknown; $$typeof?: symbol };
    if (t.type) return `memo(${componentName(t.type)})`;
    if (t.render) return `forwardRef(${componentName(t.render)})`;
    if (t._context || t.$$typeof === Symbol.for("react.context")) return "Provider";
  }
  return String(type);
}

function render(node: ReactNode, depth: number, out: string[]): void {
  const pad = "  ".repeat(depth);
  if (node === null || node === undefined || typeof node === "boolean") return;
  if (typeof node === "string" || typeof node === "number") {
    out.push(`${pad}${JSON.stringify(String(node))}`);
    return;
  }
  if (Array.isArray(node)) {
    for (const n of node) render(n as ReactNode, depth, out);
    return;
  }
  if (!isElement(node)) {
    out.push(`${pad}[non-element ${typeof node}]`);
    return;
  }
  const { type, props } = node;
  if (type === Symbol.for("react.fragment")) {
    render(props.children as ReactNode, depth, out);
    return;
  }
  if (typeof type === "function" && APP_VIEW_COMPONENTS.has((type as { name: string }).name)) {
    render((type as (p: unknown) => ReactNode)(props), depth, out);
    return;
  }
  const name = typeof type === "string" ? type : componentName(type);
  const seen = new WeakSet<object>();
  const attrs: string[] = [];
  const elementProps: [string, unknown][] = [];
  for (const k of Object.keys(props).sort()) {
    if (k === "children") continue;
    const v = props[k];
    if (isElement(v) || (Array.isArray(v) && v.some(isElement))) elementProps.push([k, v]);
    else attrs.push(`${k}=${propText(v, seen)}`);
  }
  out.push(
    `${pad}<${name}${node.key != null ? ` key=${JSON.stringify(node.key)}` : ""}${attrs.length ? ` ${attrs.join(" ")}` : ""}>`,
  );
  for (const [k, v] of elementProps) {
    out.push(`${pad}  @${k}:`);
    render(v as ReactNode, depth + 2, out);
  }
  render(props.children as ReactNode, depth + 1, out);
}

function makeAgent(): Record<string, unknown> {
  const values: Record<string, unknown> = {
    getModel: () => "fixture-model",
    getProviderId: () => "fixture-provider",
    effectivePermissionMode: "safe",
    getExecutionRole: () => "orchestrator",
    hasApiKey: () => true,
    getChatEntries: () => [],
    getSandboxMode: () => "off",
    getMode: () => "agent",
    getSandboxSettings: () => ({}),
    getLastTodoSnapshot: () => null,
    getSessionTitle: () => null,
    getSessionId: () => "sess-0123456789abcdef",
    getSessionTree: () => [],
    getCwd: () => "/fixture/cwd",
  };
  return new Proxy(values, {
    get: (target, key) => {
      if (typeof key === "symbol" || key === "then") return undefined;
      if (key in target) return target[key];
      return () => undefined;
    },
  });
}

async function renderApp(overrides: Record<string, unknown>): Promise<string> {
  vm.overrides = overrides;
  const { App } = await import("../app.js");
  const out: string[] = [];
  render(
    App({
      agent: makeAgent() as never,
      startupConfig: { version: "0.0.0-test" },
      initialMessage: undefined,
      onExit: () => undefined,
      onRelaunch: () => undefined,
    } as never) as ReactNode,
    0,
    out,
  );
  return `${out.join("\n")}\n`;
}

beforeAll(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(FIXED_NOW);
  theme = (await import("../theme.js")).dark;
});

afterEach(() => {
  vm.overrides = {};
});

const T0 = FIXED_NOW.getTime();
const at = (sec: number) => new Date(T0 - sec * 1000);

const CHAT = {
  messages: [
    { type: "user", content: "Refactor the parser", timestamp: at(60) },
    { type: "assistant", content: "Reading the parser first.", timestamp: at(50) },
    { type: "user", content: "and keep the API", timestamp: at(40) },
    { type: "assistant", content: "Done: the API is unchanged.", timestamp: at(30) },
  ],
  hasMessages: true,
  sessionTitle: "Parser refactor",
};

const COUNCIL = {
  ...CHAT,
  councilMeta: {
    topic: "Should the parser keep its public API?",
    leader: "leader-model",
    panel: ["architect", "skeptic"],
    roundBudget: 3,
    roundCeiling: 4,
    researchMode: true,
    costAware: true,
    successCriteria: ["API unchanged", "Tests stay green"],
    criteriaMet: [true, false],
    stanceRows: [
      { criterion: "API unchanged", met: true, stances: { architect: "+", skeptic: "+" } },
      { criterion: "Tests stay green", met: false, stances: { architect: "+", skeptic: "-" }, split: true },
    ],
    panelLedger: [
      { role: "leader", model: "leader-model", usd: 0.1 },
      { role: "architect", model: "a-model", usd: 0.25 },
      { role: "skeptic", model: "s-model", usd: 0.15 },
    ],
  },
  councilRounds: [
    { round: 1, state: "done", criteriaTotal: 2, criteriaMet: 1, leaderDecision: "continue", turnsExpected: 2 },
    { round: 2, state: "running", criteriaTotal: 2, criteriaMet: 1, turnsExpected: 2, emergent: false },
  ],
  councilMessages: [
    { kind: "leader", speaker: { role: "leader", model: "leader-model" }, text: "Opening the debate.", round: 0 },
    {
      kind: "debate",
      speaker: { role: "architect", model: "a-model" },
      partner: { role: "skeptic", model: "s-model" },
      text: "Keep it.\nIt is stable.",
      round: 1,
    },
    {
      kind: "debate",
      speaker: { role: "skeptic", model: "s-model" },
      partner: { role: "architect", model: "a-model" },
      text: "Tests break.",
      round: 1,
    },
    { kind: "debate", speaker: { role: "architect", model: "a-model" }, text: "Round two view.", round: 2 },
  ],
  councilPhases: [
    { phaseId: "phase:round-1", label: "Round 1", state: "done", startedAt: T0 - 120_000 },
    { phaseId: "phase:round-2", label: "Round 2", state: "active", startedAt: T0 - 30_000 },
  ],
  councilStatuses: [{ statusId: "st-1", role: "architect", state: "tick", label: "Round 2", startedAt: T0 - 5000 }],
  councilInfoCards: [{ title: "Debate Plan", lines: ["two rounds"] }],
  councilConvene: { panel: ["architect", "skeptic"] },
};

describe("App render characterization", () => {
  it("renders the home screen for a fresh session", async () => {
    await expect(await renderApp({})).toMatchFileSnapshot("./__snapshots__/app-render/home.txt");
  });

  it("renders the home screen's update banner, toast and copy flash", async () => {
    const text = await renderApp({
      updateInfo: { hasUpdate: true, latestVersion: "9.9.9", latestLabel: null },
      updateOutput: "Update complete — restart",
      isUpdating: false,
      activeToast: { id: 7, level: "warn", text: "Heads up" },
      copyFlashId: 1,
    });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/home-update.txt");
  });

  it("renders a chat transcript with live stream, tools, /btw overlay, todo and jump pill", async () => {
    const text = await renderApp({
      ...CHAT,
      streamContent: "Streaming **reply**",
      isProcessing: true,
      liveTurnSourceLabel: "via remote",
      reasoningActive: true,
      streamReasoning: "a\nb\nc\nd",
      activeToolCalls: [
        {
          id: "tc1",
          function: { name: "task", arguments: JSON.stringify({ agent: "explorer", description: "Scan" }) },
        },
        { id: "tc2", function: { name: "delegate", arguments: JSON.stringify({ task: "Research" }) } },
        { id: "tc3", function: { name: "read_file", arguments: JSON.stringify({ path: "a.ts" }) } },
      ],
      compactRun: { progress: { phase: "summarize" }, startedAt: T0 - 2000 },
      btwState: { question: "what is X?", answer: "X is Y", status: "done" },
      taskListSnapshot: { items: [{ id: "1", text: "one", status: "done" }], updatedAt: T0 },
      scrollLockedAway: true,
      newSinceLock: 3,
      queuedMessages: ["next one"],
      copyFlashId: 2,
      activeToast: { id: 8, level: "info", text: "Saved" },
    });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/chat.txt");
  });

  it("renders the two-pane council surface: banner, stance matrix, rounds, scoreboard, watchlist", async () => {
    const text = await renderApp({
      ...COUNCIL,
      stanceMatrixOpen: true,
      stanceCell: { row: 1, col: 1 },
      scrollLockedAway: true,
      newSinceLock: 1,
      expandedTurns: new Set([1]),
      isProcessing: true,
    });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/council-two-pane.txt");
  });

  it("renders the council strip below 96 columns", async () => {
    const text = await renderApp({ ...COUNCIL, __width: 90 });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/council-strip.txt");
  });

  it("renders the legacy context rail with a sprint stage and sprint status strip (surface off)", async () => {
    process.env.MUONROI_COUNCIL_SURFACE = "0";
    const { statusBarStore } = await import("../../state/status-bar-store.js");
    statusBarStore.setState({
      sprint: { activeSprintNumber: 2, totalSprints: 3, completedStories: 1, totalStories: 4, overallPct: 41.5 },
    });
    try {
      const text = await renderApp({
        ...COUNCIL,
        councilPhases: [
          ...COUNCIL.councilPhases,
          {
            phaseId: "sprint:2:impl",
            kind: "sprint_stage",
            label: "Sprint 2 — Implementation",
            state: "active",
            startedAt: T0 - 41_000,
          },
        ],
        activeSubagent: { detail: "editing parser.ts" },
        scrollLockedAway: true,
      });
      await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/legacy-rail-sprint.txt");
    } finally {
      delete process.env.MUONROI_COUNCIL_SURFACE;
      statusBarStore.setState({ sprint: undefined });
    }
  });

  it("renders the collapsed debate pill and synthesis when round groups are off", async () => {
    process.env.MUONROI_ROUND_GROUPS = "0";
    try {
      const text = await renderApp({
        ...COUNCIL,
        councilTranscriptExpanded: true,
        councilMessages: [
          ...COUNCIL.councilMessages,
          { kind: "synthesis", speaker: { role: "leader", model: "leader-model" }, text: "Keep the API.", round: 2 },
        ],
        councilPlaceholders: new Map([
          ["ph1", { role: "skeptic", side: "right", color: "#888888", variant: "thinking", detail: "…" }],
        ]),
      });
      await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/council-pill.txt");
    } finally {
      delete process.env.MUONROI_ROUND_GROUPS;
    }
  });

  it("renders the inline recovery, plan and approval cards at the end of the transcript", async () => {
    const text = await renderApp({
      ...CHAT,
      activeHaltCard: {
        type: "halt",
        reason: "no_recipe",
        detail: "d",
        recovery_options: [{ id: "init_new", label: "Init", description: "x" }],
      },
      haltSelectedIndex: 0,
      initNewForm: { step: "stack" },
      pointToExistingForm: { step: "path" },
      councilProgress: { status: "error", specPath: "spec.md", hasContent: false, error: "boom" },
      pendingCouncilQuestion: { questionId: "q1", question: "Pick", options: [], isRequired: true },
      councilCardState: { selected: 0 },
      showPlanPanel: true,
      planQuestions: [{ id: "p1", question: "Which?" }],
      pendingPaymentApproval: { url: "read_file", selected: 0 },
      modalKeyboardOwner: "askcard",
    });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/inline-cards.txt");
  });

  it("renders every overlay modal it owns (set A)", async () => {
    const text = await renderApp({
      ...CHAT,
      showApiKeyModal: true,
      apiKeyError: "bad key",
      showUpdateModal: true,
      updateInfo: { hasUpdate: true, latestVersion: "9.9.9", latestLabel: "v9.9.9" },
      needsKeyQueue: [{ serverId: "srv", label: "Server", envVar: "SRV_KEY", missing: ["SRV_KEY"] }],
      showMcpEditor: true,
      editingMcpId: "srv",
      showScheduleModal: true,
      showJobsModal: true,
      showAgentsEditor: true,
      editingSubagent: { name: "explorer" },
      showModelPicker: true,
      showSessionPicker: true,
      showWalletPicker: true,
      showSandboxPicker: true,
      showConnectModal: true,
      showTelegramTokenModal: true,
      showTelegramPairModal: true,
      pendingPaymentApproval: { workerApproval: { id: "w1" }, selected: 1 },
      modalKeyboardOwner: "model-picker",
    });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/modals-a.txt");
  });

  it("renders the EE connect card, MCP browser and sub-agent browser (set B)", async () => {
    const text = await renderApp({ ...CHAT, eeConnectVisible: true, showMcpModal: true, showAgentsModal: true });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/modals-b.txt");
  });

  it("renders the LSP setup card (set C)", async () => {
    const text = await renderApp({ ...CHAT, lspSetupVisible: true, lspSetupSelected: new Set(["ts"]) });
    await expect(text).toMatchFileSnapshot("./__snapshots__/app-render/modals-c.txt");
  });
});
