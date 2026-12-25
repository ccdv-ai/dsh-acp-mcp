import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import {
  BRIDGE_NAME,
  BRIDGE_VERSION,
  DEFAULT_CANCEL_GRACE_MS,
  DEFAULT_LIMITS,
  DEFAULT_SHUTDOWN_GRACE_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMER_MS,
  READ_ONLY_TOOL_KINDS,
  TERMINAL_TOOL_STATUSES,
} from "./constants.mjs";

const INITIALIZE_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 30_000;

export function logStderr(message) {
  process.stderr.write(`[${BRIDGE_NAME}] ${message}\n`);
}

export function extractText(content, maxChars = DEFAULT_LIMITS.maxTurnTextChars) {
  const bound = Math.max(0, Number.isFinite(maxChars) ? maxChars : DEFAULT_LIMITS.maxTurnTextChars);
  const pieces = [];
  const stack = [[content, 0]];
  const seen = new Set();
  let length = 0;
  while (stack.length && length < bound + 1) {
    const [item, depth] = stack.pop();
    if (item === null || item === undefined || depth > 64) continue;
    if (typeof item === "string") {
      pieces.push(item);
      length += item.length;
    } else if (Array.isArray(item)) {
      if (seen.has(item)) continue;
      seen.add(item);
      for (let index = Math.min(item.length, 10000) - 1; index >= 0; index--) {
        stack.push([item[index], depth + 1]);
      }
    } else if (typeof item === "object") {
      if (seen.has(item)) continue;
      seen.add(item);
      if (item.type === "text" && typeof item.text === "string") {
        pieces.push(item.text);
        length += item.text.length;
      } else if (item.content !== undefined) {
        stack.push([item.content, depth + 1]);
      }
    }
  }
  return pieces.join("");
}

export function abortError(message = "The MCP request was cancelled") {
  const error = new Error(message);
  error.name = "AbortError";
  error.code = "ABORT_ERR";
  return error;
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason || abortError();
}

export async function raceWithSignal(promise, signal) {
  if (!signal) return promise;
  throwIfAborted(signal);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason || abortError());
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function waitForExit(proc, timeoutMs) {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) return true;
  let timer;
  let onExit;
  const exited = proc.__dshExitPromise || new Promise((resolve) => {
    onExit = () => resolve(true);
    proc.once("exit", onExit);
  });
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, timeoutMs));
  });
  try {
    return Boolean(await Promise.race([exited, expired]));
  } finally {
    clearTimeout(timer);
    if (onExit) proc.off("exit", onExit);
  }
}

function validTimer(value, fallback) {
  return Number.isInteger(value) && value >= 0 && value <= MAX_TIMER_MS ? value : fallback;
}

function killProcessTreeWindows(pid) {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    try {
      const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
        stdio: "ignore",
        windowsHide: true,
      });
      killer.once("error", () => resolve());
      killer.once("close", () => resolve());
    } catch {
      resolve();
    }
  });
}

function quoteWindowsShellCommand(command) {
  if (process.platform !== "win32") return command;
  if (!/\s/.test(command) || (command.startsWith('"') && command.endsWith('"'))) return command;
  return `"${command}"`;
}

function dshCliExists(cliPath) {
  if (!cliPath) return false;
  if (fs.existsSync(cliPath)) return true;
  // Plain Node.js cannot stat entries inside an Electron .asar archive,
  // whereas Electron (ELECTRON_RUN_AS_NODE=1) resolves them at runtime.
  const match = /^(.*?\.asar)[\\/].+$/i.exec(cliPath);
  if (!match) return false;
  try {
    return fs.statSync(match[1]).isFile();
  } catch {
    return false;
  }
}

/** Resolve the executable without ever invoking a shell for an explicit path. */
export function resolveDshLaunch(env = process.env) {
  const baseEnv = { ...env };
  if (env.DSH_CMD) {
    const command = env.DSH_CMD;
    const shell = process.platform === "win32" && /\.(cmd|bat)$/i.test(command);
    return {
      command: shell ? quoteWindowsShellCommand(command) : command,
      args: ["--profile", "acp"],
      env: baseEnv,
      shell,
    };
  }

  const defaultExe = process.platform === "win32" && env.LOCALAPPDATA
    ? path.join(env.LOCALAPPDATA, "Programs", "DeepSeek Harness", "DeepSeek Harness.exe")
    : "";
  const exe = env.DSH_EXE || defaultExe;
  const cli = env.DSH_CLI || (exe
    ? path.join(
        path.dirname(exe),
        "resources",
        "app.asar",
        "dsh",
        "node_modules",
        "@deepseek-ai",
        "dsh-desktop-host",
        "lib",
        "cli.js"
      )
    : "");

  if (exe && fs.existsSync(exe)) {
    if (!dshCliExists(cli)) {
      throw new Error(
        `DSH executable found at ${exe}, but its ACP CLI was not found at ${cli || "(unknown path)"}. ` +
          "Set DSH_CLI to the installed dsh-desktop-host/lib/cli.js or set DSH_CMD to a dsh executable."
      );
    }
    return {
      command: exe,
      args: ["--expose-internals", cli, "--profile", "acp"],
      env: { ...baseEnv, ELECTRON_RUN_AS_NODE: "1" },
      shell: false,
    };
  }

  if (env.DSH_EXE || env.DSH_CLI) {
    throw new Error(
      `The configured DSH runtime is unavailable (DSH_EXE=${env.DSH_EXE || "(unset)"}, ` +
        `DSH_CLI=${env.DSH_CLI || "(unset)"}). Fix these overrides or use DSH_CMD.`
    );
  }

  return {
    command: "dsh",
    args: ["--profile", "acp"],
    env: baseEnv,
    shell: process.platform === "win32",
  };
}

export class DshAcpClient {
  constructor(options = {}) {
    this.launchResolver = options.launchResolver || resolveDshLaunch;
    this.spawn = options.spawn || spawn;
    this.limits = { ...DEFAULT_LIMITS, ...(options.limits || {}) };
    const envTimer = (name) => {
      const raw = process.env[name];
      return raw !== undefined && raw !== "" ? Number(raw) : undefined;
    };
    this.cancelGraceMs = validTimer(
      options.cancelGraceMs ?? envTimer("DSH_ACP_CANCEL_GRACE_MS"),
      DEFAULT_CANCEL_GRACE_MS
    );
    this.shutdownGraceMs = validTimer(
      options.shutdownGraceMs ?? envTimer("DSH_ACP_SHUTDOWN_GRACE_MS"),
      DEFAULT_SHUTDOWN_GRACE_MS
    );
    this.proc = null;
    this.generation = 0;
    this.nextId = 1;
    this.pending = new Map();
    this.initPromise = null;
    this.stoppingPromise = null;
    this.pendingClearHistory = false;
    this.cleanups = new WeakMap();
    this.processes = new Set();
    this.activeSessions = new Map();
    this.activeTurns = new Map();
    this.lastTurns = new Map();
    this.turnsById = new Map();
    this.sessionLocks = new Map();
    this.nextTurnId = 1;
  }

  async ensureStarted(signal) {
    throwIfAborted(signal);
    while (this.stoppingPromise) {
      await this.stoppingPromise;
      throwIfAborted(signal);
    }
    if (!this.initPromise) this.initPromise = this._startAndInitialize();
    const pending = this.initPromise;
    let result;
    try {
      result = await pending;
    } catch (error) {
      if (this.initPromise === pending) this.initPromise = null;
      throw error;
    }
    throwIfAborted(signal);
    return result;
  }

  async _startAndInitialize() {
    const launch = this.launchResolver();
    logStderr(`Starting DSH ACP: ${launch.command} ${launch.args.join(" ")}`);
    const generation = ++this.generation;
    let proc;
    let rl;
    try {
      proc = this.spawn(launch.command, launch.args, {
        env: launch.env,
        shell: launch.shell,
        stdio: ["pipe", "pipe", "pipe"],
      });
      this.processes.add(proc);
      this.proc = proc;
      this.activeSessions.clear();
      rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
      proc.__dshRl = rl;
      proc.__dshGeneration = generation;
      proc.__dshInitialized = false;
      proc.__dshExitPromise = new Promise((resolve) => {
        let settled = false;
        const done = () => {
          if (settled) return;
          settled = true;
          resolve(true);
        };
        proc.once("exit", done);
        proc.once("close", done);
        proc.once("error", (error) => {
          if (!proc.pid) done(error);
        });
      });

      const onLine = (line) => {
        if (!line.trim()) return;
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          logStderr("Ignored malformed JSON from DSH ACP");
          return;
        }
        Promise.resolve(this._handleMessage(message, proc)).catch((error) => {
          logStderr(`Failed to handle DSH ACP message: ${error?.message || error}`);
        });
      };
      rl.on("line", onLine);
      const onStderr = (chunk) => {
        const text = String(chunk).trim();
        if (text) logStderr(`DSH: ${text}`);
      };
      const onError = (error) => {
        logStderr(`DSH ACP process error: ${error.message}`);
        this._rejectAllPending(error, proc);
      };
      const onStdinError = (error) => {
        // Writable errors (for example EPIPE) arrive asynchronously after write().
        logStderr(`DSH ACP stdin error: ${error.message}`);
        this._rejectAllPending(error, proc);
      };
      const onExit = (code, signal) => {
        logStderr(`DSH ACP process exited (code=${code}, signal=${signal})`);
        const error = new Error(`DSH ACP process exited (code=${code}, signal=${signal})`);
        error.code = "DSH_PROCESS_EXIT";
        this._rejectAllPending(error, proc);
        this.processes.delete(proc);
        if (this.proc === proc) {
          this.proc = null;
          if (proc.__dshInitialized) this.initPromise = null;
          this.activeSessions.clear();
        }
      };
      proc.__dshHandlers = { onLine, onStderr, onError, onStdinError, onExit };
      proc.stderr.on("data", onStderr);
      proc.stdin.on("error", onStdinError);
      proc.on("error", onError);
      proc.on("exit", onExit);

      const result = await this._sendRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
          clientInfo: { name: BRIDGE_NAME, version: BRIDGE_VERSION },
        },
        { proc, timeoutMs: INITIALIZE_TIMEOUT_MS }
      );
      if (this.proc !== proc) throw new Error("DSH ACP process changed during initialization");
      proc.__dshInitialized = true;
      return result;
    } catch (error) {
      if (this.proc === proc) {
        this.proc = null;
        this.activeSessions.clear();
      }
      await this._cleanupProcess(proc, {
        reason: `DSH ACP initialization failed: ${error?.message || error}`,
        graceMs: 0,
        clearHistory: true,
      });
      throw error;
    }
  }

  _write(message, proc = this.proc) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null || !proc.stdin?.writable) {
      throw new Error("DSH ACP process is not available");
    }
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  }

  _sendNotification(method, params, proc = this.proc) {
    this._write({ jsonrpc: "2.0", method, params }, proc);
  }

  _sendRequest(method, params, { proc = this.proc, timeoutMs = REQUEST_TIMEOUT_MS } = {}) {
    if (!proc) return Promise.reject(new Error("DSH ACP process is not running"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const entry = { resolve, reject, proc, method, timer: null };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (this.pending.get(id) !== entry) return;
          this.pending.delete(id);
          const error = new Error(`DSH ACP request timed out after ${timeoutMs}ms: ${method}`);
          error.code = "ACP_REQUEST_TIMEOUT";
          reject(error);
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      try {
        this._write({ jsonrpc: "2.0", id, method, params }, proc);
      } catch (error) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }

  _rejectAllPending(error, proc = null) {
    for (const [id, entry] of this.pending) {
      if (proc && entry.proc !== proc) continue;
      clearTimeout(entry.timer);
      this.pending.delete(id);
      entry.reject(error);
    }
  }

  async _handleMessage(message, proc) {
    if (!isObject(message)) return;
    if (message.id !== undefined && message.id !== null && !message.method) {
      const entry = this.pending.get(message.id);
      if (!entry || entry.proc !== proc) return;
      this.pending.delete(message.id);
      clearTimeout(entry.timer);
      if (message.error) {
        const error = new Error(
          `DSH ACP error (${message.error.code ?? "?"}): ${message.error.message || JSON.stringify(message.error)}`
        );
        error.code = message.error.code;
        entry.reject(error);
      } else {
        entry.resolve(message.result);
      }
      return;
    }

    // Responses are routed by (connection, id) above. Notifications below are
    // associated only with a turn owned by this exact connection, so a draining
    // or obsolete child can never mutate its replacement's turns.
    if (message.method === "session/update") {
      this._handleSessionUpdate(message.params, proc);
      return;
    }
    if (message.method === "session/request_permission" && message.id !== undefined) {
      this._handlePermissionRequest(message.id, message.params, proc);
      return;
    }
    if (message.id !== undefined && message.method) {
      this._write(
        {
          jsonrpc: "2.0",
          id: message.id,
          error: { code: -32601, message: `Unsupported client method: ${message.method}` },
        },
        proc
      );
    }
  }

  _handleSessionUpdate(params, proc = this.proc) {
    const sessionId = params?.sessionId;
    const update = params?.update;
    if (!sessionId || !update) return;
    const turn = this.activeTurns.get(sessionId);
    if (!turn || turn.proc !== proc) return;
    turn.lastUpdateAt = Date.now();
    const kind = update.sessionUpdate;
    if (kind === "agent_message_chunk") {
      this._appendCapped(
        turn,
        "text",
        extractText(update.content, this.limits.maxTurnTextChars),
        "maxTurnTextChars",
        "textTruncated"
      );
    } else if (kind === "agent_thought_chunk") {
      this._appendCapped(
        turn,
        "thoughts",
        extractText(update.content, this.limits.maxThoughtChars),
        "maxThoughtChars",
        "thoughtsTruncated"
      );
    } else if (kind === "tool_call") {
      const rawId = update.toolCallId === undefined || update.toolCallId === null
        ? `tc_${turn.nextToolCallId++}`
        : String(update.toolCallId);
      if (rawId.length > this.limits.maxToolCallIdChars) {
        turn.toolCallsTruncated = true;
        return;
      }
      const id = rawId;
      const existing = turn.toolCalls.get(id);
      if (!existing && turn.toolCalls.size >= this.limits.maxToolCallsPerTurn) {
        turn.toolCallsTruncated = true;
        return;
      }
      const next = existing ? { ...existing, toolCallId: id } : { toolCallId: id, title: "", kind: "", status: "" };
      if (update.title !== undefined && update.title !== null) next.title = this._boundedMetadata(update.title);
      if (update.kind !== undefined && update.kind !== null) next.kind = this._boundedMetadata(update.kind);
      if (update.status !== undefined && update.status !== null) next.status = this._boundedMetadata(update.status);
      turn.toolCalls.set(id, next);
    } else if (kind === "tool_call_update") {
      const id =
        update.toolCallId === undefined || update.toolCallId === null
          ? ""
          : String(update.toolCallId);
      if (!id || id.length > this.limits.maxToolCallIdChars) {
        turn.toolCallsTruncated = true;
        return;
      }
      const existing = turn.toolCalls.get(id);
      if (!existing) {
        if (turn.toolCalls.size >= this.limits.maxToolCallsPerTurn) {
          turn.toolCallsTruncated = true;
          return;
        }
        turn.toolCalls.set(id, { toolCallId: id });
      }
      const target = turn.toolCalls.get(id);
      if (update.title !== undefined && update.title !== null) target.title = this._boundedMetadata(update.title);
      if (update.kind !== undefined && update.kind !== null) target.kind = this._boundedMetadata(update.kind);
      if (update.status !== undefined && update.status !== null) target.status = this._boundedMetadata(update.status);
    }
  }

  _boundedMetadata(value) {
    if (typeof value !== "string") return "";
    const limit = Math.max(0, this.limits.maxToolMetadataChars);
    return value.length > limit ? value.slice(0, limit) : value;
  }

  _materializeCapped(turn, field, limitName) {
    const buf = turn[`_${field}Buf`];
    if (!buf) return "";
    if (buf.chunks.length === 0) return "";
    const limit = Math.max(0, this.limits[limitName]);
    if (buf.chunks.length > 1) {
      const joined = buf.chunks.join("");
      buf.chunks = joined.length > limit ? [joined.slice(joined.length - limit)] : [joined];
      buf.len = buf.chunks[0].length;
    } else if (buf.len > limit) {
      buf.chunks[0] = buf.chunks[0].slice(buf.len - limit);
      buf.len = buf.chunks[0].length;
    }
    return buf.chunks[0];
  }

  _appendCapped(turn, field, addition, limitName, flag) {
    if (!addition) return;
    const limit = Math.max(0, this.limits[limitName]);
    turn[`${field}TotalChars`] = (turn[`${field}TotalChars`] || 0) + addition.length;
    if (limit === 0) {
      turn[flag] = true;
      return;
    }
    const buf = turn[`_${field}Buf`];
    buf.chunks.push(addition);
    buf.len += addition.length;
    if (buf.len > limit) {
      turn[flag] = true;
      // Compact lazily (amortized O(1) appends) when buffer exceeds 2x limit.
      if (buf.len >= limit * 2) {
        const joined = buf.chunks.join("");
        const tail = joined.slice(joined.length - limit);
        buf.chunks = [tail];
        buf.len = tail.length;
      }
    }
  }

  _recordDeniedPermission(turn, toolCall) {
    if (!turn) return;
    if (turn.deniedPermissions.length >= this.limits.maxDeniedPermissionsPerTurn) {
      turn.deniedPermissionsTruncated = true;
      return;
    }
    turn.deniedPermissions.push({
      title: this._boundedMetadata(toolCall.title),
      kind: this._boundedMetadata(toolCall.kind) || "unknown",
      toolCallId: this._boundedMetadata(toolCall.toolCallId),
    });
  }

  _handlePermissionRequest(id, params, proc = this.proc) {
    const sessionId = params?.sessionId;
    const requestedCall = isObject(params?.toolCall) ? params.toolCall : {};
    const options = Array.isArray(params?.options) ? params.options : [];
    const turn = sessionId ? this.activeTurns.get(sessionId) : null;
    const validTurn = turn?.proc === proc ? turn : null;
    const recordedCall = validTurn?.toolCalls.get(
      requestedCall.toolCallId === undefined || requestedCall.toolCallId === null
        ? undefined
        : String(requestedCall.toolCallId)
    ) || {};
    const toolCall = { ...recordedCall };
    for (const [key, value] of Object.entries(requestedCall)) {
      if (value !== undefined && value !== null) toolCall[key] = value;
    }
    if (this.proc !== proc) {
      // A draining/obsolete process gets no new grants; answer to unblock it.
      try {
        this._write({ jsonrpc: "2.0", id, result: { outcome: { outcome: "cancelled" } } }, proc);
      } catch {
        // Cleanup will terminate a process whose stdin is already unusable.
      }
      return;
    }
    // With no owning turn, fail closed rather than allowing autonomous requests.
    const policy = validTurn?.permissionPolicy || "reject";
    const toolKind = String(toolCall.kind || "").toLowerCase();
    const allowed =
      policy === "allow_once" || (policy === "read_only" && READ_ONLY_TOOL_KINDS.has(toolKind));
    const desiredKind = allowed ? "allow_once" : "reject_once";
    const option = options.find((candidate) => candidate?.kind === desiredKind);

    if (!allowed) this._recordDeniedPermission(validTurn, toolCall);
    let outcome = { outcome: "cancelled" };
    if (option && typeof option.optionId === "string") {
      // Deliberately never fall back to allow_always or reject_always.
      outcome = { outcome: "selected", optionId: option.optionId };
    }
    this._write(
      { jsonrpc: "2.0", id, result: { outcome } },
      proc
    );
  }

  _normalizeCwd(cwd, { required = false, fallback = null } = {}) {
    const value = cwd === undefined || cwd === null ? fallback : cwd;
    if (value === undefined || value === null) {
      if (required) {
        throw new Error("cwd is required and must be an absolute path when resuming an inactive session");
      }
      return null;
    }
    if (typeof value !== "string" || value.trim() === "" || !path.isAbsolute(value)) {
      throw new Error(`cwd must be an absolute path: ${String(value)}`);
    }
    return path.normalize(value);
  }

  async _withSessionLock(sessionId, operation) {
    const previous = this.sessionLocks.get(sessionId) || Promise.resolve();
    let release;
    const current = new Promise((resolve) => {
      release = resolve;
    });
    this.sessionLocks.set(sessionId, current);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.sessionLocks.get(sessionId) === current) this.sessionLocks.delete(sessionId);
    }
  }

  async sessionNew(cwd, model, reasoningEffort, signal) {
    const resolvedCwd = this._normalizeCwd(cwd, { fallback: process.cwd() });
    throwIfAborted(signal);
    await this.ensureStarted(signal);
    const proc = this.proc;
    const { sessionId, session } = await this._createSessionOnProcess(proc, resolvedCwd, signal);
    try {
      return await this._withSessionLock(sessionId, async () => {
        await this.ensureStarted(signal);
        if (this.proc !== proc || this.activeSessions.get(sessionId) !== session) {
          throw new Error(`Session ${sessionId} was stopped during preparation`);
        }
        if (this.activeTurns.has(sessionId)) throw new Error(`Session ${sessionId} already has a prompt in progress`);
        await this._applySessionConfig(proc, sessionId, model, reasoningEffort, signal);
        throwIfAborted(signal);
        return this._sessionInfo(sessionId, session);
      });
    } catch (error) {
      if (this.activeSessions.get(sessionId) === session && !this.activeTurns.has(sessionId)) {
        this.activeSessions.delete(sessionId);
        await this._closeSessionBestEffort(proc, sessionId);
      }
      throw error;
    }
  }

  async _closeSessionBestEffort(proc, sessionId) {
    if (!proc || proc.exitCode !== null || proc.signalCode !== null) return;
    try {
      await this._sendRequest("session/close", { sessionId }, { proc, timeoutMs: REQUEST_TIMEOUT_MS });
    } catch {
      // Best effort: the original error or cancellation is more useful.
    }
  }

  async _createSessionOnProcess(proc, cwd, signal) {
    const pending = this._sendRequest("session/new", { cwd, mcpServers: [] }, { proc, timeoutMs: REQUEST_TIMEOUT_MS });
    let result;
    try {
      result = await raceWithSignal(pending, signal);
    } catch (error) {
      if (signal?.aborted) {
        pending.then(async (late) => {
          const sid = late?.sessionId;
          if (typeof sid === "string" && sid) await this._closeSessionBestEffort(proc, sid);
        }, () => {});
      }
      throw error;
    }
    const sessionId = result?.sessionId;
    if (typeof sessionId !== "string" || !sessionId) throw new Error("ACP session/new returned no sessionId");
    const session = { cwd, configOptions: result.configOptions || [], proc, generation: proc.__dshGeneration };
    if (this.proc !== proc) {
      await this._closeSessionBestEffort(proc, sessionId);
      throw new Error("DSH ACP process changed during session creation");
    }
    this.activeSessions.set(sessionId, session);
    if (signal?.aborted) {
      this.activeSessions.delete(sessionId);
      await this._closeSessionBestEffort(proc, sessionId);
      throw signal.reason || abortError();
    }
    return { sessionId, session };
  }

  async _resumeSessionOnProcess(proc, sessionId, cwd, signal) {
    const pending = this._sendRequest(
      "session/resume",
      { sessionId, cwd, mcpServers: [] },
      { proc, timeoutMs: REQUEST_TIMEOUT_MS }
    );
    let result;
    try {
      result = await raceWithSignal(pending, signal);
    } catch (error) {
      if (signal?.aborted) pending.then(() => this._closeSessionBestEffort(proc, sessionId), () => {});
      throw error;
    }
    const session = { cwd, configOptions: result?.configOptions || [], proc, generation: proc.__dshGeneration };
    if (this.proc !== proc) {
      await this._closeSessionBestEffort(proc, sessionId);
      throw new Error("DSH ACP process changed during session resume");
    }
    this.activeSessions.set(sessionId, session);
    if (signal?.aborted) {
      this.activeSessions.delete(sessionId);
      await this._closeSessionBestEffort(proc, sessionId);
      throw signal.reason || abortError();
    }
    return session;
  }

  _sessionInfo(sessionId, session) {
    return {
      sessionId,
      cwd: session.cwd,
      configOptions: session.configOptions || [],
      activeInProcess: this.activeSessions.get(sessionId) === session,
    };
  }

  async sessionList(cwd, cursor, signal) {
    const resolvedCwd = this._normalizeCwd(cwd);
    if (cursor !== undefined && (typeof cursor !== "string" || !cursor)) {
      throw new Error("cursor must be a non-empty string");
    }
    throwIfAborted(signal);
    await this.ensureStarted(signal);
    const params = {};
    if (resolvedCwd) params.cwd = resolvedCwd;
    if (cursor) params.cursor = cursor;
    const result = await raceWithSignal(
      this._sendRequest("session/list", params, {
        proc: this.proc,
        timeoutMs: REQUEST_TIMEOUT_MS,
      }),
      signal
    );
    throwIfAborted(signal);
    return result;
  }

  async sessionResume(sessionId, cwd, signal) {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("session_id is required");
    return this._withSessionLock(sessionId, async () => {
      const active = this.activeSessions.get(sessionId);
      if (active && this.activeTurns.has(sessionId)) {
        throw new Error(`Session ${sessionId} already has a prompt in progress`);
      }
      if (active && this.proc && active.proc !== this.proc) {
        throw new Error(`Session ${sessionId} is not active in the current DSH ACP process`);
      }
      const resolvedCwd = this._normalizeCwd(cwd, {
        required: !active,
        fallback: active?.cwd,
      });
      throwIfAborted(signal);
      await this.ensureStarted(signal);
      const proc = this.proc;
      if (this.activeSessions.get(sessionId)?.proc === proc) {
        return this._sessionInfo(sessionId, this.activeSessions.get(sessionId));
      }
      const session = await this._resumeSessionOnProcess(proc, sessionId, resolvedCwd, signal);
      return this._sessionInfo(sessionId, session);
    });
  }

  async setConfigOption(sessionId, configId, value, signal) {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("session_id is required");
    if (typeof configId !== "string" || !configId) throw new Error("config_id is required");
    if (typeof value !== "string") throw new Error("value must be a string");
    return this._withSessionLock(sessionId, async () => {
      if (
        (configId === "model" || configId === "reasoning_effort") &&
        this.activeTurns.has(sessionId)
      ) {
        throw new Error(`Cannot change ${configId} while session ${sessionId} has a prompt in progress`);
      }
      throwIfAborted(signal);
      await this.ensureStarted(signal);
      return this._setConfigOptionOnProcess(this.proc, sessionId, configId, value, signal);
    });
  }

  async _setConfigOptionOnProcess(proc, sessionId, configId, value, signal) {
    const session = this.activeSessions.get(sessionId);
    if (!session || session.proc !== proc) throw new Error(`Session ${sessionId} is not active in this process`);
    if (
      (configId === "model" || configId === "reasoning_effort") &&
      this.activeTurns.has(sessionId)
    ) {
      throw new Error(`Cannot change ${configId} while session ${sessionId} has a prompt in progress`);
    }
    const result = await raceWithSignal(
      this._sendRequest(
        "session/set_config_option",
        { sessionId, configId, value },
        { proc, timeoutMs: REQUEST_TIMEOUT_MS }
      ),
      signal
    );
    throwIfAborted(signal);
    session.configOptions = result?.configOptions || session.configOptions;
    return this._sessionInfo(sessionId, session);
  }

  async _applySessionConfig(proc, sessionId, model, reasoningEffort, signal) {
    if (this.activeTurns.has(sessionId)) throw new Error(`Session ${sessionId} already has a prompt in progress`);
    if (model !== undefined) await this._setConfigOptionOnProcess(proc, sessionId, "model", model, signal);
    if (this.activeTurns.has(sessionId)) throw new Error(`Session ${sessionId} already has a prompt in progress`);
    if (reasoningEffort !== undefined) {
      await this._setConfigOptionOnProcess(proc, sessionId, "reasoning_effort", reasoningEffort, signal);
    }
  }

  async _admitTurn(options, signal) {
    throwIfAborted(signal);
    if (
      options.sessionId &&
      !(this.proc && this.activeSessions.get(options.sessionId)?.proc === this.proc)
    ) {
      // Reject an impossible inactive resume before spawning a child process.
      this._normalizeCwd(options.cwd, { required: true });
    }
    await this.ensureStarted(signal);
    const requestedSid = options.sessionId;
    if (requestedSid) {
      return this._withSessionLock(requestedSid, async () => {
        await this.ensureStarted(signal);
        const proc = this.proc;
        // This check deliberately precedes resume and every configuration mutation.
        if (this.activeTurns.has(requestedSid)) {
          throw new Error(`Session ${requestedSid} already has a prompt in progress`);
        }
        let owned = false;
        try {
          const current = this.activeSessions.get(requestedSid);
          if (!current || current.proc !== proc) {
            const resolvedCwd = this._normalizeCwd(options.cwd, { required: true });
            throwIfAborted(signal);
            await this._resumeSessionOnProcess(proc, requestedSid, resolvedCwd, signal);
            owned = true;
          }
          await this._applySessionConfig(proc, requestedSid, options.model, options.reasoningEffort, signal);
          if (this.proc !== proc || this.activeSessions.get(requestedSid)?.proc !== proc) {
            throw new Error(`Session ${requestedSid} was stopped during preparation`);
          }
          if (this.activeTurns.has(requestedSid)) {
            throw new Error(`Session ${requestedSid} already has a prompt in progress`);
          }
          throwIfAborted(signal);
          return { sid: requestedSid, turn: this._createTurn(requestedSid, options.permissionPolicy, signal, proc) };
        } catch (error) {
          if (owned && !this.activeTurns.has(requestedSid) && this.activeSessions.get(requestedSid)?.proc === proc) {
            this.activeSessions.delete(requestedSid);
            await this._closeSessionBestEffort(proc, requestedSid);
          }
          throw error;
        }
      });
    }
    const cwd = this._normalizeCwd(options.cwd, { fallback: process.cwd() });
    const proc = this.proc;
    const { sessionId: sid, session } = await this._createSessionOnProcess(proc, cwd, signal);
    return this._withSessionLock(sid, async () => {
      let created = false;
      try {
        await this.ensureStarted(signal);
        if (this.proc !== proc || this.activeSessions.get(sid) !== session) {
          throw new Error(`Session ${sid} was stopped during preparation`);
        }
        if (this.activeTurns.has(sid)) throw new Error(`Session ${sid} already has a prompt in progress`);
        await this._applySessionConfig(proc, sid, options.model, options.reasoningEffort, signal);
        if (this.proc !== proc || this.activeSessions.get(sid) !== session) {
          throw new Error(`Session ${sid} was stopped during preparation`);
        }
        if (this.activeTurns.has(sid)) throw new Error(`Session ${sid} already has a prompt in progress`);
        throwIfAborted(signal);
        const turn = this._createTurn(sid, options.permissionPolicy, signal, proc);
        created = true;
        return { sid, turn };
      } catch (error) {
        if (!created && !this.activeTurns.has(sid) && this.activeSessions.get(sid) === session) {
          this.activeSessions.delete(sid);
          await this._closeSessionBestEffort(proc, sid);
        }
        throw error;
      }
    });
  }

  _createTurn(sessionId, permissionPolicy, signal, proc = this.proc) {
    if (!proc) throw new Error("DSH ACP process is not available");
    const now = Date.now();
    const turn = {
      sessionId,
      turnId: `turn_${this.nextTurnId++}`,
      proc,
      generation: proc.__dshGeneration,
      permissionPolicy,
      status: "running",
      startedAt: now,
      lastUpdateAt: now,
      finishedAt: null,
      _textBuf: { chunks: [], len: 0 },
      textTotalChars: 0,
      _thoughtsBuf: { chunks: [], len: 0 },
      thoughtsTotalChars: 0,
      textTruncated: false,
      thoughtsTruncated: false,
      toolCalls: new Map(),
      toolCallsTruncated: false,
      nextToolCallId: 1,
      deniedPermissions: [],
      deniedPermissionsTruncated: false,
      cancelRequested: false,
      cancelReason: null,
      stopReason: null,
      error: null,
      timeoutTimer: null,
      cancelTimer: null,
      abortListener: null,
      signal,
      donePromise: null,
    };
    const client = this;
    Object.defineProperties(turn, {
      text: {
        enumerable: true,
        get() {
          return client._materializeCapped(this, "text", "maxTurnTextChars");
        },
        set(value) {
          const str = typeof value === "string" ? value : "";
          this._textBuf = { chunks: str ? [str] : [], len: str.length };
        },
      },
      thoughts: {
        enumerable: true,
        get() {
          return client._materializeCapped(this, "thoughts", "maxThoughtChars");
        },
        set(value) {
          const str = typeof value === "string" ? value : "";
          this._thoughtsBuf = { chunks: str ? [str] : [], len: str.length };
        },
      },
    });
    this.activeTurns.set(sessionId, turn);
    this.lastTurns.set(sessionId, turn);
    this.turnsById.set(turn.turnId, turn);
    this._evictTurns();
    return turn;
  }

  _evictTurns() {
    const maximum = Math.max(0, Number.isFinite(this.limits.maxStoredTurns) ? this.limits.maxStoredTurns : 0);
    for (const [turnId, turn] of this.turnsById) {
      if (this.turnsById.size <= maximum) break;
      if (this.activeTurns.get(turn.sessionId) === turn) continue;
      this.turnsById.delete(turnId);
      if (this.lastTurns.get(turn.sessionId) === turn) this.lastTurns.delete(turn.sessionId);
    }
  }

  _clearTurnTimers(turn) {
    clearTimeout(turn.timeoutTimer);
    clearTimeout(turn.cancelTimer);
    turn.timeoutTimer = null;
    turn.cancelTimer = null;
    if (turn.signal && turn.abortListener) {
      turn.signal.removeEventListener("abort", turn.abortListener);
      turn.abortListener = null;
    }
    turn.signal = null;
  }

  _requestTurnCancellation(turn, reason, { scheduleGrace = true } = {}) {
    if (!turn || turn.finishedAt || this.activeTurns.get(turn.sessionId) !== turn) return false;
    if (!turn.cancelRequested) {
      turn.cancelRequested = true;
      turn.cancelReason = reason;
      turn.lastUpdateAt = Date.now();
    }
    let writeError = null;
    try {
      this._sendNotification("session/cancel", { sessionId: turn.sessionId }, turn.proc);
    } catch (error) {
      writeError = error;
      turn.error = String(error?.message || error);
    }
    if (scheduleGrace && !turn.cancelTimer) {
      turn.cancelTimer = setTimeout(() => {
        if (turn.finishedAt) return;
        const error = new Error(
          `Cancellation was not confirmed within ${this.cancelGraceMs}ms; stopping the DSH ACP process`
        );
        error.code = "ACP_CANCEL_UNCONFIRMED";
        turn.error = error.message;
        logStderr(error.message);
        const stopping = this.proc === turn.proc
          ? this.shutdown({ reason: error.message, clearHistory: false })
          : this._cleanupProcess(turn.proc, { reason: error.message, graceMs: 0, clearHistory: false });
        Promise.resolve(stopping).catch((stopError) => {
          logStderr(`Failed to stop unresponsive DSH ACP process: ${stopError?.message || stopError}`);
        });
      }, this.cancelGraceMs);
    }
    if (writeError) throw writeError;
    return true;
  }

  _runTurnPromise(turn, prompt, timeoutMs, signal) {
    const proc = turn.proc;
    const promise = this._sendRequest(
      "session/prompt",
      { sessionId: turn.sessionId, prompt: [{ type: "text", text: prompt }] },
      { proc, timeoutMs: 0 }
    ).then(
      (result) => {
        this._clearTurnTimers(turn);
        turn.finishedAt = Date.now();
        turn.stopReason = result?.stopReason || "end_turn";
        // A cancellation request is not proof of cancellation. Trust the ACP result.
        turn.status = turn.stopReason === "cancelled" ? "cancelled" : "completed";
        if (this.activeTurns.get(turn.sessionId) === turn) this.activeTurns.delete(turn.sessionId);
        turn.proc = null;
        this._evictTurns();
        return result;
      },
      (error) => {
        this._clearTurnTimers(turn);
        turn.finishedAt = Date.now();
        turn.error = String(error?.message || error);
        turn.status = "error";
        if (this.activeTurns.get(turn.sessionId) === turn) this.activeTurns.delete(turn.sessionId);
        turn.proc = null;
        this._evictTurns();
        throw error;
      }
    );
    turn.donePromise = promise.then(
      () => undefined,
      () => undefined
    );
    if (timeoutMs > 0) {
      turn.timeoutTimer = setTimeout(() => {
        try {
          this._requestTurnCancellation(turn, "timeout");
        } catch (error) {
          turn.error = String(error?.message || error);
          logStderr(`Failed to request cancellation after timeout: ${error?.message || error}`);
        }
      }, timeoutMs);
    }
    if (signal) {
      turn.abortListener = () => {
        try {
          this._requestTurnCancellation(turn, "mcp_cancelled");
        } catch (error) {
          logStderr(`Failed to cancel turn after MCP cancellation: ${error?.message || error}`);
        }
      };
      if (signal.aborted) turn.abortListener();
      else signal.addEventListener("abort", turn.abortListener, { once: true });
    }
    return promise;
  }

  _formatTurnStatus(
    turn,
    { includeThoughts = false, includeToolCalls = true, maxChars = 20_000 } = {}
  ) {
    const elapsedMs = (turn.finishedAt ?? Date.now()) - turn.startedAt;
    const allTools = Array.from(turn.toolCalls.values());
    const activeTools = allTools.filter(
      (toolCall) => !TERMINAL_TOOL_STATUSES.has(String(toolCall.status || "").toLowerCase())
    );
    const out = {
      sessionId: turn.sessionId,
      turnId: turn.turnId,
      status: !turn.finishedAt && turn.cancelRequested ? "cancelling" : turn.status,
      cancelRequested: turn.cancelRequested,
      cancelReason: turn.cancelReason,
      elapsedMs,
      startedAt: new Date(turn.startedAt).toISOString(),
      lastUpdateAt: new Date(turn.lastUpdateAt).toISOString(),
      totalResponseChars: turn.textTotalChars,
      retainedResponseChars: turn.text.length,
    };
    if (turn.finishedAt) out.finishedAt = new Date(turn.finishedAt).toISOString();
    if (turn.stopReason) out.stopReason = turn.stopReason;
    if (turn.error) out.error = turn.error;
    if (maxChars > 0 && turn.text.length > maxChars) {
      out.response = turn.text.slice(-maxChars);
      out.responseTruncated = true;
    } else {
      out.response = turn.text;
    }
    if (turn.textTruncated) out.responseTruncated = true;
    if (includeThoughts && turn.thoughts) {
      out.thoughts = maxChars > 0 ? turn.thoughts.slice(-maxChars) : turn.thoughts;
      if (turn.thoughtsTruncated || (maxChars > 0 && turn.thoughts.length > maxChars)) {
        out.thoughtsTruncated = true;
      }
    }
    if (includeToolCalls && allTools.length > 0) out.toolCalls = allTools;
    if (includeToolCalls && activeTools.length > 0) out.activeToolCalls = activeTools;
    if (turn.toolCallsTruncated) out.toolCallsTruncated = true;
    if (turn.deniedPermissions.length > 0) out.deniedPermissions = turn.deniedPermissions;
    if (turn.deniedPermissionsTruncated) out.deniedPermissionsTruncated = true;
    return out;
  }

  async promptStart(options, signal) {
    const { sid, turn } = await this._admitTurn(options, signal);
    // Do not bind the short-lived start request signal to the background turn:
    // admission already honored cancellation, and aborting after return must not
    // cancel work that was deliberately started asynchronously.
    const promise = this._runTurnPromise(turn, options.prompt, options.timeoutMs, undefined);
    promise.catch((error) => {
      if (error?.name !== "AbortError") {
        logStderr(`Background turn ${turn.turnId} (session ${sid}) failed: ${error?.message || error}`);
      }
    });
    return {
      sessionId: sid,
      turnId: turn.turnId,
      status: turn.cancelRequested ? "cancelling" : "running",
      startedAt: new Date(turn.startedAt).toISOString(),
    };
  }

  sessionStatus({ sessionId, turnId, includeThoughts = false, includeToolCalls = true, maxChars = 20_000 }) {
    let turn = null;
    if (turnId) {
      turn = this.turnsById.get(turnId) || null;
      if (turn && sessionId && turn.sessionId !== sessionId) {
        throw new Error(`Turn ${turnId} does not belong to session ${sessionId}`);
      }
    } else if (sessionId) {
      turn = this.activeTurns.get(sessionId) || this.lastTurns.get(sessionId) || null;
    } else {
      const running = Array.from(this.activeTurns.values()).map((item) =>
        this._formatTurnStatus(item, { includeThoughts: false, includeToolCalls: true, maxChars: 1000 })
      );
      return {
        runningCount: running.length,
        activeSessionCount: this.activeSessions.size,
        retainedTurnCount: this.turnsById.size,
        running,
      };
    }
    if (!turn) {
      return {
        sessionId: sessionId || null,
        turnId: turnId || null,
        status: "idle",
        activeInProcess: sessionId ? this.activeSessions.has(sessionId) : false,
      };
    }
    return {
      ...this._formatTurnStatus(turn, { includeThoughts, includeToolCalls, maxChars }),
      activeInProcess: this.activeSessions.get(turn.sessionId)?.generation === turn.generation,
    };
  }

  sessionCancel(sessionId) {
    const turn = this.activeTurns.get(sessionId);
    if (!turn) {
      const last = this.lastTurns.get(sessionId);
      return {
        sessionId,
        cancelRequested: false,
        cancelled: false,
        status: last ? this._formatTurnStatus(last).status : "idle",
      };
    }
    this._requestTurnCancellation(turn, "explicit");
    return {
      sessionId,
      turnId: turn.turnId,
      cancelRequested: true,
      cancelled: false,
      cancellationConfirmed: false,
      status: "cancelling",
    };
  }

  async waitTurn({ sessionId, turnId, timeoutMs, includeThoughts, includeToolCalls, maxChars }, signal) {
    const turn = turnId
      ? this.turnsById.get(turnId)
      : this.activeTurns.get(sessionId) || this.lastTurns.get(sessionId);
    if (turn && sessionId && turn.sessionId !== sessionId) {
      throw new Error(`Turn ${turn.turnId} does not belong to session ${sessionId}`);
    }
    if (!turn) return { status: "idle", sessionId: sessionId || null, turnId: turnId || null };
    let timer;
    if (!turn.finishedAt && turn.donePromise) {
      const expired = new Promise((resolve) => {
        timer = setTimeout(() => resolve("timeout"), timeoutMs);
      });
      try {
        const result = await raceWithSignal(Promise.race([turn.donePromise, expired]), signal);
        if (result === "timeout" && !turn.finishedAt) {
          return { ...this._formatTurnStatus(turn, { includeThoughts, includeToolCalls, maxChars }), timedOut: true };
        }
      } finally {
        clearTimeout(timer);
      }
    }
    throwIfAborted(signal);
    return this._formatTurnStatus(turn, { includeThoughts, includeToolCalls, maxChars });
  }

  async prompt(options, signal) {
    const { sid, turn } = await this._admitTurn(options, signal);
    const promise = this._runTurnPromise(turn, options.prompt, options.timeoutMs, signal);
    try {
      const result = await raceWithSignal(promise, signal);
      const response = {
        sessionId: sid,
        turnId: turn.turnId,
        status: turn.status,
        stopReason: result?.stopReason || "end_turn",
        response: turn.text,
        responseTruncated: turn.textTruncated,
        totalResponseChars: turn.textTotalChars,
      };
      if (options.includeThoughts && turn.thoughts) {
        response.thoughts = turn.thoughts;
        response.thoughtsTruncated = turn.thoughtsTruncated;
      }
      if (options.includeToolCalls && turn.toolCalls.size > 0) {
        response.toolCalls = Array.from(turn.toolCalls.values());
      }
      if (turn.toolCallsTruncated) response.toolCallsTruncated = true;
      if (turn.deniedPermissions.length > 0) {
        response.deniedPermissions = turn.deniedPermissions;
        response.note =
          "One or more explicit ACP permission requests were denied. Use permission_policy allow_once only for approved work; configure DSH_PERMISSION_MODE=read-only for a real sandbox.";
      }
      if (turn.deniedPermissionsTruncated) response.deniedPermissionsTruncated = true;
      return response;
    } catch (error) {
      if (error?.name !== "AbortError" && turn.text) {
        // Clone rather than mutating: process-exit errors are shared across
        // concurrent pending turns, so mutating error.message would leak text
        // between sessions.
        const wrapped = new Error(
          `${error?.message || error}\n\nPartial response received before failure:\n${turn.text}`,
          { cause: error }
        );
        if (error?.code !== undefined) wrapped.code = error.code;
        if (error?.name) wrapped.name = error.name;
        throw wrapped;
      }
      throw error;
    }
  }

  async sessionClose(sessionId, signal) {
    if (typeof sessionId !== "string" || !sessionId) throw new Error("session_id is required");
    return this._withSessionLock(sessionId, async () => {
      throwIfAborted(signal);
      const active = this.activeSessions.get(sessionId);
      const proc = this.proc;
      if (!proc || !active || active.proc !== proc) {
        this._purgeSession(sessionId);
        return { closed: false, activeInProcess: false };
      }
      const turn = this.activeTurns.get(sessionId);
      const activeTurn = turn?.proc === proc ? turn : null;
      let result;
      try {
        if (activeTurn) this._requestTurnCancellation(activeTurn, "close");
        result = await raceWithSignal(
          this._sendRequest(
            "session/close",
            { sessionId },
            { proc, timeoutMs: REQUEST_TIMEOUT_MS }
          ),
          signal
        );
        if (activeTurn && !activeTurn.finishedAt) {
          let timer;
          const settled = await Promise.race([
            activeTurn.donePromise.then(() => true),
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(false), this.cancelGraceMs);
            }),
          ]);
          clearTimeout(timer);
          if (!settled && !activeTurn.finishedAt) {
            await this.shutdown({ reason: `Session ${sessionId} did not quiesce after close`, clearHistory: false });
            throw new Error(`Session ${sessionId} closed without prompt settlement; DSH ACP was stopped`);
          }
        }
      } finally {
        const stillRunning = activeTurn && !activeTurn.finishedAt && this.activeTurns.get(sessionId) === activeTurn;
        if (!stillRunning && this.activeSessions.get(sessionId) === active) this._purgeSession(sessionId);
      }
      throwIfAborted(signal);
      return result;
    });
  }

  _purgeSession(sessionId) {
    this.activeSessions.delete(sessionId);
    this.lastTurns.delete(sessionId);
    for (const [turnId, item] of this.turnsById) {
      if (item.sessionId === sessionId) this.turnsById.delete(turnId);
    }
  }

  async _cleanupProcess(proc, { reason, graceMs = this.shutdownGraceMs, clearHistory = false }) {
    if (!proc) return;
    if (this.cleanups.has(proc)) return this.cleanups.get(proc);
    const cleanup = (async () => {
      const error = new Error(reason || "DSH ACP process stopped");
      error.code = "DSH_PROCESS_STOPPED";
      const turns = Array.from(this.activeTurns.values()).filter((turn) => turn.proc === proc);
      if (proc.exitCode === null && proc.signalCode === null) {
        for (const turn of turns) {
          try {
            this._requestTurnCancellation(turn, "shutdown", { scheduleGrace: false });
          } catch {
            // The process may already have a broken stdin.
          }
        }
        try {
          proc.stdin.end();
        } catch {
          // Kill below if graceful disconnect was not possible.
        }
        const exited = await waitForExit(proc, graceMs);
        if (!exited) {
          try {
            proc.kill();
          } catch {
            // Best effort; the exit wait below remains bounded.
          }
          await waitForExit(proc, 1000);
          if (proc.exitCode === null && proc.signalCode === null) {
            if (process.platform === "win32") {
              await killProcessTreeWindows(proc.pid);
            } else {
              try {
                proc.kill("SIGKILL");
              } catch {
                // Best effort on platforms without a distinct SIGKILL.
              }
            }
            await waitForExit(proc, 250);
          }
        }
      }
      this._rejectAllPending(error, proc);
      await Promise.allSettled(turns.map((turn) => turn.donePromise).filter(Boolean));
      for (const turn of turns) {
        this._clearTurnTimers(turn);
        if (!turn.finishedAt) {
          turn.finishedAt = Date.now();
          turn.status = "error";
          turn.error = turn.error || error.message;
        }
        if (this.activeTurns.get(turn.sessionId) === turn) this.activeTurns.delete(turn.sessionId);
        turn.proc = null;
      }
      for (const [sessionId, session] of this.activeSessions) {
        if (session.proc === proc) this.activeSessions.delete(sessionId);
      }
      if (clearHistory) {
        const generation = proc.__dshGeneration;
        for (const [turnId, turn] of this.turnsById) {
          if (turn.generation === generation) this.turnsById.delete(turnId);
        }
        for (const [sessionId, turn] of this.lastTurns) {
          if (turn.generation === generation) this.lastTurns.delete(sessionId);
        }
      } else {
        this._evictTurns();
      }
      try {
        const handlers = proc.__dshHandlers;
        if (handlers) {
          proc.__dshRl?.off("line", handlers.onLine);
          proc.stderr?.off("data", handlers.onStderr);
          proc.stdin?.off("error", handlers.onStdinError);
          proc.stdin?.on("error", () => {});
          proc.off("exit", handlers.onExit);
          proc.off("error", handlers.onError);
          proc.on("error", () => {});
        }
        proc.__dshRl?.close();
        proc.stdin?.destroy();
        proc.stdout?.destroy();
        proc.stderr?.destroy();
      } catch {
        // Ignore detachment errors during best-effort cleanup.
      }
      if (proc.exitCode !== null || proc.signalCode !== null) this.processes.delete(proc);
      else logStderr(`DSH ACP process ${proc.pid ?? "(no pid)"} did not exit after forced stop`);
    })();
    this.cleanups.set(proc, cleanup);
    return cleanup;
  }

  async shutdown({ reason = "DSH ACP process stopped or restarted", clearHistory = true } = {}) {
    if (this.stoppingPromise) {
      if (clearHistory) this.pendingClearHistory = true;
      return this.stoppingPromise;
    }
    this.pendingClearHistory = Boolean(clearHistory);
    const procs = new Set(this.processes);
    if (this.proc) procs.add(this.proc);
    this.proc = null;
    this.initPromise = null;
    const stopping = (async () => {
      if (procs.size === 0) {
        const error = new Error(reason);
        this._rejectAllPending(error);
      } else {
        for (const proc of procs) {
          await this._cleanupProcess(proc, {
            reason,
            graceMs: this.shutdownGraceMs,
            clearHistory: this.pendingClearHistory,
          });
        }
      }
      if (this.pendingClearHistory) {
        this.activeSessions.clear();
        this.activeTurns.clear();
        this.lastTurns.clear();
        this.turnsById.clear();
      }
    })();
    this.stoppingPromise = stopping;
    try {
      await stopping;
    } finally {
      if (this.stoppingPromise === stopping) {
        this.stoppingPromise = null;
        this.pendingClearHistory = false;
      }
    }
  }

  async restart(signal) {
    throwIfAborted(signal);
    const previousActiveTurns = this.activeTurns.size;
    await this.shutdown({ reason: "DSH ACP restart requested", clearHistory: true });
    throwIfAborted(signal);
    const initializeResult = await this.ensureStarted(signal);
    return {
      restarted: true,
      previousActiveTurns,
      activeSessionsCleared: true,
      historyCleared: true,
      initializeResult,
    };
  }

  destroySync() {
    const procs = new Set(this.processes);
    if (this.proc) procs.add(this.proc);
    this.proc = null;
    this.initPromise = null;
    const error = new Error("MCP bridge is exiting");
    this._rejectAllPending(error);
    for (const proc of procs) {
      if (proc && proc.exitCode === null && proc.signalCode === null) {
        try {
          proc.kill();
        } catch {
          // Process exit is already in progress.
        }
      }
    }
  }
}

export { DEFAULT_TIMEOUT_MS, isObject };
