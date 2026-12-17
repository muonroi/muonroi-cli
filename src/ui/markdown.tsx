import { memo } from "react";
import { renderMarkdownBlock, splitBlockSources } from "./markdown-render.js";
import type { Theme } from "./theme";

/**
 * Test-only render counter, bumped once per chunk body execution. A plain
 * object property increment is the whole production cost.
 */
export const __markdownChunkRenders = { count: 0 };

interface MarkdownChunkProps {
  src: string;
  first: boolean;
  t: Theme;
}

/**
 * One markdown block. Memoized on (src, first, t): a finished block keeps the
 * same props while later blocks stream in, so React skips it entirely.
 */
export const MarkdownChunk = memo(function MarkdownChunk({ src, first, t }: MarkdownChunkProps) {
  __markdownChunkRenders.count++;
  return renderMarkdownBlock(src, t, first);
});

/**
 * Render markdown to themed TUI text.
 *
 * Historically this delegated to opentui's `<markdown>` renderable with
 * `conceal`, but the bundled @opentui/core (0.1.107) ignores `conceal` and
 * leaves `**`/`###`/`` ` `` markers visible (and frequently fails to load the
 * tree-sitter wasm for highlighting). We now render markdown ourselves via
 * `renderMarkdown`, which strips markers and applies theme colors. See
 * markdown-render.tsx for the construct coverage.
 *
 * The document is split into block sources and each block is a memoized chunk,
 * so during streaming only the still-growing last block re-renders. The output
 * is structurally identical to `renderMarkdown(content, t)`.
 */
export function Markdown({ content, t }: { content: string; t: Theme }) {
  const sources = splitBlockSources(content);
  return (
    <box flexDirection="column" flexShrink={0}>
      {sources.map((src, idx) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: blocks are positional; earlier blocks never change
        <MarkdownChunk key={idx} src={src} first={idx === 0} t={t} />
      ))}
    </box>
  );
}
