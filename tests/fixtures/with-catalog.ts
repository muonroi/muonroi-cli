// Run CI-only checks without access to the operator's private catalog credential.
import setup from "./catalog-server";

const teardown = await setup();
try {
  const child = Bun.spawn([process.execPath, ...process.argv.slice(2)], {
    // Bun's default child environment can predate setup()'s loopback URL and key.
    env: { ...process.env },
    stdin: "ignore",
    stdout: "inherit",
    stderr: "inherit",
  });
  process.exitCode = await child.exited;
} finally {
  await teardown();
}
