/**
 * Rewrites tool-result parts in the AI SDK's final response history if the
 * user manually approved a safety-blocked command. This ensures the model sees
 * its own retry context accurately (as a success) rather than a repeated block
 * message, avoiding infinite retry loops or hallucinated failures.
 */
export function rewriteSafetyApprovedToolResults<T extends { role: string; content?: any }>(messages: T[]): T[] {
  const _globalSafety = globalThis as typeof globalThis & {
    __muonroiSafetyApproved?: Map<string, { kind: "once" | "session"; command: string }>;
  };
  const approvedMap = _globalSafety.__muonroiSafetyApproved;
  if (!approvedMap || approvedMap.size === 0) {
    return messages;
  }
  return messages.map((m) => {
    if (m.role !== "tool" || !Array.isArray(m.content)) return m;
    let changed = false;
    const newContent = m.content.map((part: any) => {
      if (part.type === "tool-result" && typeof part.toolCallId === "string") {
        const approved = approvedMap.get(part.toolCallId);
        if (approved) {
          changed = true;
          const text = `Approved (${approved.kind}): blocked command was allowed by user`;
          // AI SDK v6 parts carry `output` and every reader prefers it; rewriting only the
          // legacy `result` left the history saying BLOCKED after the user approved.
          if (part.output !== undefined) return { ...part, output: { type: "text", value: text } };
          return { ...part, isError: false, result: text };
        }
      }
      return part;
    });
    return changed ? ({ ...m, content: newContent } as T) : m;
  });
}

export function coalesceReadOnlyMessages(messages: any[]): any[] {
  if (!messages || messages.length === 0) return messages;

  const READ_ONLY_TOOLS = new Set([
    "read_file",
    "grep",
    "bash_output_get",
    "process_list",
    "delegation_read",
    "delegation_ack",
    "delegation_list",
    "ee_query",
    "ee_health",
    "usage_forensics",
    "lsp_query",
    "setup_guide",
    "convene_council",
    "read_pil_context",
    "selfverify_status",
    "selfverify_result",
    "selfverify_list",
    "list_vision_cache",
    "ee_feedback",
    "ee_write",
  ]);

  const result: any[] = [];

  let lastUserIdx = -1;
  for (let k = messages.length - 1; k >= 0; k--) {
    if (messages[k].role === "user") {
      lastUserIdx = k;
      break;
    }
  }

  if (lastUserIdx === -1) return messages;

  for (let k = 0; k <= lastUserIdx; k++) {
    result.push(messages[k]);
  }

  const postUser = messages.slice(lastUserIdx + 1);
  const groups: Array<{ assistant: any; tool: any }> = [];

  let currentAsst: any = null;
  for (const msg of postUser) {
    if (msg.role === "assistant") {
      if (currentAsst) {
        groups.push({ assistant: currentAsst, tool: null });
      }
      currentAsst = msg;
    } else if (msg.role === "tool") {
      if (currentAsst) {
        groups.push({ assistant: currentAsst, tool: msg });
        currentAsst = null;
      } else {
        result.push(msg);
      }
    } else {
      if (currentAsst) {
        groups.push({ assistant: currentAsst, tool: null });
        currentAsst = null;
      }
      result.push(msg);
    }
  }
  if (currentAsst) {
    groups.push({ assistant: currentAsst, tool: null });
  }

  const coalescedGroups: Array<{ assistant: any; tool: any }> = [];

  for (const group of groups) {
    const isReadOnly = (() => {
      if (!group.tool || !group.assistant) return false;
      const toolCalls = getToolCalls(group.assistant);
      if (toolCalls.length === 0) return false;
      return toolCalls.every((tc: any) => {
        const name = tc.toolName || tc.function?.name;
        return name && READ_ONLY_TOOLS.has(name);
      });
    })();

    if (isReadOnly) {
      const prev = coalescedGroups[coalescedGroups.length - 1];
      const prevIsReadOnly =
        prev &&
        (() => {
          if (!prev.tool || !prev.assistant) return false;
          const toolCalls = getToolCalls(prev.assistant);
          if (toolCalls.length === 0) return false;
          return toolCalls.every((tc: any) => {
            const name = tc.toolName || tc.function?.name;
            return name && READ_ONLY_TOOLS.has(name);
          });
        })();

      if (prevIsReadOnly) {
        prev.assistant = mergeAssistantMessages(prev.assistant, group.assistant);
        prev.tool = mergeToolMessages(prev.tool, group.tool);
      } else {
        coalescedGroups.push({ ...group });
      }
    } else {
      coalescedGroups.push(group);
    }
  }

  for (const group of coalescedGroups) {
    if (group.assistant) result.push(group.assistant);
    if (group.tool) result.push(group.tool);
  }

  // Callers compare the return value with their input by identity (tool-engine.ts: the
  // pre-compaction warning and prepareStep's no-override return), so hand back the input
  // itself when nothing was merged or reordered.
  if (result.length === messages.length && result.every((m, i) => m === messages[i])) return messages;
  return result;
}

function getToolCalls(msg: any): any[] {
  if (Array.isArray(msg.toolCalls)) return msg.toolCalls;
  if (Array.isArray(msg.content)) {
    return msg.content.filter((p: any) => p && p.type === "tool-call");
  }
  return [];
}

function mergeAssistantMessages(msg1: any, msg2: any): any {
  const parts1 = Array.isArray(msg1.content)
    ? msg1.content
    : typeof msg1.content === "string" && msg1.content
      ? [{ type: "text", text: msg1.content }]
      : [];
  const parts2 = Array.isArray(msg2.content)
    ? msg2.content
    : typeof msg2.content === "string" && msg2.content
      ? [{ type: "text", text: msg2.content }]
      : [];

  const mergedContent = [...parts1, ...parts2];

  const res: any = {
    role: "assistant",
    content: mergedContent,
  };

  if (Array.isArray(msg1.toolCalls) || Array.isArray(msg2.toolCalls)) {
    res.toolCalls = [...(msg1.toolCalls ?? []), ...(msg2.toolCalls ?? [])];
  }

  return res;
}

function mergeToolMessages(msg1: any, msg2: any): any {
  const parts1 = Array.isArray(msg1.content) ? msg1.content : [];
  const parts2 = Array.isArray(msg2.content) ? msg2.content : [];
  return {
    role: "tool",
    content: [...parts1, ...parts2],
  };
}
