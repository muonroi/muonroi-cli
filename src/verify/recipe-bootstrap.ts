/** Choose setup commands for detected project ecosystems. */
import type { VerifyAppKind } from "./recipes.js";

export function defaultShellInit(): string[] {
  return ["export DEBIAN_FRONTEND=noninteractive"];
}

const NODE_WEB_APP_KINDS = new Set<VerifyAppKind>(["nextjs", "vite", "astro", "sveltekit", "remix", "cra"]);

export function getNodeWebShellInitCommands(packageManager: string | null, appKind: VerifyAppKind): string[] {
  const commands = [...defaultShellInit()];
  if (!NODE_WEB_APP_KINDS.has(appKind)) {
    return commands;
  }
  if (packageManager === "bun") {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable, not JS template
    commands.push('export BUN_INSTALL="${HOME}/.bun"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable, not JS template
    commands.push('export PATH="${BUN_INSTALL}/bin:$PATH"');
  }
  return commands;
}

export function getNodeWebBootstrapCommands(packageManager: string | null, appKind: VerifyAppKind): string[] {
  if (!NODE_WEB_APP_KINDS.has(appKind)) {
    return [];
  }
  const commands = [
    "apt-get update && apt-get install -y curl unzip ca-certificates git python3 make g++ pkg-config nodejs npm",
  ];
  if (packageManager === "bun") {
    commands.push("curl -fsSL https://bun.sh/install | bash");
  }
  return commands;
}

const NODE_ECOSYSTEMS = new Set(["node", "nodejs", "npm", "bun", "yarn", "pnpm"]);
const PYTHON_ECOSYSTEMS = new Set(["python", "django", "fastapi"]);
const GO_ECOSYSTEMS = new Set(["go", "golang"]);
const RUST_ECOSYSTEMS = new Set(["rust", "cargo"]);

/**
 * The sandbox provisioning an ecosystem label implies.
 *
 * Lives here, beside the detectors, rather than in `src/verify/entrypoint.ts`
 * where it started: `composeRecipe` needs it so a polyglot repo's SECOND stack
 * gets a toolchain too. `ensureBootstrapCommands` returns early once a recipe
 * carries any bootstrap command at all (to preserve a model- or
 * manifest-supplied one), and a composed recipe already carries the primary
 * stack's — so by the time it ran, the sibling stack's toolchain could no longer
 * be added. Measured on the qa-platform shape: bootstrap was the single node apt
 * line, which installs `python3` but neither `python3-pip` nor `python3-venv`,
 * so the recipe's own `cd backend && python -m pip install pytest` had nothing
 * to run with.
 */
export function inferBootstrapFromEcosystem(
  ecosystem: string,
  packageManager: string | null,
): { bootstrap: string[]; shellInit: string[] } {
  const eco = ecosystem.toLowerCase();

  if (
    NODE_ECOSYSTEMS.has(eco) ||
    eco.includes("node") ||
    eco.includes("next") ||
    eco.includes("react") ||
    eco.includes("vite")
  ) {
    const bootstrap = [
      "apt-get update && apt-get install -y curl unzip ca-certificates git python3 make g++ pkg-config nodejs npm",
    ];
    const shellInit = [...defaultShellInit()];
    if (packageManager === "bun") {
      bootstrap.push("curl -fsSL https://bun.sh/install | bash");
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable, not JS template
      shellInit.push('export BUN_INSTALL="${HOME}/.bun"');
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable, not JS template
      shellInit.push('export PATH="${BUN_INSTALL}/bin:$PATH"');
    }
    return { bootstrap, shellInit };
  }

  if (PYTHON_ECOSYSTEMS.has(eco) || eco.includes("python") || eco.includes("django") || eco.includes("flask")) {
    return {
      bootstrap: ["apt-get update && apt-get install -y python3 python3-pip python3-venv ca-certificates git"],
      shellInit: defaultShellInit(),
    };
  }

  if (GO_ECOSYSTEMS.has(eco) || eco.includes("go")) {
    return {
      bootstrap: ["apt-get update && apt-get install -y golang ca-certificates git"],
      shellInit: defaultShellInit(),
    };
  }

  if (RUST_ECOSYSTEMS.has(eco) || eco.includes("rust")) {
    return {
      bootstrap: [
        "apt-get update && apt-get install -y curl ca-certificates git build-essential && curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs | sh -s -- -y",
      ],
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable, not JS template
      shellInit: [...defaultShellInit(), 'export PATH="${HOME}/.cargo/bin:$PATH"'],
    };
  }

  return { bootstrap: [], shellInit: [] };
}
