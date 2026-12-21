/** Render the Angular client files for a new project. */

export function angularClientPackageJson(projectName: string): string {
  return JSON.stringify(
    {
      name: `${projectName}-client`,
      version: "0.1.0",
      private: true,
      scripts: {
        dev: "ng serve",
        build: "ng build",
        test: "ng test --watch=false",
      },
      dependencies: {
        "@angular/core": "^18.0.0",
        "@angular/common": "^18.0.0",
        "@angular/platform-browser": "^18.0.0",
        "@muonroi/agent-harness-angular": "^0.1.0",
      },
      devDependencies: {
        "@angular/cli": "^18.0.0",
        "@angular/compiler-cli": "^18.0.0",
        typescript: "^5.4.0",
      },
    },
    null,
    2,
  );
}

export function angularMainTs(): string {
  return `import { bootstrapApplication } from "@angular/platform-browser";
import { ErrorHandler } from "@angular/core";
import { provideHttpClient } from "@angular/common/http";
import { AppComponent } } ${"from"} "./app/app.component";
${"import"} { AppErrorHandler } ${"from"} "./app/error-handler";
${"import"} "./styles.css";

bootstrapApplication(AppComponent, {
  providers: [
    provideHttpClient(),
    { provide: ErrorHandler, useClass: AppErrorHandler },
  ],
}).catch((err) => console.error(err));
`;
}

export function angularAppComponentTs(projectName: string): string {
  return `import { Component } from "@angular/core";
import { SemanticDirective } from "@muonroi/agent-harness-angular";

@Component({
  selector: "app-root",
  standalone: true,
  imports: [SemanticDirective],
  template: \`
    <div muonroiSemantic id="root" role="region" name="App root">
      <!-- Your application components go here -->
      <h1>Hello from ${projectName}</h1>
    </div>
  \`,
})
export class AppComponent {}
`;
}

export function angularTsConfig(): string {
  return JSON.stringify(
    {
      compilerOptions: {
        target: "ES2022",
        module: "ES2022",
        lib: ["ES2022", "dom"],
        strict: true,
        noImplicitOverride: true,
        noPropertyAccessFromIndexSignature: true,
        noImplicitReturns: true,
        noFallthroughCasesInSwitch: true,
        experimentalDecorators: true,
        emitDecoratorMetadata: false,
        moduleResolution: "bundler",
      },
    },
    null,
    2,
  );
}

export function angularEnvironmentTs(): string {
  return `/**
 * Build-time environment config. Angular CLI swaps this file with
 * \`environment.prod.ts\` when building for production via fileReplacements
 * in angular.json. Never hardcode API URLs in components — import this.
 */
export const environment = {
  production: false,
  apiBase: "http://localhost:5000",
};
`;
}

export function angularEnvironmentProdTs(): string {
  return `export const environment = {
  production: true,
  // Replaced at build time; set via your deploy pipeline.
  apiBase: "",
};
`;
}

export function angularApiServiceTs(): string {
  return `import { Injectable, inject } from "@angular/core";
import { HttpClient, HttpErrorResponse, HttpHeaders } from "@angular/common/http";
import { Observable, catchError, throwError } from "rxjs";
${"import"} { environment } ${"from"} "../environments/environment";

/**
 * Typed HTTP client wrapper. Reads API base from environment.apiBase.
 * Components must call methods on this service, never inject HttpClient
 * directly, so URL configuration stays centralized.
 */
export class ApiError extends Error {
  constructor(public readonly status: number, public readonly body: unknown, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

@Injectable({ providedIn: "root" })
export class ApiService {
  private readonly http = inject(HttpClient);

  private headers(): HttpHeaders {
    let h = new HttpHeaders({ "Content-Type": "application/json" });
    const token =
      typeof localStorage !== "undefined" ? localStorage.getItem("access_token") : null;
    if (token) h = h.set("Authorization", \`Bearer \${token}\`);
    return h;
  }

  private wrap<T>(obs: Observable<T>): Observable<T> {
    return obs.pipe(
      catchError((err: HttpErrorResponse) =>
        throwError(() => new ApiError(err.status, err.error, err.message)),
      ),
    );
  }

  get<T>(path: string): Observable<T> {
    return this.wrap(this.http.get<T>(\`\${environment.apiBase}\${path}\`, { headers: this.headers() }));
  }

  post<T>(path: string, body: unknown): Observable<T> {
    return this.wrap(
      this.http.post<T>(\`\${environment.apiBase}\${path}\`, body, { headers: this.headers() }),
    );
  }

  put<T>(path: string, body: unknown): Observable<T> {
    return this.wrap(
      this.http.put<T>(\`\${environment.apiBase}\${path}\`, body, { headers: this.headers() }),
    );
  }

  delete<T>(path: string): Observable<T> {
    return this.wrap(
      this.http.delete<T>(\`\${environment.apiBase}\${path}\`, { headers: this.headers() }),
    );
  }
}
`;
}

export function angularErrorHandlerTs(): string {
  return `import { ErrorHandler, Injectable } from "@angular/core";

/**
 * Root error handler. Replace the console sink with your telemetry
 * provider in prod. Angular wires this via providers: [{ provide:
 * ErrorHandler, useClass: AppErrorHandler }].
 */
@Injectable({ providedIn: "root" })
export class AppErrorHandler implements ErrorHandler {
  handleError(error: unknown): void {
    console.error("[AppErrorHandler]", error);
  }
}
`;
}

export function angularStylesCss(): string {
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
html, body { height: 100%; margin: 0; }
body {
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

export function angularGitignore(): string {
  return `node_modules/
dist/
.angular/
.env
.env.local
*.log
coverage/
`;
}

export function angularReadme(projectName: string): string {
  return `# ${projectName} — client

Angular (standalone components) + agent harness via \`@muonroi/agent-harness-angular\`.

## Setup

\`\`\`bash
bun install
bun run dev
\`\`\`

Edit \`src/environments/environment.ts\` to point \`apiBase\` at your backend.

## Layout

- \`src/api/\`          — \`ApiService\` (typed HTTP) + DTO types
- \`src/environments/\` — env config (dev + prod). \`apiBase\` is the only URL knob.
- \`src/app/\`          — components. Do NOT remove \`muonroiSemantic\` attributes.

## Conventions

- Every async view has loading / empty / error states.
- API URLs come from \`environment.apiBase\`. Never hardcode.
- Wrap user-visible regions with \`[muonroiSemantic]\` so harness specs can target them.
- AppErrorHandler is wired via providers — extend it instead of console.error.
`;
}

export function angularApiTypes(): string {
  return `/**
 * API request/response DTOs. Mirror server-side contracts here so the
 * compiler catches contract drift early.
 */
export interface Envelope<T> {
  result: T;
  error?: string | null;
}
export {};
`;
}
