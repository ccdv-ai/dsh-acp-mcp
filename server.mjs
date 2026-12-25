#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio JSON-RPC 2.0 -> DSH ACP stdio bridge.
 * Importing this module is side-effect free; main() runs only for direct execution.
 */

import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  BRIDGE_NAME,
  BRIDGE_VERSION,
  DEFAULT_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from "./lib/constants.mjs";
import {
  DshAcpClient,
  abortError,
  isObject,
  logStderr,
} from "./lib/dsh-client.mjs";
import { TOOLS, handleToolCall } from "./lib/tools.mjs";

function requestKey(id) {
  return `${typeof id}:${String(id)}`;
}

function validRequestId(id) {
  return typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

export function createMcpHandler(dsh, send) {
  const activeRequests = new Map();

  const result = (id, value) => send({ jsonrpc: "2.0", id, result: value });
  const error = (id, code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });

  async function handleMessage(message) {
    // Validation deliberately lives inside the async handler's try/catch. Null,
    // arrays and malformed messages must never terminate the stdio process.
    try {
      if (!isObject(message) || message.jsonrpc !== "2.0" || typeof message.method !== "string") {
        error(null, -32600, "Invalid Request");
        return;
      }
      const { id, method, params } = message;
      const hasId = Object.hasOwn(message, "id");
      if (hasId && !validRequestId(id)) {
        error(null, -32600, "Invalid Request: id must be a string or finite number");
        return;
      }
      if (params !== undefined && !isObject(params)) {
        if (hasId) error(id, -32602, "Invalid params: expected an object");
        return;
      }

      if (!hasId) {
        if (method === "notifications/cancelled") {
          const requestId = params?.requestId;
          if (!validRequestId(requestId)) return;
          const entry = activeRequests.get(requestKey(requestId));
          // Unknown, malformed and already-completed IDs are intentionally ignored.
          if (entry && entry.method !== "initialize") entry.controller.abort(abortError());
        }
        // initialized and other notifications need no response.
        return;
      }

      const key = requestKey(id);
      if (activeRequests.has(key)) {
        error(id, -32600, "Invalid Request: duplicate active request id");
        return;
      }
      const controller = new AbortController();
      const entry = { controller, method };
      // MCP initialization is not cancellable through notifications/cancelled.
      if (method !== "initialize") activeRequests.set(key, entry);
      const signal = controller.signal;

      try {
        switch (method) {
          case "initialize": {
            const requested = params?.protocolVersion;
            const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested)
              ? requested
              : DEFAULT_PROTOCOL_VERSION;
            result(id, {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: BRIDGE_NAME, version: BRIDGE_VERSION },
              instructions:
                "DSH permission_policy answers explicit ACP permission requests only. Set DSH_PERMISSION_MODE=read-only for a real DSH sandbox. Prompt timeout requests cancellation and is not a fabricated terminal result.",
            });
            break;
          }
          case "ping":
            result(id, {});
            break;
          case "tools/list":
            result(id, { tools: TOOLS });
            break;
          case "tools/call": {
            const toolName = params?.name;
            const toolArgs = params?.arguments === undefined ? {} : params.arguments;
            if (typeof toolName !== "string" || !toolName) {
              error(id, -32602, "Invalid params: tools/call requires a tool name");
              break;
            }
            if (!isObject(toolArgs)) {
              error(id, -32602, "Invalid params: tools/call arguments must be an object");
              break;
            }
            try {
              const data = await handleToolCall(dsh, toolName, toolArgs, signal);
              if (signal.aborted) break;
              result(id, { content: [{ type: "text", text: JSON.stringify(data ?? null, null, 2) }] });
            } catch (toolError) {
              if (signal.aborted || toolError?.name === "AbortError") break;
              result(id, {
                content: [{ type: "text", text: String(toolError?.message || toolError) }],
                isError: true,
              });
            }
            break;
          }
          default:
            error(id, -32601, `Method not found: ${method}`);
        }
      } catch (handlerError) {
        if (!signal.aborted && handlerError?.name !== "AbortError") {
          error(id, -32603, String(handlerError?.message || handlerError));
        }
      } finally {
        if (activeRequests.get(key) === entry) activeRequests.delete(key);
      }
    } catch (invalidMessageError) {
      const id = isObject(message) && validRequestId(message.id) ? message.id : null;
      error(id, -32600, `Invalid Request: ${String(invalidMessageError?.message || invalidMessageError)}`);
    }
  }

  function cancelAll() {
    for (const entry of activeRequests.values()) entry.controller.abort(abortError("MCP bridge is shutting down"));
    activeRequests.clear();
  }

  return { handleMessage, cancelAll, activeRequests };
}

export async function main() {
  const dsh = new DshAcpClient();
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  const handler = createMcpHandler(dsh, send);
  const inputRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  let cleanupPromise = null;

  const cleanup = (exitCode = 0) => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        handler.cancelAll();
        inputRl.close();
        process.stdin.pause();
        await dsh.shutdown({ reason: "MCP bridge is shutting down", clearHistory: true });
        process.exitCode = exitCode;
      })().catch((cleanupError) => {
        logStderr(`Cleanup failed: ${cleanupError?.message || cleanupError}`);
        dsh.destroySync();
        process.exitCode = exitCode || 1;
      });
    }
    return cleanupPromise;
  };

  inputRl.on("line", (line) => {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }
    // Always observe asynchronous handler rejections; never emit an unhandled rejection.
    Promise.resolve(handler.handleMessage(message)).catch((handlerError) => {
      logStderr(`MCP handler failure: ${handlerError?.message || handlerError}`);
      const id = isObject(message) && validRequestId(message.id) ? message.id : null;
      send({ jsonrpc: "2.0", id, error: { code: -32603, message: "Internal error" } });
    });
  });
  inputRl.on("close", () => void cleanup(0));
  process.stdout.on("error", () => void cleanup(0));
  process.on("SIGINT", () => void cleanup(130));
  process.on("SIGTERM", () => void cleanup(143));
  // Async cleanup cannot run from the exit event; this is only a last-resort kill.
  process.on("exit", () => dsh.destroySync());

  await new Promise((resolve) => inputRl.once("close", resolve));
  await cleanup(0);
}

let invokedPath = null;
try {
  invokedPath = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : null;
} catch {
  invokedPath = null;
}
if (invokedPath && invokedPath === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().catch((error) => {
    logStderr(`Fatal bridge error: ${error?.stack || error}`);
    process.exitCode = 1;
  });
}

export { TOOLS, handleToolCall };
