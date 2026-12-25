// Local deterministic ACP peer for tests only. It never contacts a model or DSH.
import fs from "node:fs";
import readline from "node:readline";

const env = process.env;
let nextId = 1000;
let nextSession = 1;
let ignoreStdinEnd = false;
const sessions = new Map();
const pendingPrompts = new Map();
const pendingAgentRequests = new Map();
const logFile = env.FAKE_ACP_LOG;

function log(event, data = {}) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, `${JSON.stringify({ event, pid: process.pid, ...data })}\n`);
  } catch {
    // The test may already have removed its temporary directory during teardown.
  }
}
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}
function respond(id, result) {
  send({ jsonrpc: "2.0", id, result });
}
function fail(id, message) {
  send({ jsonrpc: "2.0", id, error: { code: -32000, message } });
}
function agentRequest(method, params) {
  const id = `agent-${nextId++}`;
  return new Promise((resolve) => {
    pendingAgentRequests.set(id, resolve);
    send({ jsonrpc: "2.0", id, method, params });
  });
}
function update(sessionId, update) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } });
}
function created(sessionId, cwd) {
  return {
    sessionId,
    modes: { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }] },
    configOptions: [
      { id: "model", currentValue: "test-model", options: [{ value: "test-model" }, { value: "other-model" }] },
      { id: "reasoning_effort", currentValue: "medium", options: [{ value: "off" }, { value: "high" }, { value: "" }] },
    ],
    _cwd: cwd,
  };
}

async function handlePrompt(id, params) {
  const session = sessions.get(params.sessionId);
  if (!session) return fail(id, "unknown session");
  const text = (params.prompt || []).map((item) => item.text || "").join("");
  log("prompt", { id, sessionId: params.sessionId, text });
  if (text.includes("unresponsive")) ignoreStdinEnd = true;
  const entry = { id, sessionId: params.sessionId, text, done: false };
  pendingPrompts.set(params.sessionId, entry);
  const finish = (stopReason) => {
    if (entry.done) return;
    entry.done = true;
    if (pendingPrompts.get(entry.sessionId) === entry) pendingPrompts.delete(entry.sessionId);
    log("prompt_result", { id, stopReason });
    respond(id, { stopReason });
  };
  entry.finish = finish;
  if (text.includes("many-permissions")) {
    for (let index = 0; index < 3; index++) {
      const suffix = `m${index}`;
      update(entry.sessionId, { sessionUpdate: "tool_call", toolCallId: `call-${suffix}`, title: `Op ${index}`, kind: "other", status: "pending" });
      await agentRequest("session/request_permission", {
        sessionId: entry.sessionId,
        toolCall: { toolCallId: `call-${suffix}`, kind: "other" },
        options: [{ optionId: `reject-${suffix}`, name: "Reject once", kind: "reject_once" }],
      });
    }
    finish("end_turn");
  } else if (text.includes("permission")) {
    const tool = async (suffix, kind, title, requestToolCall) => {
      update(entry.sessionId, { sessionUpdate: "tool_call", toolCallId: `call-${suffix}`, title, kind, status: "pending" });
      const result = await agentRequest("session/request_permission", {
        sessionId: entry.sessionId,
        toolCall: requestToolCall || { toolCallId: `call-${suffix}` },
        options: suffix === "search"
          ? [{ optionId: "always-only", name: "Always", kind: "allow_always" }]
          : [
              { optionId: `always-${suffix}`, name: "Always", kind: "allow_always" },
              { optionId: `once-${suffix}`, name: "Allow once", kind: "allow_once" },
              { optionId: `reject-${suffix}`, name: "Reject once", kind: "reject_once" },
              { optionId: `reject-always-${suffix}`, name: "Always reject", kind: "reject_always" },
            ],
      });
      log("permission_outcome", { suffix, outcome: result?.outcome });
      update(entry.sessionId, { sessionUpdate: "tool_call_update", toolCallId: `call-${suffix}`, status: "completed" });
    };
    await tool("read", "read", "Read a file");
    await tool("search", "search", "Search files", { toolCallId: "call-search", kind: "search" });
    await tool("other", "other", "Generic tool", { toolCallId: "call-other", kind: "other" });
    finish("end_turn");
  } else if (text.includes("stream")) {
    update(entry.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Bonjour " } });
    update(entry.sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "raisonnement" } });
    update(entry.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "le monde" } });
    update(entry.sessionId, { sessionUpdate: "tool_call", toolCallId: "t1", title: "Read", kind: "read", status: "pending" });
    update(entry.sessionId, { sessionUpdate: "tool_call_update", toolCallId: "t1", status: "completed" });
    finish("end_turn");
  } else if (text.startsWith("partial:")) {
    update(entry.sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    log("partial_sent", { sessionId: entry.sessionId, text });
    // Stay open until process exit or cancellation.
  } else if (text.includes("ignore-cancel")) {
    // Deliberately never settle or answer cancellation.
  } else if (text.includes("late-end")) {
    // Settled by session/cancel with a non-cancelled stop reason.
  } else {
    // A normal prompt waits for cancellation too; tests can cancel it.
  }
}

function cancelSession(sessionId) {
  const entry = pendingPrompts.get(sessionId);
  log("cancel_received", { sessionId, pending: Boolean(entry) });
  if (!entry || entry.text.includes("ignore-cancel")) return;
  const delay = Number(env.FAKE_ACP_CANCEL_DELAY_MS || 25);
  setTimeout(() => {
    if (!entry.done) entry.finish(entry.text.includes("late-end") ? "end_turn" : "cancelled");
  }, delay);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const { id, method, params } = message;
  if (id !== undefined && method === undefined) {
    const resolve = pendingAgentRequests.get(id);
    if (resolve) {
      pendingAgentRequests.delete(id);
      resolve(message.result);
    }
    return;
  }
  log("request", { id, method, params });
  switch (method) {
    case "initialize": {
      if (env.FAKE_ACP_FAIL_FIRST) {
        if (!fs.existsSync(env.FAKE_ACP_FAIL_FIRST)) {
          fs.writeFileSync(env.FAKE_ACP_FAIL_FIRST, "failed once");
          return fail(id, "simulated initialization failure");
        }
      }
      const reply = () =>
        respond(id, { protocolVersion: 1, agentCapabilities: { loadSession: false }, agentInfo: { name: "fake-acp" } });
      if (env.FAKE_ACP_INIT_DELAY_MS) setTimeout(reply, Number(env.FAKE_ACP_INIT_DELAY_MS));
      else reply();
      return;
    }
    case "session/new": {
      const make = () => {
        const sessionId = `sess-${nextSession++}`;
        sessions.set(sessionId, { cwd: params.cwd });
        log("session_created", { sessionId, cwd: params.cwd });
        respond(id, created(sessionId, params.cwd));
      };
      if (env.FAKE_ACP_NEW_DELAY_MS) setTimeout(make, Number(env.FAKE_ACP_NEW_DELAY_MS));
      else make();
      return;
    }
    case "session/resume": {
      if (!params.cwd) return fail(id, "cwd required");
      sessions.set(params.sessionId, { cwd: params.cwd });
      return respond(id, created(params.sessionId, params.cwd));
    }
    case "session/list": {
      const all = Array.from(sessions, ([sessionId, item]) => ({ sessionId, cwd: item.cwd, title: `Session ${sessionId}` }));
      const offset = Number(params.cursor || 0);
      const size = Number(env.FAKE_ACP_PAGE_SIZE || 2);
      const page = all.slice(offset, offset + size);
      const next = offset + size < all.length ? String(offset + size) : null;
      return respond(id, { sessions: page, nextCursor: next });
    }
    case "session/set_config_option": {
      if (env.FAKE_ACP_FAIL_CONFIG) return fail(id, "simulated config failure");
      const session = sessions.get(params.sessionId);
      if (!session) return fail(id, "unknown session");
      return respond(id, { configOptions: [{ id: params.configId, currentValue: params.value }] });
    }
    case "session/prompt":
      return void handlePrompt(id, params).catch((error) => fail(id, error.message));
    case "session/cancel":
      cancelSession(params.sessionId);
      return;
    case "session/close": {
      const entry = pendingPrompts.get(params.sessionId);
      if (entry && !entry.done) {
        if (entry.text.includes("ignore-cancel")) {
          // Leave the close unanswered: the bridge must bound and terminate it.
          return;
        }
        entry.finish("cancelled");
      }
      sessions.delete(params.sessionId);
      return respond(id, {});
    }
    default:
      if (id !== undefined) fail(id, `unsupported method ${method}`);
  }
});
rl.on("close", () => {
  log("stdin_end", {});
  if (!ignoreStdinEnd && !env.FAKE_ACP_IGNORE_STDIN_END) process.exit(0);
});
