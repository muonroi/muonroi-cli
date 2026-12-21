// Executed only in the selected tab's isolated world, never in the site's JS world.
(() => {
  if (globalThis.muonroiPage) return;
  const selector = 'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="checkbox"]';
  const privateField =
    /pass(word|code)?|secret|token|one.time|otp|authenticat|credit|card.number|cc-|cvv|cvc|pin\b|security.code|recovery|api.key|private.key/i;
  const safe = (s) =>
    String(s || "")
      .replace(/[\p{Cc}\p{Cf}]+/gu, " ")
      .replace(
        /(?:https?:\/\/|www\.)\S+|[\w.+-]+@[\w.-]+\.\w+|(?:\d[ -]?){13,19}|[A-Za-z0-9_-]{32,}|(?:bearer|token|secret|api[_ -]?key|password)\s*[:= ]\s*\S+/gi,
        "[redacted]",
      )
      .replace(/\s+/g, " ")
      .trim();
  const refs = new Map();
  const visible = (el) =>
    el.isConnected &&
    !el.closest('[hidden],[inert],[aria-hidden="true"]') &&
    el.getClientRects().length > 0 &&
    getComputedStyle(el).visibility === "visible" &&
    getComputedStyle(el).opacity !== "0";
  function label(el) {
    return (
      el.getAttribute("aria-label") ||
      el.labels?.[0]?.innerText ||
      el.placeholder ||
      (el.matches("input,select,textarea") ? "" : el.innerText) ||
      el.title ||
      el.name ||
      ""
    )
      .trim()
      .slice(0, 200);
  }
  function editable(el) {
    return (
      el.matches("input,select,textarea") &&
      !el.readOnly &&
      !privateField.test([el.autocomplete, el.id, el.name, el.type, label(el)].join(" ")) &&
      (!el.matches("input") ||
        ["text", "search", "url", "email", "tel", "number", "checkbox", "radio", "submit", "button"].includes(el.type))
    );
  }
  function eligible(el) {
    if (!visible(el) || el.matches(':disabled,[aria-disabled="true"]') || el.isContentEditable) return false;
    if (el.matches("input,textarea,select") && !editable(el)) return false;
    if (el.matches("a") && !/^https?:$/.test(el.protocol)) return false;
    return true;
  }
  function identity(el) {
    return JSON.stringify([
      location.href,
      el.tagName,
      el.type,
      el.name,
      label(el),
      el.href,
      el.form?.action,
      el.formAction,
      el.form?.method,
      el.checked,
      el.value,
      el.options && Array.from(el.options).map((o) => [o.text, o.value, o.disabled]),
    ]);
  }
  function snapshot() {
    refs.clear();
    const prefix = Array.from(crypto.getRandomValues(new Uint8Array(8)), (n) => n.toString(16).padStart(2, "0")).join(
      "",
    );
    const controls = [];
    for (const el of document.querySelectorAll(selector)) {
      if (controls.length === 60) break;
      if (!eligible(el)) continue;
      const ref = `${prefix}-${controls.length}`;
      const role = el.getAttribute("role") || (el.matches("input") ? el.type : el.localName);
      const name = safe(label(el)).slice(0, 90);
      const item = { ref, role: safe(role).slice(0, 25), name };
      if (el.matches("select"))
        item.options = Array.from(el.options)
          .slice(0, 8)
          .map((o) => safe(o.text).slice(0, 36));
      if (JSON.stringify(controls).length + JSON.stringify(item).length > 8500) break;
      refs.set(ref, { el, signature: identity(el), expires: Date.now() + 120000 });
      controls.push(item);
    }
    const text = readText();
    return JSON.stringify({ origin: location.origin, title: safe(document.title).slice(0, 120), controls, text });
  }
  function readText() {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    const words = [];
    let length = 0,
      visited = 0;
    while (walker.nextNode() && length < 3800 && ++visited < 3500) {
      const node = walker.currentNode;
      const el = node.parentElement;
      if (
        !el ||
        el.closest("script,style,template,noscript,textarea,select,input,[contenteditable],code,pre") ||
        !visible(el)
      )
        continue;
      const part = node.textContent.trim().slice(0, 500);
      if (part) {
        words.push(part);
        length += part.length;
      }
    }
    return safe(words.join(" ")).slice(0, 3800);
  }
  function target(ref) {
    const entry = refs.get(ref);
    if (!entry || Date.now() > entry.expires || !eligible(entry.el) || entry.signature !== identity(entry.el))
      throw new Error("Stale or protected element. Take a new snapshot.");
    return entry.el;
  }
  function change(el, text, select) {
    if (
      !editable(el) ||
      (select
        ? !el.matches("select")
        : !(
            el.matches("textarea") ||
            (el.matches("input") && ["text", "search", "url", "email", "tel", "number"].includes(el.type))
          ))
    )
      throw new Error("This field requires manual input.");
    const option = select && Array.from(el.options).find((o) => o.text === text && !o.disabled);
    if (select && !option) throw new Error("Option unavailable.");
    const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set;
    setter.call(el, select ? option.value : text);
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }
  function act(el, req) {
    if (req.action === "click") el.click();
    else if (req.action === "fill" || req.action === "select") change(el, req.text, req.action === "select");
    else if (req.action === "press" && el.matches("input") && el.form) el.form.requestSubmit();
    else throw new Error("Unsupported operation on this element.");
  }
  globalThis.muonroiPage = (req, phase, origin) => {
    if (location.origin !== origin || !document.body) throw new Error("Page changed. Reconnect this tab.");
    if (req.action === "snapshot") return snapshot();
    if (req.action === "wait") return readText().includes(req.text);
    if (req.action === "scroll") {
      window.scrollBy(0, innerHeight * (req.direction === "up" ? -0.8 : 0.8));
      return "Scrolled.";
    }
    if (req.action === "navigate") {
      const url = new URL(req.url);
      if (url.origin !== origin) throw new Error("Open other origins manually and reconnect.");
      if (phase === "preview") return url.href;
      location.assign(url.href);
      return "Navigation requested.";
    }
    const el = target(req.ref);
    if (phase === "preview")
      return `${el.localName} ${safe(label(el))}${el.href ? ` → ${new URL(el.href).origin}` : ""}`;
    refs.clear();
    act(el, req);
    return "Action dispatched. Take a fresh snapshot to verify.";
  };
})();
