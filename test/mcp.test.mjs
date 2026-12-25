import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { McpPeer, readEvents, sleep, tmpDir, waitForEvent } from "./helpers.mjs";

function peerFor(t, extra = {}) {
  const dir = tmpDir(t);
  const logFile = path.join(dir, "acp.ndjson");
  const peer = new McpPeer(t, { FAKE_ACP_LOG: logFile, ...extra });
  return { peer, logFile };
}

test("MCP negotiation, 11 tools, malformed messages and invalid arguments keep the server alive", async (t) => {
  const { peer } = peerFor(t);
  const known = await peer.request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(known.result.protocolVersion, "2024-11-05");

  const newer = await peer.request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(newer.result.protocolVersion, "2025-03-26");
  assert.equal(known.result.serverInfo.version, "0.4.1");
  assert.match(known.result.instructions, /DSH_PERMISSION_MODE=read-only/);
  const unknown = await peer.request("initialize", { protocolVersion: "2099-01-01", capabilities: {}, clientInfo: { name: "test", version: "1" } });
  assert.equal(unknown.result.protocolVersion, "2024-11-05");
  peer.sendRaw({ jsonrpc: "2.0", method: "notifications/initialized" });
  const listed = await peer.request("tools/list", {});
  assert.equal(listed.result.tools.length, 11);
  assert.equal(new Set(listed.result.tools.map((tool) => tool.name)).size, 11);
  const reasoning = listed.result.tools.find((tool) => tool.name === "dsh_prompt").inputSchema.properties.reasoning_effort;
  assert.equal(reasoning.enum, undefined);
  peer.writeRaw("not-json\nnull\n[]\n");
  const malformed = await peer.waitForLine((message) => message.id === null && message.error?.code === -32700);
  assert.equal(malformed.error.code, -32700);
  await peer.waitForLine((message) => message.error?.code === -32600);
  const nullArguments = await peer.request("tools/call", { name: "dsh_session_status", arguments: null });
  assert.equal(nullArguments.error.code, -32602);
  const arrayArguments = await peer.request("tools/call", { name: "dsh_session_status", arguments: [] });
  assert.equal(arrayArguments.error.code, -32602);
  const badType = await peer.request("tools/call", { name: "dsh_session_status", arguments: { max_chars: "ten" } });
  assert.equal(badType.result.isError, true);
  assert.match(badType.result.content[0].text, /must be an integer/);
  const waitMissing = await peer.request("tools/call", { name: "dsh_wait", arguments: {} });
  assert.equal(waitMissing.result.isError, true);
  assert.match(waitMissing.result.content[0].text, /requires session_id or turn_id/);
  const idleClose = await peer.call("dsh_session_close", { session_id: "nonexistent" });
  assert.deepEqual(idleClose, { closed: false, activeInProcess: false });
  const ping = await peer.request("ping", {});
  assert.deepEqual(ping.result, {});
  assert.equal(peer.child.exitCode, null);
});

test("synchronous MCP prompt cancellation emits no response and settles only from ACP", async (t) => {
  const { peer, logFile } = peerFor(t, { FAKE_ACP_CANCEL_DELAY_MS: "130" });
  const { sessionId } = await peer.call("dsh_session_new", { cwd: process.cwd() });
  const cancelledId = 500;
  const unanswered = peer.request("tools/call", { name: "dsh_prompt", arguments: { prompt: "wait", session_id: sessionId, timeout_ms: 5000 } }, cancelledId);
  unanswered.catch(() => {});
  await waitForEvent(logFile, (event) => event.event === "prompt");
  peer.sendRaw({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: cancelledId } });
  await waitForEvent(logFile, (event) => event.event === "cancel_received");
  const during = await peer.call("dsh_session_status", { session_id: sessionId });
  assert.equal(during.status, "cancelling");
  assert.equal(peer.pending.has(cancelledId), true);
  assert.ok(!peer.lines.some((line) => JSON.parse(line).id === cancelledId));
  const finished = await peer.call("dsh_wait", { session_id: sessionId, timeout_ms: 2000 });
  assert.equal(finished.status, "cancelled");
  assert.equal(finished.stopReason, "cancelled");
  assert.equal(peer.pending.has(cancelledId), true);
  assert.equal(peer.child.exitCode, null);
});

test("MCP prompt timeout is bounded, reports an error and never fabricates cancelled", async (t) => {
  const { peer } = peerFor(t, {
    DSH_ACP_CANCEL_GRACE_MS: "60",
    DSH_ACP_SHUTDOWN_GRACE_MS: "70",
  });
  const { sessionId } = await peer.call("dsh_session_new", { cwd: process.cwd() });
  const result = await peer.request("tools/call", { name: "dsh_prompt", arguments: { prompt: "ignore-cancel unresponsive", session_id: sessionId, timeout_ms: 25 } }, 700);
  assert.equal(result.result.isError, true);
  assert.match(result.result.content[0].text, /exited|stopped|not available/i);
  const status = await peer.call("dsh_session_status", { session_id: sessionId });
  assert.equal(status.status, "error");
  assert.notEqual(status.status, "cancelled");
});

test("MCP permissions, pagination, background turns and restart over mocked ACP", async (t) => {
  const { peer, logFile } = peerFor(t, { FAKE_ACP_PAGE_SIZE: "1" });
  const created = [];
  for (let index = 0; index < 2; index++) created.push(await peer.call("dsh_session_new", { cwd: process.cwd() }));
  const firstPage = await peer.call("dsh_session_list", {});
  assert.equal(firstPage.sessions.length, 1);
  assert.ok(firstPage.nextCursor);
  const secondPage = await peer.call("dsh_session_list", { cursor: firstPage.nextCursor });
  assert.equal(secondPage.sessions.length, 1);
  assert.equal(secondPage.nextCursor, null);
  const result = await peer.call("dsh_prompt", { prompt: "stream", cwd: process.cwd(), include_thoughts: true });
  assert.equal(result.status, "completed");
  assert.equal(result.response, "Bonjour le monde");
  assert.equal(result.thoughts, "raisonnement");
  assert.equal(result.toolCalls[0].status, "completed");
  const background = await peer.call("dsh_prompt_start", { prompt: "wait", session_id: created[0].sessionId, timeout_ms: 3000 });
  assert.equal(background.status, "running");
  const refused = await peer.request("tools/call", { name: "dsh_prompt_start", arguments: { prompt: "wait", session_id: created[0].sessionId, model: "other-model", timeout_ms: 3000 } });
  assert.equal(refused.result.isError, true);
  assert.match(refused.result.content[0].text, /already has a prompt/);
  const configs = readEvents(logFile).filter((event) => event.method === "session/set_config_option");
  assert.equal(configs.length, 0);
  const permission = await peer.call("dsh_prompt", { prompt: "permission", cwd: process.cwd(), permission_policy: "read_only", timeout_ms: 3000 });
  assert.equal(permission.status, "completed");
  const outcomes = readEvents(logFile).filter((event) => event.event === "permission_outcome");
  assert.ok(outcomes.every((event) => !String(event.outcome.optionId || "").startsWith("always-")));
  assert.equal(outcomes.find((event) => event.suffix === "other").outcome.optionId, "reject-other");
  const restart = await peer.call("dsh_restart", {});
  assert.equal(restart.restarted, true);
  assert.equal(restart.historyCleared, true);
  const summary = await peer.call("dsh_session_status", {});
  assert.equal(summary.retainedTurnCount, 0);
  assert.equal(summary.activeSessionCount, 0);
  assert.equal(peer.child.exitCode, null);
});
