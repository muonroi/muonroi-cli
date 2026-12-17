import { afterEach, describe, expect, it } from "vitest";
import { MAX_PREVIEW_BYTES, StreamEngine, streamPreviewEnabled, streamSmoothEnabled } from "../stream-engine";

function makeEngine(preview = true) {
  const clock = { t: 0 };
  const engine = new StreamEngine({ now: () => clock.t, preview });
  return { engine, clock };
}

describe("StreamEngine", () => {
  it("releases the first line at once, then one queued line per tick", () => {
    const { engine } = makeEngine();
    engine.push("a\nb\nc\n");
    expect(engine.view().released).toBe("a\n");
    expect(engine.tick()).toBe(true);
    expect(engine.view().released).toBe("a\nb\n");
    engine.tick();
    expect(engine.view().released).toBe("a\nb\nc\n");
  });

  it("queues a newly committed line when lines are already waiting", () => {
    const { engine } = makeEngine();
    engine.push("a\nb\n");
    engine.push("c\n");
    expect(engine.view().released).toBe("a\n");
    engine.tick();
    expect(engine.view().released).toBe("a\nb\n");
    engine.tick();
    expect(engine.view().released).toBe("a\nb\nc\n");
  });

  it("reports the push-released line as a change on the next tick even with preview off", () => {
    const { engine } = makeEngine(false);
    engine.push("a\n");
    expect(engine.isIdle()).toBe(false);
    expect(engine.tick()).toBe(true);
    expect(engine.isIdle()).toBe(true);
    expect(engine.tick()).toBe(false);
  });

  it("never blanks the visible line at a line break (char-by-char corpus)", () => {
    const corpus = [
      "abc\nde",
      "# Title\n\nFirst paragraph line.\nSecond line.\n\n- item one\n- item two\n",
      "```ts\nconst x = 1;\n```\nafter\n",
      "Xin chào, đây là một dòng tiếng Việt.\nDòng thứ hai.\n",
      "crlf line\r\nnext\r\nend",
    ];
    for (const text of corpus) {
      const { engine, clock } = makeEngine();
      let pushed = "";
      const check = (when: string) => {
        const v = engine.view();
        const shown = v.released + v.preview;
        const normalized = pushed.replace(/\r\n/g, "\n").replace(/\r$/, "");
        // The line the user is reading: the unfinished line, or the line a newline just completed.
        const body = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
        const visibleLine = body.slice(body.lastIndexOf("\n") + 1);
        expect(
          shown.includes(visibleLine),
          `${when}: ${JSON.stringify(visibleLine)} missing from ${JSON.stringify(shown)}`,
        ).toBe(true);
        expect(normalized.startsWith(shown), `${when}: shown text is not a prefix of the input`).toBe(true);
      };
      for (const ch of text) {
        engine.push(ch);
        pushed += ch;
        check(`after push ${JSON.stringify(ch)}`);
        clock.t += 16;
        engine.tick();
        check(`after tick ${JSON.stringify(ch)}`);
      }
    }
  });

  it("catches up a 10-line backlog on the first tick", () => {
    const { engine } = makeEngine();
    const lines = Array.from({ length: 10 }, (_, i) => `l${i}`);
    engine.push(`${lines.join("\n")}\n`);
    expect(engine.tick()).toBe(true);
    expect(engine.view().released).toBe(`${lines.join("\n")}\n`);
  });

  it("returns false from tick when nothing changed", () => {
    const { engine } = makeEngine();
    expect(engine.tick()).toBe(false);
    engine.push("a\n");
    engine.tick();
    expect(engine.tick()).toBe(false);
  });

  describe("preview", () => {
    it("shows the pending line as preview", () => {
      const { engine } = makeEngine();
      engine.push("hello");
      expect(engine.view().preview).toBe("hello");
      expect(engine.view().released).toBe("");
    });

    it("stays empty when preview is disabled", () => {
      const { engine } = makeEngine(false);
      engine.push("hello");
      expect(engine.view().preview).toBe("");
      expect(engine.isIdle()).toBe(true);
    });

    it("is hidden while lines are queued", () => {
      const { engine } = makeEngine();
      engine.push("a\nb\nc\npart");
      expect(engine.view().released).toBe("a\n");
      expect(engine.view().preview).toBe("");
      engine.tick();
      expect(engine.view().preview).toBe("");
      engine.tick();
      expect(engine.view().released).toBe("a\nb\nc\n");
      expect(engine.view().preview).toBe("part");
    });
  });

  it("finish releases the pending tail", () => {
    const { engine } = makeEngine();
    engine.push("x\ny");
    engine.finish();
    expect(engine.view().released).toBe("x\ny");
    expect(engine.view().preview).toBe("");
    expect(engine.fullText()).toBe("x\ny");
    expect(engine.isIdle()).toBe(true);
  });

  it("finish releases a queued backlog with trailing newlines intact", () => {
    const { engine } = makeEngine();
    engine.push("a\nb\nc\n");
    engine.finish();
    expect(engine.view().released).toBe("a\nb\nc\n");
  });

  it("bounds a long single line", () => {
    const { engine } = makeEngine();
    const start = performance.now();
    for (let i = 0; i < 20_000; i++) engine.push("z");
    const elapsed = performance.now() - start;
    expect(elapsed).toBeLessThan(500);
    expect(engine.view().preview.length).toBe(MAX_PREVIEW_BYTES);
    expect(MAX_PREVIEW_BYTES).toBe(8192);
  });

  it("fullText equals the pushed text with CRLF normalised", () => {
    const { engine } = makeEngine();
    const deltas = ["he", "llo\r\nwor", "ld\r", "\nthird", " line\nend"];
    let expected = "";
    for (const d of deltas) {
      engine.push(d);
      expected += d;
      engine.tick();
      // A trailing lone CR is half of a CRLF still in flight: fullText leaves it out, as finish() does.
      expect(engine.fullText()).toBe(expected.replace(/\r\n/g, "\n").replace(/\r$/, ""));
    }
    engine.finish();
    expect(engine.fullText()).toBe(expected.replace(/\r\n/g, "\n"));
  });

  describe("isIdle", () => {
    it("is false while lines are queued and true once drained and previewed", () => {
      const { engine } = makeEngine();
      engine.push("a\npart");
      expect(engine.isIdle()).toBe(false);
      engine.tick();
      expect(engine.isIdle()).toBe(true); // the tick that drained the queue also surfaced the preview
    });

    it("becomes non-idle again when new pending text arrives", () => {
      const { engine } = makeEngine();
      engine.push("abc");
      engine.tick();
      expect(engine.isIdle()).toBe(true);
      engine.push("def");
      expect(engine.isIdle()).toBe(false);
      expect(engine.tick()).toBe(true);
      expect(engine.isIdle()).toBe(true);
    });
  });

  it("reset clears everything", () => {
    const { engine } = makeEngine();
    engine.push("a\nb\npart");
    engine.tick();
    engine.reset();
    expect(engine.view()).toEqual({ released: "", preview: "" });
    expect(engine.fullText()).toBe("");
    expect(engine.isIdle()).toBe(true);
  });

  it("finish is idempotent", () => {
    const { engine } = makeEngine();
    engine.push("a\nb\ntail");
    engine.tick();
    engine.finish();
    const once = { view: engine.view(), full: engine.fullText() };
    engine.finish();
    expect(engine.view()).toEqual(once.view);
    expect(engine.fullText()).toBe(once.full);
    expect(once.full).toBe("a\nb\ntail");
  });

  it("starts a new message on push after finish without reset (no glue onto the old tail)", () => {
    const { engine } = makeEngine();
    engine.push("unterminated");
    engine.finish();
    expect(() => engine.push("fresh\n")).not.toThrow();
    expect(engine.view().released).toBe("fresh\n");
    expect(engine.fullText()).toBe("fresh\n");
  });

  it("reset returns to smooth (one line per tick) after catch-up", () => {
    const { engine, clock } = makeEngine();
    engine.push(`${Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n")}\n`);
    engine.tick(); // depth 10 >= 8 -> catch-up batch
    expect(engine.view().released.split("\n").length - 1).toBe(10);
    engine.reset();
    clock.t += 1;
    engine.push("a\nb\nc\n");
    expect(engine.view().released).toBe("a\n"); // smooth: first line released at once
    engine.tick();
    expect(engine.view().released).toBe("a\nb\n"); // then one per tick, not a batch
  });

  it("fullText mid-drain includes every queued line once, in order", () => {
    const { engine } = makeEngine();
    engine.push("one\ntwo\nthree\nfour\npart");
    expect(engine.view().released).toBe("one\n");
    expect(engine.fullText()).toBe("one\ntwo\nthree\nfour\npart");
    engine.tick();
    expect(engine.view().released).toBe("one\ntwo\n");
    expect(engine.fullText()).toBe("one\ntwo\nthree\nfour\npart");
  });

  it("tick returns false when nothing changed after the preview was shown", () => {
    const { engine } = makeEngine();
    engine.push("partial");
    expect(engine.tick()).toBe(true);
    expect(engine.tick()).toBe(false);
  });

  describe("preview edge cases", () => {
    it("does not start a bounded preview on a low surrogate", () => {
      const { engine } = makeEngine();
      // "😀" is a surrogate pair; place the cut so the window would begin on its low half.
      const tail = "x".repeat(MAX_PREVIEW_BYTES - 1);
      engine.push(`ab😀${tail}`);
      const preview = engine.view().preview;
      const first = preview.charCodeAt(0);
      expect(first >= 0xdc00 && first <= 0xdfff).toBe(false);
      expect(preview).toBe(tail);
    });

    it("hides a trailing lone CR from the preview and fullText", () => {
      const { engine } = makeEngine();
      engine.push("abc\r");
      expect(engine.view().preview).toBe("abc");
      expect(engine.fullText()).toBe("abc");
      engine.push("\nnext");
      engine.tick();
      expect(engine.view().released).toBe("abc\n");
      expect(engine.fullText()).toBe("abc\nnext");
    });
  });

  it("switches to catch-up when the oldest queued line ages past the threshold", () => {
    const { engine, clock } = makeEngine();
    engine.push("a\nb\nc\n");
    clock.t = 200;
    engine.tick();
    expect(engine.view().released).toBe("a\nb\nc\n");
  });
});

describe("env flags", () => {
  const prevPreview = process.env.MUONROI_STREAM_PREVIEW;
  const prevSmooth = process.env.MUONROI_STREAM_SMOOTH;
  afterEach(() => {
    if (prevPreview === undefined) delete process.env.MUONROI_STREAM_PREVIEW;
    else process.env.MUONROI_STREAM_PREVIEW = prevPreview;
    if (prevSmooth === undefined) delete process.env.MUONROI_STREAM_SMOOTH;
    else process.env.MUONROI_STREAM_SMOOTH = prevSmooth;
  });

  it("preview is on unless MUONROI_STREAM_PREVIEW=0", () => {
    delete process.env.MUONROI_STREAM_PREVIEW;
    expect(streamPreviewEnabled()).toBe(true);
    process.env.MUONROI_STREAM_PREVIEW = "1";
    expect(streamPreviewEnabled()).toBe(true);
    process.env.MUONROI_STREAM_PREVIEW = "0";
    expect(streamPreviewEnabled()).toBe(false);
  });

  it("smooth is on unless MUONROI_STREAM_SMOOTH=0", () => {
    delete process.env.MUONROI_STREAM_SMOOTH;
    expect(streamSmoothEnabled()).toBe(true);
    process.env.MUONROI_STREAM_SMOOTH = "0";
    expect(streamSmoothEnabled()).toBe(false);
  });
});
