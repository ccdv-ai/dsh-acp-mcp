export const BRIDGE_NAME = "dsh-acp-bridge";
export const BRIDGE_VERSION = "0.4.1";

export const DEFAULT_PROTOCOL_VERSION = "2024-11-05";
export const SUPPORTED_PROTOCOL_VERSIONS = new Set([DEFAULT_PROTOCOL_VERSION, "2025-03-26"]);

export const DEFAULT_TIMEOUT_MS = 180_000;
export const DEFAULT_STATUS_MAX_CHARS = 20_000;
export const DEFAULT_CANCEL_GRACE_MS = 5_000;
export const DEFAULT_SHUTDOWN_GRACE_MS = 2_000;
export const MAX_TIMER_MS = 2_147_483_647;

export const DEFAULT_LIMITS = Object.freeze({
  maxStoredTurns: 50,
  maxTurnTextChars: 200_000,
  maxThoughtChars: 100_000,
  maxToolCallsPerTurn: 200,
  maxDeniedPermissionsPerTurn: 100,
  maxToolMetadataChars: 2048,
  maxToolCallIdChars: 512,
});

// Only explicitly classified local/read-only operations are eligible. Unknown
// kinds (including the current DSH generic "other") always fail closed.
export const READ_ONLY_TOOL_KINDS = new Set(["read", "search", "think"]);
export const TERMINAL_TOOL_STATUSES = new Set(["completed", "failed", "cancelled"]);
