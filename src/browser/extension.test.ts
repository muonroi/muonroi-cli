import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

// Reuse the repo's existing DOM fixture without adding a runtime dependency.
const { JSDOM } = createRequire(resolve("packages/agent-harness-angular/package.json"))("jsdom");
const pageScript = readFileSync("browser-extension/page.js", "utf8");
const html =
  '<h1>Reports</h1><p>api_key=TOPSECRET</p><button>Preview</button><input type=password value="private"><input aria-label="Search" value="secret-entry"><input name="otp"><textarea>private-notes</textarea><select><option>One</option><option>Two</option></select><button disabled>Buy</button><a href="javascript:alert(0)">bad</a>';
function fixture() {
  const { window } = new JSDOM(html, { url: "https://fixture.example/path?key=secret", runScripts: "outside-only" });
  window.Element.prototype.getClientRects = () => [{}];
  Object.defineProperty(window.HTMLElement.prototype, "innerText", {
    get() {
      return this.textContent;
    },
  });
  window.eval(pageScript);
  const run = (action: string, fields = {}, phase = "run") =>
    window.muonroiPage({ action, ...fields }, phase, window.location.origin);
  const snapshot = () => JSON.parse(run("snapshot"));
  return { window, run, snapshot, document: window.document };
}
describe("isolated page adapter", () => {
  it("drives the shipped panel through a simulated Chrome port, confirmation, cancellation and stop", async () => {
    const fixturePage = fixture();
    const panel = new JSDOM(readFileSync("browser-extension/panel.html", "utf8"), {
      url: "https://fixture.invalid/panel.html#7",
    });
    const doc = panel.window.document;
    const reply = vi.fn();
    const disconnect = vi.fn();
    const onMessage = vi.fn(),
      onRemoved = vi.fn();
    const port = {
      onMessage: { addListener: onMessage },
      onDisconnect: { addListener: vi.fn() },
      postMessage: reply,
      disconnect,
    };
    const tabs = {
      get: async () => ({ url: "https://fixture.example/" }),
      onUpdated: { addListener: vi.fn() },
      onRemoved: { addListener: onRemoved },
    };
    const scripting = {
      executeScript: async ({
        target,
        files,
        args,
      }: {
        target: { tabId: number; documentIds?: string[] };
        files?: string[];
        args: unknown[];
      }) => {
        expect(target.tabId).toBe(7);
        if (files) return [{ documentId: "doc1" }];
        expect(target.documentIds).toEqual(["doc1"]);
        return [{ result: { ok: true, result: fixturePage.window.muonroiPage(...args) } }];
      },
    };
    const chrome = { tabs, scripting, windows: { update: async () => ({}) }, runtime: { connectNative: () => port } };
    vi.stubGlobal("window", panel.window);
    vi.stubGlobal("location", panel.window.location);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("chrome", chrome);
    try {
      const path = resolve("browser-extension/panel.js");
      await import(path);
      await vi.waitFor(() => expect(onMessage).toHaveBeenCalled());
      const message = onMessage.mock.calls[0][0];
      await message({ kind: "ready", target: "target", expiry: Date.now() + 60000 });
      const actor = { role: "orchestrator", session: "test", model: "local", provider: "fixture", instance: "one" };
      const send = (id: string, request: object) => message({ kind: "request", actor, id, request });
      const read = send("1", { action: "snapshot" });
      await vi.waitFor(() => expect(doc.querySelector("#request").hidden).toBe(false));
      expect(reply).not.toHaveBeenCalled();
      doc.querySelector("#allow").click();
      await read;
      const { ref } = JSON.parse(reply.mock.calls[0][0].output).controls[0];
      const button = fixturePage.document.querySelector("button");
      let clicks = 0;
      button.onclick = () => clicks++;
      for (const decision of ["deny", "cancel", "allow"]) {
        const write = send(decision, { action: "click", ref });
        await vi.waitFor(() => expect(doc.querySelector("#request").hidden).toBe(false));
        expect(clicks).toBe(0);
        if (decision === "cancel") await message({ kind: "cancel", id: decision });
        else doc.querySelector(`#${decision}`).click();
        await write;
      }
      expect(clicks).toBe(1);
      expect(reply.mock.calls.map(([m]) => [m.id, m.ok])).toEqual([
        ["1", true],
        ["deny", false],
        ["allow", true],
      ]);
      doc.querySelector("#stop").click();
      expect(disconnect).toHaveBeenCalledOnce();
      await send("blocked", { action: "snapshot" });
      expect(reply).toHaveBeenCalledTimes(3);
    } finally {
      panel.window.close();
      fixturePage.window.close();
      vi.unstubAllGlobals();
    }
  });
  it("returns bounded controls without passwords, code inputs, form contents, disabled controls or URL queries", () => {
    const { snapshot, run } = fixture();
    const result = snapshot();
    expect(result.controls.map((c: { role: string }) => c.role)).toEqual(["button", "text", "textarea", "select"]);
    expect(JSON.stringify(result)).not.toMatch(/secret-entry|private|TOPSECRET|key=secret|otp/i);
    expect(run("wait", { text: "Reports" })).toBe(true);
    expect(run("wait", { text: "private-notes" })).toBe(false);
  });
  it("rechecks the exact node and its label after confirmation and expires refs on use", () => {
    const { run, document, snapshot } = fixture();
    const button = document.querySelector("button");
    let clicks = 0;
    button.onclick = () => clicks++;
    const { ref } = snapshot().controls[0];
    expect(run("click", { ref }, "preview")).toContain("Preview");
    expect(clicks).toBe(0);
    button.textContent = "Send";
    expect(() => run("click", { ref })).toThrow(/Stale/);
    const fresh = snapshot().controls[0].ref;
    run("click", { ref: fresh });
    expect(clicks).toBe(1);
    expect(() => run("click", { ref: fresh })).toThrow(/Stale/);
    const last = snapshot().controls[0].ref;
    button.replaceWith(button.cloneNode(true));
    expect(() => run("click", { ref: last })).toThrow(/Stale/);
  });
  it("dispatches input and change and validates selected option", () => {
    const { run, document, snapshot } = fixture();
    const events: string[] = [];
    const input = document.querySelector('[aria-label="Search"]');
    input.oninput = () => events.push("input");
    input.onchange = () => events.push("change");
    run("fill", { ref: snapshot().controls[1].ref, text: "abc" });
    expect(events).toEqual(["input", "change"]);
    expect(input.value).toBe("abc");
    run("select", { ref: snapshot().controls[3].ref, text: "Two" });
    expect(document.querySelector("select").value).toBe("Two");
    input.type = "password";
    expect(snapshot().controls).toHaveLength(3);
    expect(() => run("navigate", { url: "https://other.example" }, "preview")).toThrow(/other origins/);
  });
  it("binds read grants and snapshots to actor, session, model and document", async () => {
    const path = resolve("browser-extension/grants.js");
    const { createGrants, owner } = await import(path);
    const grants = createGrants();
    const actor = { role: "orchestrator", provider: "mock", instance: "id", model: "one", session: "s" };
    const id = owner(actor, "doc"),
      snapshot = { action: "snapshot" };
    expect(grants.needsApproval(id, actor.role, snapshot)).toBe(true);
    grants.complete(id, actor.role, snapshot);
    expect(grants.needsApproval(id, actor.role, snapshot)).toBe(false);
    expect(grants.needsApproval(id, "worker", snapshot)).toBe(true);
    expect(grants.needsApproval(id, actor.role, { action: "click", ref: "a" })).toBe(true);
    for (const other of [
      owner({ ...actor, model: "two" }, "doc"),
      owner({ ...actor, session: "other" }, "doc"),
      owner(actor, "new"),
    ]) {
      expect(grants.needsApproval(other, actor.role, snapshot)).toBe(true);
      expect(() => grants.needsApproval(other, actor.role, { action: "click", ref: "a" })).toThrow();
    }
    grants.clear();
    expect(grants.needsApproval(id, actor.role, snapshot)).toBe(true);
  });
});
