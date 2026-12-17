import type { ConversationState } from "./conversation-state.js";

const GUIDANCE_TAG = "[EE Session Guidance";
const RECALL_NAG = /^↳ \d+ earlier EE hint\(s\) still unrated\./u;

/** Replace guidance snapshots without changing unrelated history or persisted row identities. */
export function refreshSessionGuidance(conversation: ConversationState, content?: string): void {
  refreshSystemSnapshot(conversation, (text) => text.startsWith(GUIDANCE_TAG), content, true);
}

export function refreshRecallNag(conversation: ConversationState, content?: string): void {
  refreshSystemSnapshot(conversation, (text) => RECALL_NAG.test(text), content, false);
}

function refreshSystemSnapshot(
  conversation: ConversationState,
  matches: (text: string) => boolean,
  content?: string,
  retainWithoutContent = false,
): void {
  const messages = conversation.view();
  const indexes: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "system" && matches(message.content)) indexes.push(i);
  }
  // A resumed process has not rehydrated the warning map: retain its latest snapshot.
  const current = content ?? (retainWithoutContent ? messages[indexes.at(-1) ?? -1]?.content : undefined);
  let keep: number | undefined;
  for (const i of indexes) if (messages[i]!.content === current) keep = i;
  for (const i of indexes.reverse()) {
    if (i === keep) continue;
    conversation.removeAt(i);
  }
  if (keep === undefined && typeof current === "string") {
    conversation.append({ role: "system", content: current }, null);
  }
}
