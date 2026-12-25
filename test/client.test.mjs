import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DshAcpClient, resolveDshLaunch } from "../lib/dsh-client.mjs";
import { makeClient, readEvents, sleep, tmpDir, waitForEvent } from "./helpers.mjs";

const absolute = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-acp-bridge-test-"));
test.after(() => fs.rmSync(absolute, { recursive: true, force: true }));

test("initialization failure is cleaned up before a replacement starts", async (t) => {
  const marker = path.join(tmpDir(t), "failed-once");
  const { client, logFile } = makeClient(t, { FAKE_ACP_FAIL_FIRST: marker }, { cancelGraceMs: 40, shutdownGraceMs: 40 });
  await assert.rejects(client.ensureStarted(), /simulated initialization failure/);
  assert.equal(client.proc, null);
  assert.equal(client.pending.size, 0);
  assert.equal(client.processes.size, 0);
  const initialized = await client.ensureStarted();
  assert.equal(initialized.agentInfo.name, "fake-acp");
  const pids = new Set(readEvents(logFile).map((event) => event.pid));
  assert.equal(pids.size, 2);
  assert.ok(client.processes.has(client.proc));
  assert.equal(client.processes.size, 1);
});

test("cancellation stays cancelling until the real ACP settlement", async (t) => {
  const { client, logFile } = makeClient(t, { FAKE_ACP_CANCEL_DELAY_MS: "45" });
  const { sessionId } = await client.sessionNew(absolute);
  const start = await client.promptStart({ prompt: "wait", sessionId, permissionPolicy: "allow_once", timeoutMs: 5000 });
  const ack = client.sessionCancel(sessionId);
  assert.equal(ack.status, "cancelling");
  assert.equal(ack.cancelRequested, true);
  assert.equal(ack.cancelled, false);
  assert.equal(ack.cancellationConfirmed, false);
  assert.equal(client.sessionStatus({ sessionId }).status, "cancelling");
  assert.equal(client.sessionCancel("unknown").cancelRequested, false);
  await waitForEvent(logFile, (event) => event.event === "cancel_received");
  const result = await client.waitTurn({ sessionId, turnId: start.turnId, timeoutMs: 2000, includeThoughts: false, includeToolCalls: true, maxChars: 1000 });
  assert.equal(result.status, "cancelled");
  assert.equal(result.stopReason, "cancelled");
});

test("a late end_turn after cancel is reported completed, never a fake cancellation", async (t) => {
  const { client } = makeClient(t);
  const { sessionId } = await client.sessionNew(absolute);
  const start = await client.promptStart({ prompt: "late-end", sessionId, permissionPolicy: "allow_once", timeoutMs: 5000 });
  assert.equal(client.sessionCancel(sessionId).status, "cancelling");
  const result = await client.waitTurn({ sessionId, turnId: start.turnId, timeoutMs: 2000, includeThoughts: false, includeToolCalls: true, maxChars: 1000 });
  assert.equal(result.status, "completed");
  assert.equal(result.stopReason, "end_turn");
});

test("timeout with ignored cancellation stops the process and reports an error", async (t) => {
  const { client, logFile } = makeClient(t, {}, { cancelGraceMs: 55, shutdownGraceMs: 55 });
  const { sessionId } = await client.sessionNew(absolute);
  const pid = client.proc.pid;
  await assert.rejects(
    client.prompt({ prompt: "ignore-cancel unresponsive", sessionId, permissionPolicy: "allow_once", timeoutMs: 25, includeThoughts: false, includeToolCalls: true }),
    /exited|stopped|not available/
  );
  const deadline = Date.now() + 1500;
  let status;
  do {
    status = client.sessionStatus({ sessionId });
    if (status.status === "error") break;
    await sleep(15);
  } while (Date.now() < deadline);
  assert.equal(status.status, "error");
  assert.match(status.error, /exited|stopped|not available/i);
  assert.notEqual(status.status, "cancelled");
  await waitForEvent(logFile, (event) => event.pid === pid && event.event === "stdin_end");
  assert.equal(client.proc, null);
  assert.equal(client.processes.size, 0);
});

test("a rejected concurrent prompt performs no config mutation", async (t) => {
  const { client, logFile } = makeClient(t);
  const { sessionId } = await client.sessionNew(absolute);
  const first = await client.promptStart({ prompt: "wait", sessionId, model: "test-model", permissionPolicy: "allow_once", timeoutMs: 5000 });
  assert.equal(client.sessionStatus({ sessionId }).status, "running");
  await assert.rejects(
    client.promptStart({ prompt: "wait", sessionId, model: "other-model", reasoningEffort: "high", permissionPolicy: "allow_once", timeoutMs: 5000 }),
    /already has a prompt in progress/
  );
  await assert.rejects(client.setConfigOption(sessionId, "model", "other-model"), /Cannot change model/);
  await assert.rejects(client.setConfigOption(sessionId, "reasoning_effort", "high"), /Cannot change reasoning_effort/);
  const configs = readEvents(logFile).filter((event) => event.event === "request" && event.method === "session/set_config_option");
  assert.equal(configs.length, 1);
  assert.equal(configs[0].params.value, "test-model");
  client.sessionCancel(sessionId);
  await client.waitTurn({ sessionId, turnId: first.turnId, timeoutMs: 2000, includeThoughts: false, includeToolCalls: true, maxChars: 1000 });
});

test("cwd validation distinguishes omitted from explicitly empty; resuming inactive requires absolute cwd", async (t) => {
  const { client, logFile } = makeClient(t);
  await assert.rejects(client.sessionNew(""), /absolute path/);
  assert.equal(client.proc, null);
  await assert.rejects(client.sessionResume("missing", undefined), /cwd is required/);
  await assert.rejects(client.sessionResume("missing", ""), /absolute path/);
  await assert.rejects(client.promptStart({ prompt: "stream", sessionId: "missing", permissionPolicy: "allow_once", timeoutMs: 1000 }), /cwd is required/);
  assert.equal(readEvents(logFile).length, 0);
  const created = await client.sessionNew();
  assert.equal(created.cwd, path.resolve(process.cwd()));
  const resumed = await client.sessionResume(created.sessionId);
  assert.equal(resumed.sessionId, created.sessionId);
  assert.equal(resumed.activeInProcess, true);
  const inactive = await client.sessionResume("inactive", path.join(absolute, "somewhere"));
  assert.equal(inactive.sessionId, "inactive");
  assert.equal(inactive.cwd, path.join(absolute, "somewhere"));
});

test("session/list forwards cursor and returns nextCursor", async (t) => {
  const { client, logFile } = makeClient(t, { FAKE_ACP_PAGE_SIZE: "2" });
  for (let index = 0; index < 3; index++) await client.sessionNew(absolute);
  const first = await client.sessionList(absolute);
  assert.equal(first.sessions.length, 2);
  assert.equal(first.nextCursor, "2");
  const second = await client.sessionList(absolute, first.nextCursor);
  assert.equal(second.sessions.length, 1);
  assert.equal(second.nextCursor, null);
  const lists = readEvents(logFile).filter((event) => event.method === "session/list");
  assert.equal(lists[0].params.cursor, undefined);
  assert.equal(lists[1].params.cursor, "2");
});

test("aborting session/new closes a session created by a late response", async (t) => {
  const { client, logFile } = makeClient(t, { FAKE_ACP_NEW_DELAY_MS: "90" }, { cancelGraceMs: 60, shutdownGraceMs: 60 });
  const controller = new AbortController();
  const pending = client.sessionNew(absolute, undefined, undefined, controller.signal);
  await waitForEvent(logFile, (event) => event.method === "session/new");
  controller.abort();
  await assert.rejects(pending, (error) => error.name === "AbortError");
  const late = await waitForEvent(logFile, (event) => event.event === "session_created");
  await waitForEvent(logFile, (event) => event.method === "session/close" && event.params.sessionId === late.sessionId);
  assert.equal(client.activeSessions.size, 0);
  assert.equal(client.activeTurns.size, 0);
});

test("permission policies select only one-shot options and fail closed for other kinds", async (t) => {
  for (const policy of ["read_only", "allow_once", "reject"]) {
    const { client, logFile } = makeClient(t);
    const result = await client.prompt({ prompt: "permission", cwd: absolute, permissionPolicy: policy, timeoutMs: 3000, includeThoughts: false, includeToolCalls: true });
    assert.equal(result.status, "completed", policy);
    assert.ok(result.toolCalls.length >= 3);
    const outcomes = Object.fromEntries(readEvents(logFile).filter((event) => event.event === "permission_outcome").map((event) => [event.suffix, event.outcome]));
    assert.deepEqual(
      outcomes.read,
      { outcome: "selected", optionId: policy === "reject" ? "reject-read" : "once-read" },
      policy
    );
    assert.deepEqual(outcomes.search, { outcome: "cancelled" }, policy);
    assert.deepEqual(
      outcomes.other,
      policy === "allow_once"
        ? { outcome: "selected", optionId: "once-other" }
        : { outcome: "selected", optionId: "reject-other" },
      policy
    );
    assert.ok(!JSON.stringify(outcomes).includes("always-"));
    if (policy === "allow_once") {
      assert.equal(result.deniedPermissions, undefined);
    } else if (policy === "reject") {
      assert.equal(result.deniedPermissions.length, 3);
    } else {
      assert.equal(result.deniedPermissions.length, 1);
      assert.equal(result.deniedPermissions[0].kind, "other");
      assert.match(result.note, /DSH_PERMISSION_MODE=read-only/);
    }
  }
});

test("failed configuration closes a newly created session", async (t) => {
  const { client, logFile } = makeClient(t, { FAKE_ACP_FAIL_CONFIG: "1" });
  await assert.rejects(client.sessionNew(absolute, "test-model"), /simulated config failure/);
  await waitForEvent(logFile, (event) => event.method === "session/close");
  assert.equal(client.activeSessions.size, 0);
  await assert.rejects(client.prompt({ prompt: "stream", cwd: absolute, model: "test-model", permissionPolicy: "allow_once", timeoutMs: 1000 }), /simulated config failure/);
  assert.equal(client.activeTurns.size, 0);
  assert.equal(client.lastTurns.size, 0);
});

test("bounded turn text keeps the exact total and truthful truncation flag", () => {
  const client = new DshAcpClient({ limits: { maxStoredTurns: 2, maxTurnTextChars: 5, maxThoughtChars: 4, maxToolCallsPerTurn: 2, maxDeniedPermissionsPerTurn: 2, maxToolMetadataChars: 8, maxToolCallIdChars: 16 } });
  const proc = { __dshGeneration: 1 };
  client.proc = proc;
  const turn = client._createTurn("s1", "allow_once", undefined);
  client._handleSessionUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "abc" } } }, proc);
  assert.equal(turn.text, "abc");
  assert.equal(turn.textTotalChars, 3);
  assert.equal(turn.textTruncated, false);
  client._handleSessionUpdate({ sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "defg" } } }, proc);
  assert.equal(turn.text, "cdefg");
  assert.equal(turn.textTotalChars, 7);
  assert.equal(turn.textTruncated, true);
  assert.equal(client._formatTurnStatus(turn, { includeToolCalls: false }).activeToolCalls, undefined);
  client._handleSessionUpdate({ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "id-that-is-far-too-long", title: "x".repeat(50), kind: "read", status: "pending" } }, proc);
  client._handleSessionUpdate({ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "valid", title: "y".repeat(50), kind: "read", status: "pending" } }, proc);
  assert.equal(turn.toolCalls.get("valid").title.length, 8);
  assert.equal(client._formatTurnStatus(turn, { includeToolCalls: false }).activeToolCalls, undefined);
  assert.equal(client._formatTurnStatus(turn, { includeToolCalls: true }).activeToolCalls.length, 1);
  for (let index = 0; index < 4; index++) client._recordDeniedPermission(turn, { title: "z".repeat(40), kind: "other", toolCallId: "id" });
  assert.equal(turn.deniedPermissions.length, 2);
  assert.equal(turn.deniedPermissions[0].title.length, 8);
  assert.equal(turn.deniedPermissionsTruncated, true);
  assert.equal(client.proc, proc);
});

test("zero text cap retains nothing rather than using slice(-0)", () => {
  const client = new DshAcpClient({ limits: { maxTurnTextChars: 0 } });
  const proc = { __dshGeneration: 1 };
  client.proc = proc;
  const turn = client._createTurn("s0", "allow_once", undefined);
  client._appendCapped(turn, "text", "abc", "maxTurnTextChars", "textTruncated");
  assert.equal(turn.text, "");
  assert.equal(turn.textTotalChars, 3);
  assert.equal(turn.textTruncated, true);
  assert.equal(client.proc, proc);
});

test("completed turns are evicted together with lastTurns and process references", async (t) => {
  const { client } = makeClient(t, {}, { limits: { maxStoredTurns: 2, maxTurnTextChars: 5, maxThoughtChars: 4 } });
  const results = [];
  for (let index = 0; index < 4; index++) {
    results.push(await client.prompt({ prompt: "stream", cwd: absolute, permissionPolicy: "allow_once", timeoutMs: 2000, includeThoughts: true, includeToolCalls: true }));
  }
  assert.equal(results[0].response, "monde");
  assert.equal(results[0].responseTruncated, true);
  assert.equal(results[0].totalResponseChars, 16);
  assert.equal(results[0].thoughts, "ment");
  assert.equal(client.turnsById.size, 2);
  assert.equal(client.lastTurns.size, 2);
  for (const turn of client.lastTurns.values()) {
    assert.equal(client.turnsById.get(turn.turnId), turn);
    assert.equal(turn.proc, null);
    assert.equal(turn.signal, null);
  }
  assert.equal(client.sessionStatus({ sessionId: results[0].sessionId }).status, "idle");
});

test("readline interface is tracked on the process and closed during shutdown", async (t) => {
  const { client } = makeClient(t);
  await client.ensureStarted();
  const rl = client.proc.__dshRl;
  assert.ok(rl);
  let closed = false;
  rl.once("close", () => { closed = true; });
  await client.shutdown({ clearHistory: true });
  assert.equal(closed, true);
});

test("aborting a waiter on ensureStarted after init succeeds keeps the healthy process", async (t) => {
  const { client, logFile } = makeClient(t, { FAKE_ACP_INIT_DELAY_MS: "50" });
  const controller = new AbortController();
  const first = client.ensureStarted();
  const second = client.ensureStarted(controller.signal);
  await waitForEvent(logFile, (event) => event.method === "initialize");
  controller.abort();
  await first;
  await assert.rejects(second, (error) => error.name === "AbortError");
  const proc = client.proc;
  assert.ok(proc);
  assert.ok(client.initPromise);
  await client.ensureStarted();
  assert.equal(client.proc, proc);
  assert.equal(client.processes.size, 1);
});

test("concurrent prompt failures on process exit do not leak partial responses across sessions", async (t) => {
  const { client, logFile } = makeClient(t);
  const s1 = await client.sessionNew(absolute);
  const s2 = await client.sessionNew(absolute);
  const p1 = client.prompt({ prompt: "partial:ALPHA", sessionId: s1.sessionId, permissionPolicy: "allow_once", timeoutMs: 5000 });
  const p2 = client.prompt({ prompt: "partial:BETA", sessionId: s2.sessionId, permissionPolicy: "allow_once", timeoutMs: 5000 });
  await waitForEvent(logFile, (event) => event.event === "partial_sent" && event.text === "partial:ALPHA");
  await waitForEvent(logFile, (event) => event.event === "partial_sent" && event.text === "partial:BETA");
  client.proc.kill();
  const [e1, e2] = await Promise.all([
    p1.then(() => assert.fail("expected p1 to reject"), (error) => error),
    p2.then(() => assert.fail("expected p2 to reject"), (error) => error),
  ]);
  assert.match(e1.message, /partial:ALPHA/);
  assert.doesNotMatch(e1.message, /partial:BETA/);
  assert.match(e2.message, /partial:BETA/);
  assert.doesNotMatch(e2.message, /partial:ALPHA/);
});

test("aborting the start signal after promptStart returns does not cancel the background turn", async (t) => {
  const { client, logFile } = makeClient(t);
  const { sessionId } = await client.sessionNew(absolute);
  const controller = new AbortController();
  const started = await client.promptStart(
    { prompt: "wait", sessionId, permissionPolicy: "allow_once", timeoutMs: 5000 },
    controller.signal
  );
  await waitForEvent(logFile, (event) => event.event === "prompt");
  controller.abort();
  await sleep(40);
  assert.equal(client.sessionStatus({ sessionId, turnId: started.turnId }).status, "running");
  assert.equal(readEvents(logFile).filter((event) => event.event === "cancel_received").length, 0);
  client.sessionCancel(sessionId);
  await client.waitTurn({ sessionId, turnId: started.turnId, timeoutMs: 2000 });
});

test("sessionClose does not spawn when idle and purges an active session when running", async (t) => {
  const { client, logFile } = makeClient(t);
  const idleClose = await client.sessionClose("never-started");
  assert.deepEqual(idleClose, { closed: false, activeInProcess: false });
  assert.equal(client.proc, null);
  assert.equal(readEvents(logFile).length, 0);
  const { sessionId } = await client.sessionNew(absolute);
  await client.prompt({ prompt: "stream", sessionId, permissionPolicy: "allow_once", timeoutMs: 2000 });
  assert.equal(client.sessionStatus({ sessionId }).status, "completed");
  await client.sessionClose(sessionId);
  assert.equal(client.activeSessions.has(sessionId), false);
  assert.equal(client.sessionStatus({ sessionId }).status, "idle");
});

test("prompt reports deniedPermissionsTruncated and permission handler preserves recorded metadata over nulls", async (t) => {
  const { client } = makeClient(t, {}, { limits: { maxDeniedPermissionsPerTurn: 2 } });
  const result = await client.prompt({
    prompt: "many-permissions",
    cwd: absolute,
    permissionPolicy: "read_only",
    timeoutMs: 3000,
  });
  assert.equal(result.status, "completed");
  assert.equal(result.deniedPermissions.length, 2);
  assert.equal(result.deniedPermissionsTruncated, true);

  const unit = new DshAcpClient();
  const written = [];
  const proc = { __dshGeneration: 1 };
  unit.proc = proc;
  unit._write = (msg) => written.push(msg);
  const turn = unit._createTurn("s1", "read_only", undefined);
  unit._handleSessionUpdate({ sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: 42, title: "Write file", kind: "edit", status: "pending" } }, proc);
  unit._handleSessionUpdate({ sessionId: "s1", update: { sessionUpdate: "tool_call_update", toolCallId: 42, status: "in_progress" } }, proc);
  assert.equal(turn.toolCalls.get("42").status, "in_progress");
  unit._handlePermissionRequest("req-1", {
    sessionId: "s1",
    toolCall: { toolCallId: 42, kind: null, title: undefined },
    options: [{ optionId: "rej", kind: "reject_once" }],
  }, proc);
  assert.equal(written[0].result.outcome.optionId, "rej");
  assert.equal(turn.deniedPermissions[0].kind, "edit");
  assert.equal(turn.deniedPermissions[0].title, "Write file");
});

test("resolveDshLaunch quotes Windows cmd paths with spaces", () => {
  if (process.platform !== "win32") return;
  const launch = resolveDshLaunch({ DSH_CMD: "C:\\Program Files\\DSH\\dsh.cmd" });
  assert.equal(launch.shell, true);
  assert.equal(launch.command, '"C:\\Program Files\\DSH\\dsh.cmd"');
});

test("resolveDshLaunch accepts a CLI path inside an existing .asar archive and rejects missing ones", (t) => {
  const dir = tmpDir(t);
  const exe = path.join(dir, "dsh.exe");
  const asar = path.join(dir, "resources", "app.asar");
  fs.mkdirSync(path.dirname(asar), { recursive: true });
  fs.writeFileSync(exe, "exe");
  fs.writeFileSync(asar, "asar");
  const cli = path.join(asar, "dsh", "node_modules", "@deepseek-ai", "dsh-desktop-host", "lib", "cli.js");
  const launch = resolveDshLaunch({ DSH_EXE: exe });
  assert.equal(launch.command, exe);
  assert.equal(launch.args[1], cli);
  assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
  fs.rmSync(asar);
  assert.throws(() => resolveDshLaunch({ DSH_EXE: exe }), /ACP CLI was not found/);
  assert.throws(() => resolveDshLaunch({ DSH_EXE: exe, DSH_CLI: path.join(dir, "missing.js") }), /ACP CLI was not found/);
});

test("shutdown joining an in-flight non-clearing shutdown still clears history", async (t) => {
  const { client } = makeClient(t);
  const { sessionId } = await client.sessionNew(absolute);
  await client.prompt({ prompt: "stream", sessionId, permissionPolicy: "allow_once", timeoutMs: 2000 });
  assert.equal(client.turnsById.size, 1);
  assert.equal(client.lastTurns.size, 1);
  const first = client.shutdown({ reason: "grace timeout", clearHistory: false });
  const second = client.shutdown({ reason: "restart", clearHistory: true });
  await Promise.all([first, second]);
  assert.equal(client.activeSessions.size, 0);
  assert.equal(client.activeTurns.size, 0);
  assert.equal(client.turnsById.size, 0);
  assert.equal(client.lastTurns.size, 0);
});

test("sessionList races with signal and _admitTurn rejects if process changes during config", async () => {
  const unit = new DshAcpClient();
  const proc = { __dshGeneration: 1, exitCode: null, signalCode: null };
  unit.proc = proc;
  unit.initPromise = Promise.resolve({});
  unit._sendRequest = () => new Promise(() => {});
  const controller = new AbortController();
  const listPromise = unit.sessionList(undefined, undefined, controller.signal);
  setTimeout(() => controller.abort(), 15);
  await assert.rejects(listPromise, (error) => error.name === "AbortError");

  unit.activeSessions.set("s1", { cwd: absolute, proc, generation: 1 });
  unit._applySessionConfig = async () => { unit.proc = null; };
  await assert.rejects(
    unit._admitTurn({ sessionId: "s1", cwd: absolute, permissionPolicy: "read_only" }),
    /stopped during preparation/
  );
  assert.equal(unit.activeTurns.size, 0);
});

test("exited process is removed from processes set immediately on exit", async (t) => {
  const { client } = makeClient(t);
  await client.ensureStarted();
  const proc = client.proc;
  assert.equal(client.processes.has(proc), true);
  const exited = proc.__dshExitPromise;
  proc.kill();
  await exited;
  assert.equal(client.processes.has(proc), false);
});

test("duplicate tool_call merges metadata instead of overwriting non-null fields", () => {
  const unit = new DshAcpClient();
  const proc = { __dshGeneration: 1 };
  const turn = unit._createTurn("s_merge", "read_only", undefined, proc);
  unit._handleSessionUpdate(
    { sessionId: "s_merge", update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: "Read file", kind: "read", status: "in_progress" } },
    proc
  );
  unit._handleSessionUpdate(
    { sessionId: "s_merge", update: { sessionUpdate: "tool_call", toolCallId: "tc1", title: null, kind: undefined, status: "completed" } },
    proc
  );
  assert.deepEqual(turn.toolCalls.get("tc1"), {
    toolCallId: "tc1",
    title: "Read file",
    kind: "read",
    status: "completed",
  });
  unit._handleSessionUpdate(
    { sessionId: "s_merge", update: { sessionUpdate: "tool_call_update", toolCallId: "tc1", title: null, kind: null, status: null } },
    proc
  );
  assert.deepEqual(turn.toolCalls.get("tc1"), {
    toolCallId: "tc1",
    title: "Read file",
    kind: "read",
    status: "completed",
  });
});

test("sessionClose purges stale activeSessions when idle but keeps it while a turn is still active", async () => {
  const unit = new DshAcpClient();
  const proc = { __dshGeneration: 1, exitCode: null, signalCode: null };
  unit.proc = proc;
  unit.activeSessions.set("s_fail", { cwd: "C:\\tmp", proc, generation: 1 });
  unit._sendRequest = () => Promise.reject(new Error("close failed"));
  await assert.rejects(() => unit.sessionClose("s_fail"), /close failed/);
  assert.equal(unit.activeSessions.has("s_fail"), false);

  unit.activeSessions.set("s_busy", { cwd: "C:\\tmp", proc, generation: 1 });
  const turn = unit._createTurn("s_busy", "read_only", undefined, proc);
  unit._sendNotification = () => {};
  await assert.rejects(() => unit.sessionClose("s_busy"), /close failed/);
  assert.equal(unit.activeSessions.has("s_busy"), true);
  assert.equal(unit.turnsById.has(turn.turnId), true);
  unit._clearTurnTimers(turn);
});
