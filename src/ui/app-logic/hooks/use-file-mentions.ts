/**
 * hooks/use-file-mentions.ts — one job: own @-file mentions: the cwd file index, the mention blocks the
 * composer inserts, and the typeahead that offers them.
 * A contiguous run of useAppLogic's hooks, called at the same spot; params keep their original names so
 * every deps array reads as before.
 */
import { useCallback, useRef, type RefObject } from "react";
import { FileIndex } from "../../../utils/file-index.js";
import type { FileMentionBlock } from "../../types.js";
import { getFileMentionToken } from "../../utils/composer-tokens.js";
import { useTypeahead } from "../../hooks/useTypeahead.js";
import type { Agent } from "../../../orchestrator/orchestrator.js";
import type { TextareaRenderable } from "@opentui/core";

export interface FileMentionsParams {
  agent: Agent;
  inputRef: RefObject<TextareaRenderable | null>;
}

export function useFileMentions(params: FileMentionsParams) {
  const { agent, inputRef } = params;
  const fileIndexRef = useRef<FileIndex | null>(null);
  if (!fileIndexRef.current) {
    fileIndexRef.current = new FileIndex(agent.getCwd());
  }
  const fileMentionCounterRef = useRef(0);
  const fileMentionBlocksRef = useRef<FileMentionBlock[]>([]);

  // biome-ignore lint/correctness/useExhaustiveDependencies: deps kept byte-identical to useAppLogic (hook-contract test); the setters/refs/callbacks it reads are params from useAppLogic
  const handleFileAccept = useCallback((filePath: string, tokenInfo: { startPos: number; endPos: number }) => {
    const ta = inputRef.current;
    if (!ta) return;

    const id = ++fileMentionCounterRef.current;
    const block: FileMentionBlock = { id, path: fileIndexRef.current?.resolvePath(filePath) ?? filePath };
    fileMentionBlocksRef.current = [...fileMentionBlocksRef.current, block];

    const text = ta.plainText;
    const before = text.slice(0, tokenInfo.startPos);
    const after = text.slice(tokenInfo.endPos);
    const token = getFileMentionToken(block);
    const newText = `${before}${token} ${after}`;
    ta.setText(newText);
    ta.cursorOffset = before.length + token.length + 1;
  }, []);

  const typeahead = useTypeahead(inputRef, fileIndexRef.current, handleFileAccept);
  const typeaheadRef = useRef(typeahead);
  typeaheadRef.current = typeahead;
  return { fileMentionBlocksRef, typeahead, typeaheadRef };
}
