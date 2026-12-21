import { readdirSync } from "node:fs";
import { join } from "node:path";
import { muonroiHome } from "../utils/muonroi-home.js";

export const extensionId = "ohfcmmjaebalgojmmadcjceinbigkdih";
export const hostName = "com.muonroi.browser";
export const lifetime = 15 * 60_000;
export const requestTimeout = 90_000;
export const root = () => join(muonroiHome(), "browser");
export const endpoints = () => join(root(), "connections");
export const descriptorPath = (key: string, expiry: number) => join(endpoints(), `${key}-${expiry}.active`);
export const address = (key: string) =>
  process.platform === "win32" ? `\\\\.\\pipe\\muonroi-browser-${key}` : join(endpoints(), `${key}.sock`);

export function targets(now = Date.now()) {
  return readdirSync(endpoints()).flatMap((name) => {
    const match = /^([a-f0-9]{48})-(\d{13})\.active$/.exec(name);
    if (!match || Number(match[2]) <= now) return [];
    return [{ target: match[1].slice(0, 12), key: match[1], expiry: Number(match[2]) }];
  });
}

export const actions = ["snapshot", "click", "fill", "select", "press", "scroll", "wait", "navigate"] as const;
export type Action = (typeof actions)[number];
export interface Request {
  action: Action;
  ref?: string;
  text?: string;
  direction?: "up" | "down";
  url?: string;
}
export interface Actor {
  session: string;
  model: string;
  provider: string;
  role: "orchestrator" | "worker";
  instance: string;
}
export function operation(input: Record<string, unknown>): Request {
  const action = input.action as Action;
  if (!actions.includes(action)) throw new Error("Unsupported browser action.");
  if (action === "snapshot") return { action };
  if (action === "scroll" && (input.direction === "up" || input.direction === "down"))
    return { action, direction: input.direction };
  if (action === "navigate" && typeof input.url === "string" && input.url.length <= 2048) {
    const url = new URL(input.url);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash)
      return { action, url: url.href };
  }
  const text = input.text;
  if (action === "wait" && typeof text === "string" && text.trim() && text.length <= 200) return { action, text };
  const ref = input.ref;
  if (typeof ref === "string" && /^[a-f0-9]{16}-\d{1,3}$/.test(ref)) {
    if (action === "click" || action === "press") return { action, ref };
    if ((action === "fill" || action === "select") && typeof text === "string" && text.length <= 2000)
      return { action, ref, text };
  }
  throw new Error("Invalid browser arguments. Use a fresh snapshot and the required fields.");
}

export function checkActor(actor: Actor) {
  if (
    !actor ||
    !["orchestrator", "worker"].includes(actor.role) ||
    ![actor.session, actor.model, actor.provider, actor.instance].every(
      (s) => typeof s === "string" && s.length > 0 && s.length <= 160 && !/[\p{Cc}\p{Cf}]/u.test(s),
    )
  ) {
    throw new Error("Invalid browser session.");
  }
  const { session, model, provider, role, instance } = actor;
  return { session, model, provider, role, instance };
}
