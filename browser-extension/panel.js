import { createGrants, isRead, owner } from "./grants.js";

const $ = (id) => document.getElementById(id);
const tabId = Number(location.hash.slice(1));
const grants = createGrants();
let origin,
  port,
  active,
  expiry,
  timer,
  ended = false;
function cancel() {
  const job = active;
  active = null;
  job?.answer?.(false);
  $("request").hidden = true;
  $("idle").hidden = false;
}
function stop(reason) {
  if (ended) return;
  ended = true;
  cancel();
  grants.clear();
  clearTimeout(timer);
  port?.disconnect();
  $("status").textContent = "Stopped";
  $("connection").textContent = reason;
  $("last").textContent = "";
  $("idle").hidden = true;
  $("stop").textContent = "Close";
}
$("stop").onclick = () => {
  if (ended) window.close();
  else stop("Access revoked. Click the toolbar icon to reconnect.");
};
window.addEventListener("pagehide", () => stop("Closed."));
chrome.tabs.onRemoved.addListener((id) => {
  if (id === tabId) stop("Tab closed.");
});
chrome.tabs.onUpdated.addListener((id, change) => {
  if (id !== tabId) return;
  if (change.url && new URL(change.url).origin !== origin) {
    stop("Site changed. Reconnect from the new tab.");
    return;
  }
  if (change.status === "loading" || change.url) {
    grants.clear();
    if (active?.answer) active.answer(false);
  }
});
function check(job) {
  if (ended || active !== job || Date.now() >= expiry || Date.now() > job.until)
    throw new Error("Request expired or cancelled.");
}
function approve(job, preview) {
  check(job);
  const { actor, request } = job;
  $("agent").textContent = [`${actor.role} · ${actor.session}`, `${actor.provider} / ${actor.model}`].join("\n");
  const read = isRead(request);
  const grant = read && actor.role === "orchestrator";
  $("action").textContent = grant ? "Allow reading this document?" : `Allow ${request.action} once?`;
  $("detail").textContent =
    [preview, request.text === undefined ? "" : JSON.stringify(request.text), request.direction]
      .filter(Boolean)
      .join("\n") || "Read visible text and controls.";
  $("notice").textContent = read
    ? "Page content may enter model context and session history."
    : "This can modify or send data. Check the site and all inputs first.";
  $("allow").textContent = grant ? "Allow reading" : "Allow once";
  $("request").hidden = false;
  $("idle").hidden = true;
  chrome.windows
    .update(chrome.windows.WINDOW_ID_CURRENT, { focused: true })
    .catch((err) => console.warn("[browser] focus failed", err.message));
  return new Promise((resolve) => {
    job.answer = resolve;
    $("allow").onclick = () => resolve(true);
    $("deny").onclick = () => resolve(false);
  });
}

async function execute(job, phase) {
  check(job);
  const [response] = await chrome.scripting.executeScript({
    target: { tabId, documentIds: [job.documentId] },
    func: (request, stage, expectedOrigin) => {
      try {
        return { ok: true, result: globalThis.muonroiPage(request, stage, expectedOrigin) };
      } catch (err) {
        console.warn("[browser] page operation failed", err.message);
        return { ok: false, error: err.message };
      }
    },
    args: [job.request, phase, origin],
  });
  if (!response?.result?.ok) throw new Error(response?.result?.error || "Document unavailable. Take a new snapshot.");
  return response.result.result;
}
async function perform(job) {
  const { actor, request } = job;
  const [injected] = await chrome.scripting.executeScript({ target: { tabId }, files: ["page.js"] });
  if (!injected?.documentId) throw new Error("Document unavailable.");
  job.documentId = injected.documentId;
  const identity = owner(actor, job.documentId);
  const prompt = grants.needsApproval(identity, actor.role, request);
  const preview = isRead(request) ? "" : await execute(job, "preview");
  if (prompt && !(await approve(job, preview))) throw new Error("User denied or document changed.");
  job.answer = null;
  $("request").hidden = true;
  $("idle").hidden = false;
  if (request.action === "wait") {
    const end = Date.now() + 10000;
    while (!(await execute(job, "run"))) {
      if (Date.now() > end) throw new Error("Text not found in the visible snapshot.");
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    return "Text found.";
  }
  const output = await execute(job, "run");
  check(job);
  grants.complete(identity, actor.role, request);
  return output;
}
function reply(job, body) {
  if (ended || active !== job) return;
  cancel();
  $("last").textContent = body.ok ? `Completed ${job.request.action}.` : body.error;
  port.postMessage({ id: job.id, ...body });
}
async function onMessage(msg) {
  if (ended) return;
  if (msg.kind === "ready") {
    expiry = msg.expiry;
    $("status").textContent = "Connected";
    $("connection").textContent = `Target ${msg.target} · Ends ${new Date(expiry).toLocaleTimeString()}`;
    timer = setTimeout(() => stop("Grant expired."), Math.max(0, expiry - Date.now()));
    return;
  }
  if (msg.kind === "cancel") {
    if (active?.id === msg.id) cancel();
    return;
  }
  if (msg.kind !== "request" || active || !expiry) return;
  const job = { ...msg, until: Date.now() + 85000 };
  active = job;
  const limit = setTimeout(() => reply(job, { ok: false, error: "Request timed out." }), 85000);
  try {
    const output = await perform(job);
    reply(job, { ok: true, output });
  } catch (err) {
    console.warn("[browser] request stopped", err.message);
    reply(job, { ok: false, error: err.message });
  } finally {
    clearTimeout(limit);
  }
}
async function start() {
  const tab = await chrome.tabs.get(tabId);
  if (tab.incognito || !/^https?:\/\//.test(tab.url || "")) throw new Error("Select a regular web page.");
  origin = new URL(tab.url).origin;
  $("site").textContent = origin;
  port = chrome.runtime.connectNative("com.muonroi.browser");
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    const message = chrome.runtime.lastError?.message;
    port = null;
    stop(message ? `Run mu browser install, then reconnect. ${message}` : "Native host disconnected.");
  });
}
start().catch((err) => {
  console.error("[browser] connect failed", err.message);
  stop("Cannot connect. Select the tab and run mu browser install.");
});
