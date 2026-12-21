/** Render the React client files for a new project. */

export function reactClientPackageJson(projectName: string): string {
  return JSON.stringify(
    {
      name: `${projectName}-client`,
      version: "0.1.0",
      private: true,
      scripts: {
        dev: "vite",
        build: "vite build",
        test: "vitest run",
      },
      dependencies: {
        react: "^18.3.0",
        "react-dom": "^18.3.0",
        "@muonroi/agent-harness-react": "^0.1.0",
      },
      devDependencies: {
        "@types/react": "^18.3.0",
        "@types/react-dom": "^18.3.0",
        "@vitejs/plugin-react": "^4.3.0",
        vite: "^5.4.0",
        vitest: "^2.0.0",
      },
    },
    null,
    2,
  );
}

export function reactViteConfig(): string {
  return `import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  define: {
    __MUONROI_HARNESS__: JSON.stringify(process.env.NODE_ENV !== "production"),
  },
});
`;
}

export function reactIndexHtml(projectName: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>${projectName}</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.tsx"></script>
  </body>
</html>
`;
}

export function reactMainTsx(): string {
  return `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { SemanticProvider, Semantic } from "@muonroi/agent-harness-react";
import { createSemanticRegistry } from "@muonroi/agent-harness-core/registry";
import { ErrorBoundary } ${"from"} "./components/ErrorBoundary";
${"import"} "./styles/app.css";

const registry = createSemanticRegistry();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SemanticProvider registry={registry}>
      <ErrorBoundary>
        <Semantic id="root" role="region" name="App root">
          {/* Your application components go here */}
          <h1>Hello from ${"{projectName}"}</h1>
        </Semantic>
      </ErrorBoundary>
    </SemanticProvider>
  </StrictMode>,
);
`;
}

export function reactTsConfig(): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        useDefineForClassFields: true,
        lib: ["ES2022", "DOM", "DOM.Iterable"],
        module: "ESNext",
        skipLibCheck: true,
        moduleResolution: "bundler",
        allowImportingTsExtensions: true,
        resolveJsonModule: true,
        isolatedModules: true,
        noEmit: true,
        jsx: "react-jsx",
        strict: true,
        noUnusedLocals: true,
        noUnusedParameters: true,
        noFallthroughCasesInSwitch: true,
        types: ["vite/client"],
      },
      include: ["src"],
    },
    null,
    2,
  );
}

export function reactEnvExample(): string {
  return `# Copy to .env.local and edit. NEVER commit .env.local.
VITE_API_BASE=http://localhost:5000
`;
}

export function reactGitignore(): string {
  return `node_modules/
dist/
.env
.env.local
.env.*.local
*.log
.vite/
coverage/
`;
}

export function reactReadme(projectName: string): string {
  return `# ${projectName} — client

React + Vite + TypeScript (strict) frontend wired to the agent harness via
\`@muonroi/agent-harness-react\`.

## Setup

\`\`\`bash
bun install
cp .env.example .env.local   # then edit VITE_API_BASE
bun run dev
\`\`\`

## Layout

- \`src/api/\`        — typed HTTP client + DTO types (mirror server contracts)
- \`src/components/\` — reusable UI (ErrorBoundary, Toast)
- \`src/styles/\`     — tokens + global reset
- \`src/main.tsx\`    — bootstrap (do NOT remove SemanticProvider)

## Conventions

- Every async view has loading / empty / error states.
- No inline \`style={{...}}\` — use CSS modules or tokens from \`styles/app.css\`.
- API base lives in \`import.meta.env.VITE_API_BASE\`. Never hardcode URLs.
- Wrap user-visible regions with \`<Semantic id role name>\` so harness specs can target them.
`;
}

export function reactApiClient(): string {
  return `/**
 * Typed HTTP client. Reads API base from \`VITE_API_BASE\` env var.
 * Never hardcode URLs in components — import this client.
 */

const API_BASE: string = import.meta.env.VITE_API_BASE ?? "";

if (!API_BASE) {
  // Surfaces during dev if VITE_API_BASE is missing from .env.local.
  console.warn("[api] VITE_API_BASE is empty — set it in .env.local");
}

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly body: unknown, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  signal?: AbortSignal;
  token?: string | null;
}

export async function apiFetch<T>(path: string, opts: RequestOptions = {}): Promise<T> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const token = opts.token ?? (typeof localStorage !== "undefined" ? localStorage.getItem("access_token") : null);
  if (token) headers.Authorization = \`Bearer \${token}\`;

  const res = await fetch(\`\${API_BASE}\${path}\`, {
    method: opts.method ?? "GET",
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
    signal: opts.signal,
  });

  let body: unknown = null;
  const text = await res.text();
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
  }

  if (!res.ok) {
    throw new ApiError(res.status, body, \`HTTP \${res.status} on \${opts.method ?? "GET"} \${path}\`);
  }
  return body as T;
}
`;
}

export function reactApiTypes(): string {
  return `/**
 * API request/response DTOs. Mirror server-side contracts here so the
 * compiler catches contract drift early. Replace the placeholder once
 * you generate domain types.
 */
export interface Envelope<T> {
  result: T;
  error?: string | null;
}

// EXAMPLE — delete or replace with your real DTOs.
// export interface TodoDto {
//   id: string;
//   title: string;
//   isCompleted: boolean;
//   createdAt: string;
// }
export {};
`;
}

export function reactErrorBoundary(): string {
  return `import { Component, type ErrorInfo, type ReactNode } from "react";

interface Props {
  children: ReactNode;
  fallback?: (error: Error) => ReactNode;
}

interface State {
  error: Error | null;
}

/**
 * Root-level error boundary. Catches uncaught render/effect errors and
 * shows a fallback instead of an unmounted blank page. Logs to console
 * for dev; replace the logger with your telemetry sink in prod.
 */
export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[ErrorBoundary]", error, info);
  }

  render(): ReactNode {
    if (this.state.error) {
      if (this.props.fallback) return this.props.fallback(this.state.error);
      return (
        <div role="alert" style={{ padding: "1rem", color: "var(--color-error, #b91c1c)" }}>
          <h2>Something went wrong</h2>
          <pre style={{ whiteSpace: "pre-wrap" }}>{this.state.error.message}</pre>
        </div>
      );
    }
    return this.props.children;
  }
}
`;
}

export function reactAppCss(): string {
  return `:root {
  --color-bg: #ffffff;
  --color-fg: #111827;
  --color-muted: #6b7280;
  --color-primary: #2563eb;
  --color-primary-hover: #1d4ed8;
  --color-border: #e5e7eb;
  --color-error: #b91c1c;
  --color-success: #15803d;
  --space-1: 0.25rem;
  --space-2: 0.5rem;
  --space-3: 0.75rem;
  --space-4: 1rem;
  --space-6: 1.5rem;
  --space-8: 2rem;
  --radius: 0.5rem;
  --font-stack: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
}

@media (prefers-color-scheme: dark) {
  :root {
    --color-bg: #0b1220;
    --color-fg: #f3f4f6;
    --color-muted: #9ca3af;
    --color-border: #1f2937;
  }
}

* { box-sizing: border-box; }
html, body, #root { height: 100%; }
body {
  margin: 0;
  background: var(--color-bg);
  color: var(--color-fg);
  font-family: var(--font-stack);
  line-height: 1.5;
}
button { font: inherit; cursor: pointer; }
input, textarea, select { font: inherit; }
a { color: var(--color-primary); }
`;
}
