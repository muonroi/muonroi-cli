import type { ModelMessage } from "ai";

const GUIDANCE_TAG = "[EE Session Guidance";
const RECALL_NAG = /^↳ \d+ earlier EE hint\(s\) still unrated\./u;

/** Replace guidance snapshots without changing unrelated history or persisted row identities. */
export function refreshSessionGuidance(messages: ModelMessage[], seqs: Array<number | null>, content?: string): void {
  refreshSystemSnapshot(messages, seqs, (text) => text.startsWith(GUIDANCE_TAG), content, true);
}

export function refreshRecallNag(messages: ModelMessage[], seqs: Array<number | null>, content?: string): void {
  refreshSystemSnapshot(messages, seqs, (text) => RECALL_NAG.test(text), content, false);
}

function refreshSystemSnapshot(
  messages: ModelMessage[],
  seqs: Array<number | null>,
  matches: (text: string) => boolean,
  content?: string,
  retainWithoutContent = false,
): void {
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
    messages.splice(i, 1);
    seqs.splice(i, 1);
  }
  if (keep === undefined && typeof current === "string") {
    messages.push({ role: "system", content: current });
    seqs.push(null);
  }
}
