import { afterEach, describe, expect, it } from "vitest";
import { MAX_PREVIEW_BYTES, StreamEngine, streamPreviewEnabled, streamSmoothEnabled } from "../stream-engine";

function makeEngine(preview = true) {
  const clock = { t: 0 };
  const engine = new StreamEngine({ now: () => clock.t, preview });
  return { engine, clock };
}

describe("StreamEngine", () => {
  it("releases one queued line per tick", () => {
    const { engine } = makeEngine();
    engine.push("a\nb\nc\n");
    expect(engine.view().released).toBe("");
    expect(engine.tick()).toBe(true);
    expect(engine.view().released).toBe("a\n");
    engine.tick();
    engine.tick();
    expect(engine.view().released).toBe("a\nb\nc\n");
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
      engine.push("a\nb\npart");
      expect(engine.view().preview).toBe("");
      engine.tick();
      expect(engine.view().preview).toBe("");
      engine.tick();
      expect(engine.view().released).toBe("a\nb\n");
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
      // Compare on complete CRLF pairs only; a trailing lone CR stays raw until the LF arrives.
      expect(engine.fullText()).toBe(expected.replace(/\r\n/g, "\n"));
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
