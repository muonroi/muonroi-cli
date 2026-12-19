/**
 * telegram-remnant.ts — one job: hold the removed Telegram feature's compile-only stubs, unchanged.
 * hooks/use-telegram-remnant.ts (the Telegram hook remnant) still calls them (keys/telegram-remnant.ts
 * holds the two modal key handlers). Deleting the remnant is a separate behaviour-change follow-up: createTelegramBridge
 * returns null and the bridge start path then calls bridge.start() on it.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TelegramBridgeHandle = any;
export function createTelegramBridge(_opts: unknown): TelegramBridgeHandle {
  return null as TelegramBridgeHandle;
}
export function approvePairingCode(_code: string): { ok: true; userId: number } | { ok: false; error: string } {
  return { ok: false, error: "Telegram bridge not available." };
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function createTurnCoordinator(): any {
  return {
    reset: () => {},
    handleEvent: () => {},
    run: async (fn: () => Promise<void>) => fn(),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function decorateTelegramEntries(_entries: any[], _userId: number, _remoteKey: string): any[] {
  return [];
}
export function getTelegramSourceLabel(_role?: string, _userId?: number): string {
  return "";
}
export function getUnflushedTelegramAssistantContent(_content: string, _flushedChars: number): string {
  return "";
}
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function replaceTurnEntries(_prev: any[], _remoteKey: string, _delta: any[]): any[] {
  return _prev;
}
