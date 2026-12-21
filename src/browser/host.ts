/** Dedicated native messaging entry. Stdout is exclusively Chrome-framed JSON. */
import { randomBytes, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { createServer, type Socket } from "node:net";

import { decoder, frame } from "./framing.js";
import {
  type Actor,
  address,
  checkActor,
  descriptorPath,
  endpoints,
  extensionId,
  lifetime,
  operation,
  requestTimeout,
} from "./protocol.js";

if (process.argv[2] !== `chrome-extension://${extensionId}/`) {
  console.error("[browser-host] Unexpected extension origin.");
  process.exit(1);
}
const key = randomBytes(24).toString("hex");
const expiry = Date.now() + lifetime;
const descriptor = descriptorPath(key, expiry);
const token = randomBytes(32).toString("hex");
const pipe = address(key);
const send = (message: unknown) => process.stdout.write(frame(message));
let pending: { socket: Socket; id: string } | undefined;
const clients = new Set<Socket>();

function release(socket: Socket) {
  clients.delete(socket);
  if (pending?.socket === socket) {
    const { id } = pending;
    pending = undefined;
    send({ kind: "cancel", id });
  }
}

function receive(socket: Socket, value: unknown) {
  const data = value as { actor: Actor; request: Record<string, unknown>; token: string };
  if (data?.token !== token) {
    socket.destroy();
    return;
  }
  if (pending || Date.now() >= expiry) {
    socket.end(frame({ ok: false, error: "Tab busy or expired. Retry after the current action." }));
    return;
  }

  const actor = checkActor(data.actor);
  const request = operation(data.request);
  const id = randomUUID();
  pending = { id, socket };
  send({ kind: "request", id, actor, request });
}

const server = createServer((socket) => {
  clients.add(socket);
  socket.setTimeout(requestTimeout, () => socket.destroy());
  socket.on("error", (err) => console.error("[browser-host] local request failed", err.message));
  socket.on("close", () => release(socket));
  socket.on("end", () => release(socket));
  let received = false;
  socket.on(
    "data",
    decoder(
      (data) => {
        if (received) {
          socket.destroy();
          return;
        }
        received = true;
        receive(socket, data);
      },
      () => socket.destroy(),
    ),
  );
});
server.maxConnections = 8;
function finish(error?: unknown) {
  if (error) console.error("[browser-host] disconnected", String(error));
  for (const socket of clients) socket.destroy();
  server.close();
  if (existsSync(descriptor)) unlinkSync(descriptor);
  process.exit(error ? 1 : 0);
}
mkdirSync(endpoints(), { recursive: true, mode: 0o700 });
if (process.platform !== "win32") chmodSync(endpoints(), 0o700);
server.on("error", finish);
process.stdin.on("end", () => finish());
process.stdin.on("error", finish);
process.stdout.on("error", finish);
process.on("SIGTERM", () => finish());
process.stdin.on(
  "data",
  decoder((data) => {
    const reply = data as { id: string; ok: boolean; output?: string; error?: string };
    if (!pending || pending.id !== reply.id) return;
    const { socket } = pending;
    pending = undefined;
    const response =
      reply.ok === true && typeof reply.output === "string"
        ? { ok: true, output: reply.output.slice(0, 16000) }
        : { ok: false, error: String(reply.error || "Action refused.").slice(0, 250) };
    socket.end(frame(response));
  }, finish),
);
server.listen(pipe, () => {
  writeFileSync(descriptor, token, { mode: 0o600, flag: "wx" });
  send({ kind: "ready", target: key.slice(0, 12), expiry });
});
setTimeout(() => finish(), lifetime);
