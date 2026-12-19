// One job: turn images into text for a text-only model — in the history and
// in this turn's user message pair — through the vision proxy, or attach the
// "vision unavailable" notice (and strip the images) when no proxy can run.
// Moved from MessageProcessor.run (message-processor.ts) unchanged.

import type { ModelMessage } from "ai";
import { breadcrumb } from "../council/crash-breadcrumb.js";
import { needsVisionProxy, proxyVision } from "../providers/vision-proxy.js";
import type { StreamChunk } from "../types/index";
import type { TurnEnv } from "./turn-prep-env.js";
import type { UserMessagePair } from "./turn-user-message.js";

/** Proxy the turn's images; yields the proxy notices and returns the (possibly rewritten) user message pair. */
export async function* proxyTurnVision(
  env: TurnEnv,
  input: UserMessagePair & {
    readonly turnModelId: string;
    readonly turnHasImages: boolean;
    readonly historyHasImages: boolean;
    readonly visionUnavailableNotice: string | null;
  },
): AsyncGenerator<StreamChunk, { userModelMessage: ModelMessage; userEnrichedMessage: ModelMessage }, unknown> {
  const { deps, signal, sessionIdForBreadcrumbs: _sessionIdForBreadcrumbs } = env;
  const { turnModelId, turnHasImages, historyHasImages, visionUnavailableNotice, messageForDb, messageForModel } =
    input;
  let { userModelMessage, userEnrichedMessage } = input;
  // Vision proxy: convert images to text for models that don't support vision.
  // Process BOTH the current user message and any historical messages that
  // still carry image parts — otherwise sending the conversation back to a
  // text-only provider (e.g. DeepSeek) fails with "unknown variant
  // `image_url`" once history contains an image from a prior turn.
  if (needsVisionProxy(turnModelId) && (turnHasImages || historyHasImages)) {
    breadcrumb("pre-stream.visionProxy.start", { sessionId: _sessionIdForBreadcrumbs });
    const stripImagesFromMessages = (msgs: ReadonlyArray<ModelMessage>): ModelMessage[] =>
      msgs.map((m) => {
        if (!Array.isArray(m.content)) return m;
        const textParts = (m.content as Array<{ type: string; text?: string }>).filter((p) => p.type === "text");
        const joined = textParts.map((p) => p.text ?? "").join("\n");
        return { ...m, content: joined || "[image removed — vision unavailable]" } as typeof m;
      });

    if (visionUnavailableNotice) {
      yield {
        type: "content",
        content: "[Vision: cannot analyze images — no vision API key or vision model available]\n",
      };
      if (historyHasImages) {
        deps.setMessages(
          stripImagesFromMessages(deps.messages).map((m) => {
            if (m.role !== "user" || typeof m.content !== "string") return m;
            return { ...m, content: `${m.content}\n\n${visionUnavailableNotice}` };
          }),
        );
      }
      if (turnHasImages) {
        userModelMessage = {
          role: "user",
          content: `${messageForDb}\n\n${visionUnavailableNotice}`,
        };
        userEnrichedMessage = {
          role: "user",
          content: `${messageForModel}\n\n${visionUnavailableNotice}`,
        };
      }
    } else {
      try {
        if (historyHasImages) {
          const historyResult = await proxyVision([...deps.messages], turnModelId, signal, deps.session?.id);
          if (historyResult.proxied) {
            deps.setMessages(historyResult.messages);
            yield {
              type: "content",
              content: `[Vision proxy: ${historyResult.imageCount} historical image(s) → text]\n`,
            };
          }
        }
        if (turnHasImages) {
          const proxyResult = await proxyVision(
            [userModelMessage, userEnrichedMessage],
            turnModelId,
            signal,
            deps.session?.id,
          );
          if (proxyResult.proxied) {
            userModelMessage = proxyResult.messages[0];
            userEnrichedMessage = proxyResult.messages[1];
            yield {
              type: "content",
              content: `[Vision proxy: ${proxyResult.imageCount} image(s) analyzed for ${turnModelId}]\n`,
            };
          }
        }
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        console.warn(`[vision-proxy] message path failed: ${errMsg}`);
        const notice = visionUnavailableNotice ?? `[vision unavailable: ${errMsg}]`;
        yield { type: "content", content: "[Vision proxy: failed — images not sent to model]\n" };
        if (historyHasImages) {
          deps.setMessages(stripImagesFromMessages(deps.messages));
        }
        if (turnHasImages) {
          userModelMessage = { role: "user", content: `${messageForDb}\n\n${notice}` };
          userEnrichedMessage = { role: "user", content: `${messageForModel}\n\n${notice}` };
        }
      }
    }
    breadcrumb("pre-stream.visionProxy.end", { sessionId: _sessionIdForBreadcrumbs });
  }
  return { userModelMessage, userEnrichedMessage };
}
