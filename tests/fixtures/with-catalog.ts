// Run CI-only checks without access to the operator's private catalog credential.
import setup from "./catalog-server";

const teardown = await setup();
try {
  const child = Bun.spawn([process.execPath, ...process.argv.slice(2)], {
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await child.exited;
} finally {
  await teardown();
}
