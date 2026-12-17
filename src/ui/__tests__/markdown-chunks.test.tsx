import type { ComponentProps, ReactElement, ReactNode } from "react";
import { describe, expect, it } from "vitest";
import { __markdownChunkRenders, Markdown, MarkdownChunk } from "../markdown.js";
import { closesFence, renderMarkdown, renderMarkdownBlock, splitBlockSources } from "../markdown-render.js";
import { dark } from "../theme.js";

const t = dark;

describe("splitBlockSources", () => {
  it("splits one block per line and keeps a closed fence whole", () => {
    expect(splitBlockSources("a\n\n```ts\nx\n```\nb")).toEqual(["a", "", "```ts\nx\n```", "b"]);
  });

  it("runs an unclosed fence to the end", () => {
    expect(splitBlockSources("p\n```\nq")).toEqual(["p", "```\nq"]);
  });

  it("normalises CRLF", () => {
    expect(splitBlockSources("a\r\n```\r\nx\r\n```\r\nb")).toEqual(["a", "```\nx\n```", "b"]);
  });

  it("closes a fence only with the same marker char and at least the same length", () => {
    expect(splitBlockSources("````\n```\nx\n````\nz")).toEqual(["````\n```\nx\n````", "z"]);
    expect(splitBlockSources("~~~\n```\n~~~\nz")).toEqual(["~~~\n```\n~~~", "z"]);
  });
});

describe("closesFence", () => {
  // The previous implementation, kept as the reference: same char, run >= opener, only whitespace around.
  const reference = (marker: string, line: string) =>
    new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`).test(line);

  it("closes ``` with ``` and longer runs, not with ``", () => {
    expect(closesFence("```", "```")).toBe(true);
    expect(closesFence("```", "`````")).toBe(true);
    expect(closesFence("```", "``")).toBe(false);
    expect(closesFence("````", "```")).toBe(false);
  });

  it("never closes ~~~ with ``` or the reverse", () => {
    expect(closesFence("~~~", "```")).toBe(false);
    expect(closesFence("```", "~~~")).toBe(false);
    expect(closesFence("~~~", "~~~~")).toBe(true);
  });

  it("allows only whitespace around the run", () => {
    expect(closesFence("```", "  ```  ")).toBe(true);
    expect(closesFence("```", "\t```\u00a0")).toBe(true);
    expect(closesFence("```", "``` ts")).toBe(false);
    expect(closesFence("```", "x```")).toBe(false);
    expect(closesFence("```", "`` `")).toBe(false);
    expect(closesFence("```", "")).toBe(false);
    expect(closesFence("```", "   ")).toBe(false);
  });

  it("agrees with the regex reference on every marker and line in the table", () => {
    const markers = ["```", "````", "~~~", "~~~~~"];
    const lines = [
      "",
      " ",
      "`",
      "``",
      "```",
      "````",
      "`````",
      "~",
      "~~~",
      "~~~~",
      "~~~~~~",
      "``~",
      "~``",
      "```~",
      " ``` ",
      "\t~~~\t",
      "\u00a0```",
      "```\u3000",
      "\ufeff```",
      "``` x",
      "x ```",
      "` ``",
      "~~ ~",
      "```\n",
    ];
    for (const m of markers) for (const l of lines) expect([m, l, closesFence(m, l)]).toEqual([m, l, reference(m, l)]);
  });
});

const CORPUS: Record<string, string> = {
  headings: "# Title\nbody\n## Sub\n### Deep",
  bullets: "- one\n- two **bold**\n  - nested",
  ordered: "1. first\n2. second `code`",
  quote: "> quoted *text*\n> more",
  hr: "above\n---\nbelow",
  fenced: "intro\n```ts\nconst x = 1;\nreturn x;\n```\nafter",
  unclosedFence: "intro\n```ts\nconst x = 1;",
  vietnamese: "Đây là một đoạn văn tiếng Việt có **dấu** và `mã` rất dài để kiểm tra.",
  crlf: "# Head\r\n- a\r\n```\r\ncode\r\n```\r\nend",
  blanks: "a\n\nb\n\n\nc\n",
};

/*
 * @opentui/react's testRender needs the Bun runtime (native FFI + .scm asset
 * imports) and cannot load under the Node-run vitest unit suite, so these tests
 * expand the element tree structurally instead: function components (and the
 * memo wrapper) are invoked, host elements are kept as plain nodes. Two trees
 * that expand identically produce identical opentui output.
 */
interface Host {
  type: string;
  props: Record<string, unknown>;
  children: Array<Host | string>;
}

interface AnyElement {
  type: unknown;
  props: Record<string, unknown>;
}

function expand(node: ReactNode): Array<Host | string> {
  if (node === null || node === undefined || typeof node === "boolean") return [];
  if (typeof node === "string" || typeof node === "number") return [String(node)];
  if (Array.isArray(node)) return node.flatMap(expand);
  const el = node as unknown as AnyElement;
  const type = el.type;
  if (typeof type === "string") {
    const { children, ...props } = el.props;
    return [{ type, props, children: expand(children as ReactNode) }];
  }
  if (typeof type === "function") return expand((type as (p: unknown) => ReactNode)(el.props));
  if (type && typeof type === "object" && "type" in type) {
    return expand((type as { type: (p: unknown) => ReactNode }).type(el.props)); // React.memo
  }
  return expand(el.props.children as ReactNode); // Fragment
}

/** Merge adjacent text children so incidental node boundaries do not matter. */
function normalise(nodes: Array<Host | string>): unknown {
  return nodes.map((n) =>
    typeof n === "string" ? n : { type: n.type, props: n.props, children: normalise(n.children) },
  );
}

describe("<Markdown> output equality with renderMarkdown", () => {
  for (const [name, content] of Object.entries(CORPUS)) {
    it(`matches for ${name}`, () => {
      const chunked = normalise(expand(<Markdown content={content} t={t} />));
      const whole = normalise(expand(renderMarkdown(content, t)));
      expect(chunked).toEqual(whole);
      expect(JSON.stringify(chunked).length).toBeGreaterThan(40);
    });
  }

  it("applies the heading top margin only to non-first blocks", () => {
    const tree = expand(<Markdown content={"# A\n# B"} t={t} />) as Host[];
    const [first, second] = tree[0].children as Host[];
    expect(first.props.marginTop).toBe(0);
    expect(second.props.marginTop).toBe(1);
  });
});

type ChunkProps = ComponentProps<typeof MarkdownChunk>;

/** The chunk elements `<Markdown>` produces for `content`, keyed by block index. */
function chunkElements(content: string): Array<{ key: string; props: ChunkProps }> {
  const root = (Markdown({ content, t }) as ReactElement<{ children: ReactElement[] }>).props.children;
  return root.map((c) => {
    expect(c.type).toBe(MarkdownChunk);
    return { key: String(c.key), props: c.props as ChunkProps };
  });
}

/** React.memo's default bail-out: shallow-equal props under the same key. */
function shallowEqual(a: ChunkProps, b: ChunkProps): boolean {
  return a.src === b.src && a.first === b.first && a.t === b.t;
}

describe("<Markdown> chunk memoization", () => {
  it("is a React.memo component so unchanged props skip the render", () => {
    expect((MarkdownChunk as unknown as { $$typeof: symbol }).$$typeof).toBe(Symbol.for("react.memo"));
  });

  it("keeps finished blocks' props stable and renders only the new block when a line is appended", () => {
    const before = chunkElements("a\nb");
    const after = chunkElements("a\nb\nc");
    expect(after.map((c) => c.key)).toEqual(["0", "1", "2"]);

    // Mirror the reconciler: a memo chunk re-renders only if its props changed.
    __markdownChunkRenders.count = 0;
    for (const next of after) {
      const prev = before.find((c) => c.key === next.key);
      if (prev && shallowEqual(prev.props, next.props)) continue;
      expand(<MarkdownChunk {...next.props} />);
    }
    expect(__markdownChunkRenders.count).toBe(1);
  });

  it("counts one render per chunk body execution", () => {
    __markdownChunkRenders.count = 0;
    expand(<Markdown content={"a\nb"} t={t} />);
    expect(__markdownChunkRenders.count).toBe(2);
  });
});

describe("renderMarkdownBlock keys", () => {
  // @opentui/react applies a prop that disappears between renders as
  // `instance[prop] = null`, and @opentui/core's dimension setters ignore null.
  // A slot that changes kind while streaming (the trailing blank line becoming
  // an opened fence) must therefore mount a new host node, not reuse the old one
  // with the blank line's `height={1}` still applied.
  it("gives each block kind in the same slot a different key", () => {
    const blank = renderMarkdownBlock("", t, false) as ReactElement;
    const code = renderMarkdownBlock("```ts\nconst x = 1;", t, false) as ReactElement;
    const para = renderMarkdownBlock("text", t, false) as ReactElement;
    expect(blank.type).toBe(code.type);
    expect(new Set([blank.key, code.key, para.key]).size).toBe(3);
  });

  it("keeps the key of a growing code block stable", () => {
    const one = renderMarkdownBlock("```ts\nconst x = 1;", t, false) as ReactElement;
    const two = renderMarkdownBlock("```ts\nconst x = 1;\nconst y = 2;", t, false) as ReactElement;
    expect(two.key).toBe(one.key);
  });
});
