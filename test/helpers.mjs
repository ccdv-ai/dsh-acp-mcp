import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { DshAcpClient } from "../lib/dsh-client.mjs";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const fixturePath = path.join(repoRoot, "test", "fake-acp.mjs");
export const serverPath = path.join(repoRoot, "server.mjs");
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const tmpDir = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dsh-acp-bridge-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
export function readEvents(logFile) {
  if (!fs.existsSync(logFile)) return [];
  return fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}
export async function waitForEvent(logFile, predicate, timeoutMs = 3000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const found = readEvents(logFile).find(predicate);
    if (found) return found;
    await sleep(10);
  }
  throw new Error(`Event not observed within ${timeoutMs}ms; log=${JSON.stringify(readEvents(logFile))}`);
}

export function makeClient(t, env = {}, options = {}) {
  const dir = tmpDir(t);
  const logFile = path.join(dir, "acp.ndjson");
  const client = new DshAcpClient({
    cancelGraceMs: 80,
    shutdownGraceMs: 100,
    ...options,
    launchResolver: () => ({
      command: process.execPath,
      args: [fixturePath],
      env: { ...process.env, DSH_CMD: "", FAKE_ACP_LOG: logFile, ...env },
      shell: false,
    }),
  });
  t.after(async () => {
    try { await client.shutdown({ clearHistory: true }); } catch {}
    client.destroySync();
  });
  return { client, dir, logFile };
}

export class McpPeer {
  constructor(t, env = {}) {
    this.nextId = 1;
    this.pending = new Map();
    this.stderr = "";
    this.child = spawn(process.execPath, [serverPath], {
      env: {
        ...process.env,
        DSH_CMD: "",
        DSH_EXE: process.execPath,
        DSH_CLI: fixturePath,
        ...env,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    this.child.stderr.on("data", (chunk) => { this.stderr += String(chunk); });
    this.lines = [];
    this.rl = readline.createInterface({ input: this.child.stdout, crlfDelay: Infinity });
    this.rl.on("line", (line) => {
      this.lines.push(line);
      const message = JSON.parse(line);
      if (message.id !== undefined && this.pending.has(message.id)) {
        const resolve = this.pending.get(message.id);
        this.pending.delete(message.id);
        resolve(message);
      }
    });
    t.after(async () => {
      await this.close();
    });
  }
  writeRaw(text) {
    this.child.stdin.write(text);
  }
  sendRaw(message) {
    this.writeRaw(`${JSON.stringify(message)}\n`);
  }
  request(method, params, id = this.nextId++) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`No MCP response for ${method} id=${id}; stderr=${this.stderr}`));
      }, 5000);
      timer.unref();
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        resolve(message);
      });
      this.sendRaw({ jsonrpc: "2.0", id, method, params });
    });
  }
  async call(name, args, id) {
    const message = await this.request("tools/call", { name, arguments: args }, id);
    assert.equal(message.error, undefined, JSON.stringify(message));
    assert.equal(message.result.isError, undefined, message.result.content?.[0]?.text);
    return JSON.parse(message.result.content[0].text);
  }
  async waitForLine(predicate, timeoutMs = 3000) {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      const found = this.lines.map((line) => JSON.parse(line)).find(predicate);
      if (found) return found;
      await sleep(10);
    }
    throw new Error(`Expected MCP line not observed; stderr=${this.stderr}`);
  }
  async close() {
    if (this.child.exitCode !== null) return;
    this.child.stdin.end();
    await Promise.race([
      new Promise((resolve) => this.child.once("exit", resolve)),
      sleep(2500).then(() => { try { this.child.kill(); } catch {} }),
    ]);
    this.rl.close();
  }
}
