/**
 * The CLI's package identity (version + description), inlined at build time.
 */
// Version is generated at build time by scripts/sync-version.cjs from
// package.json. Inlining as a constant avoids three failure modes:
//   - Node ESM rejecting `import pkg from "../package.json"` without assertion
//   - bun --compile virtual fs not resolving readFileSync paths
//   - Stripping package.json from published files list
import { PACKAGE_DESCRIPTION, PACKAGE_VERSION } from "../../generated/version.js";

export const packageJson = { version: PACKAGE_VERSION, description: PACKAGE_DESCRIPTION };
