import { readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { decoder, frame } from "./framing.js";
import { type Actor, address, descriptorPath, type Request, requestTimeout } from "./protocol.js";

export function runBrowser(
  { key, expiry }: { key: string; expiry: number },
  actor: Actor,
  request: Request,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("Browser action cancelled."));
      return;
    }
    let token: string;
    try {
      token = readFileSync(descriptorPath(key, expiry), "utf8");
    } catch (err) {
      console.warn("[browser] reading tab grant failed", (err as NodeJS.ErrnoException).code);
      reject(new Error("Browser grant expired. Reconnect from the extension."));
      return;
    }
    const payload = frame({ actor, request, token });
    const socket = createConnection(address(key));
    let done = false;
    const finish = (error?: string, output?: string) => {
      if (done) return;
      done = true;
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      socket.destroy();
      if (error) reject(new Error(error));
      else resolve(output ?? "");
    };
    const abort = () => finish("Browser action cancelled.");
    const timer = setTimeout(() => finish("Browser request timed out. Check the tab before retrying."), requestTimeout);
    signal?.addEventListener("abort", abort, { once: true });
    socket.once("connect", () => socket.write(payload));
    socket.on("error", () => finish("Browser disconnected. Reconnect from the extension."));
    socket.once("close", () => finish("Browser connection ended. Check the tab before retrying."));
    socket.on(
      "data",
      decoder(
        (value) => {
          const reply = value as { ok: boolean; error?: string; output?: string };
          if (reply.ok === true && typeof reply.output === "string") finish(undefined, reply.output.slice(0, 16000));
          else finish(String(reply.error || "Request denied.").slice(0, 250));
        },
        () => finish("Invalid response from browser."),
      ),
    );
  });
}
