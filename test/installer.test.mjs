import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { repoRoot, serverPath, tmpDir } from "./helpers.mjs";

const installer = path.join(repoRoot, "scripts", "update-mcp-config.mjs");

function run(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [installer, ...args], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("installer preserves unrelated config and entry fields, creates a timestamped backup and cleans temp files", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "mcp_config.json");
  const original = {
    theme: "dark",
    nested: { keep: [1, true, null] },
    mcpServers: {
      other: { command: "python", args: ["-m", "other"], env: { TOKEN: "preserve-me" } },
      "dsh-acp": { command: "old-node", args: ["old-server.mjs"], env: { CUSTOM_FLAG: "1", DSH_CMD: "/custom/dsh" }, timeout: 42 },
    },
  };
  const originalText = `${JSON.stringify(original, null, 4)}\n`;
  fs.writeFileSync(configPath, originalText);
  const result = await run(["--config", configPath]);
  assert.equal(result.code, 0, result.stderr);
  const updated = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(updated.theme, "dark");
  assert.deepEqual(updated.nested, original.nested);
  assert.deepEqual(updated.mcpServers.other, original.mcpServers.other);
  assert.deepEqual(updated.mcpServers["dsh-acp"], {
    command: "node",
    args: [serverPath],
    env: { CUSTOM_FLAG: "1", DSH_CMD: "/custom/dsh" },
    timeout: 42,
  });
  const backups = fs.readdirSync(dir).filter((name) => /^mcp_config\.json\.\d{8}T\d+Z(?:-\d+)?\.bak$/.test(name));
  assert.equal(backups.length, 1);
  assert.equal(fs.readFileSync(path.join(dir, backups[0]), "utf8"), originalText);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")), []);
  assert.match(result.stdout, /Reload MCP servers/);
});

test("installer creates a missing config without inventing a backup", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "new", "nested", "mcp.json");
  const result = await run(["--config", configPath]);
  assert.equal(result.code, 0, result.stderr);
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.deepEqual(config, { mcpServers: { "dsh-acp": { command: "node", args: [serverPath] } } });
  assert.deepEqual(fs.readdirSync(path.dirname(configPath)).sort(), ["mcp.json", "skills"]);
});

test("invalid JSON and invalid roots are left byte-for-byte intact without backup or temp file", async (t) => {
  const dir = tmpDir(t);
  for (const [index, content] of ["{ broken json".repeat(1), "[]\n", "null\n", '{"mcpServers":[]}\n', '{"mcpServers":{"dsh-acp":"bad"}}\n'].entries()) {
    const configPath = path.join(dir, `invalid-${index}.json`);
    fs.writeFileSync(configPath, content);
    const result = await run(["--config", configPath]);
    assert.notEqual(result.code, 0, content);
    assert.match(result.stderr, /Invalid (JSON|MCP configuration)/);
    assert.equal(fs.readFileSync(configPath, "utf8"), content);
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.startsWith(`invalid-${index}.json.`)), []);
  }
});

test("concurrent installer invocations serialize and all leave valid JSON", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "concurrent.json");
  fs.writeFileSync(configPath, `${JSON.stringify({ mcpServers: { other: { command: "keep" }, "dsh-acp": { env: { KEEP: "yes" } } } })}\n`);
  const results = await Promise.all(Array.from({ length: 8 }, () => run(["--config", configPath])));
  for (const result of results) assert.equal(result.code, 0, result.stderr);
  const updated = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(updated.mcpServers.other.command, "keep");
  assert.deepEqual(updated.mcpServers["dsh-acp"], { env: { KEEP: "yes" }, command: "node", args: [serverPath] });
  const backups = fs.readdirSync(dir).filter((name) => name.endsWith(".bak"));
  assert.equal(backups.length, 1);
  assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith(".tmp") || name.endsWith(".lock")), []);
});

test("installer is idempotent and does not create extra backups when unchanged", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "idempotent.json");
  fs.writeFileSync(configPath, `${JSON.stringify({ mcpServers: { other: { command: "keep" } } }, null, 2)}\n`);
  const first = await run(["--config", configPath]);
  assert.equal(first.code, 0, first.stderr);
  assert.match(first.stdout, /Updated:/);
  const second = await run(["--config", configPath]);
  assert.equal(second.code, 0, second.stderr);
  assert.match(second.stdout, /Already up to date:/);
  const backups = fs.readdirSync(dir).filter((name) => name.endsWith(".bak"));
  assert.equal(backups.length, 1);
});

test("installer validates numeric env overrides including zero stale lock ms", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "env.json");
  const ok = await run(["--config", configPath], { MCP_INSTALL_STALE_LOCK_MS: "0" });
  assert.equal(ok.code, 0, ok.stderr);
  const bad = await run(["--config", configPath], { MCP_INSTALL_STALE_LOCK_MS: "-1" });
  assert.notEqual(bad.code, 0);
  assert.match(bad.stderr, /Invalid MCP_INSTALL_STALE_LOCK_MS/);
});

test("lock wait is bounded without deleting another live installer's lock, and stale locks recover", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "locked.json");
  const original = '{"mcpServers":{"other":{"command":"keep"}}}\n';
  fs.writeFileSync(configPath, original);
  const lockPath = `${configPath}.lock`;
  const liveLock = JSON.stringify({ pid: process.pid, token: "live-owner", createdAt: Date.now() });
  fs.writeFileSync(lockPath, liveLock);
  const timedOut = await run(["--config", configPath, "--lock-timeout-ms", "80"]);
  assert.notEqual(timedOut.code, 0);
  assert.match(timedOut.stderr, /Timed out.*lock/);
  assert.equal(fs.readFileSync(configPath, "utf8"), original);
  assert.equal(fs.readFileSync(lockPath, "utf8"), liveLock);
  assert.equal(fs.readdirSync(dir).filter((name) => name.endsWith(".bak")).length, 0);
  await new Promise((resolve) => setTimeout(resolve, 280));
  fs.writeFileSync(lockPath, JSON.stringify({ pid: 2_000_000_000, token: "dead-owner", createdAt: 0 }));
  fs.utimesSync(lockPath, new Date(Date.now() - 5000), new Date(Date.now() - 5000));
  const recovered = await run(["--config", configPath, "--lock-timeout-ms", "1000", "--stale-lock-ms", "50"]);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(fs.existsSync(lockPath), false);
  assert.equal(JSON.parse(fs.readFileSync(configPath, "utf8")).mcpServers.other.command, "keep");
});

test("lock owned by a live PID is not stolen even after staleLockMs, and unknown flag reports clearly", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "live-old.json");
  fs.writeFileSync(configPath, '{"mcpServers":{}}\n');
  const lockPath = `${configPath}.lock`;
  const liveLock = JSON.stringify({ pid: process.pid, token: "still-alive", createdAt: 0 });
  fs.writeFileSync(lockPath, liveLock);
  fs.utimesSync(lockPath, new Date(Date.now() - 10_000), new Date(Date.now() - 10_000));
  const blocked = await run(["--config", configPath, "--lock-timeout-ms", "80", "--stale-lock-ms", "50"]);
  assert.notEqual(blocked.code, 0);
  assert.match(blocked.stderr, /Timed out.*lock/);
  assert.equal(fs.readFileSync(lockPath, "utf8"), liveLock);
  const unknownFlag = await run(["--unknown-flag"]);
  assert.notEqual(unknownFlag.code, 0);
  assert.match(unknownFlag.stderr, /Unknown or invalid installer option: --unknown-flag/);
});

test("installer updates symlink target instead of replacing the symlink when supported", async (t) => {
  const dir = tmpDir(t);
  const target = path.join(dir, "target.json");
  const link = path.join(dir, "link.json");
  fs.writeFileSync(target, '{"mcpServers":{"other":{"command":"keep"}}}\n');
  try {
    fs.symlinkSync(target, link, "file");
  } catch {
    t.skip("Symlink creation is not permitted in this environment");
    return;
  }
  const result = await run(["--config", link]);
  assert.equal(result.code, 0, result.stderr);
  assert.equal(fs.lstatSync(link).isSymbolicLink(), true);
  assert.equal(JSON.parse(fs.readFileSync(target, "utf8")).mcpServers["dsh-acp"].command, "node");
});

test("installer installs companion skill by default and respects --skip-skills", async (t) => {
  const dir = tmpDir(t);
  const configPath = path.join(dir, "mcp_config.json");
  const skillPath = path.join(dir, "skills", "dsh-acp-delegation", "SKILL.md");

  const skipped = await run(["--config", configPath, "--skip-skills"]);
  assert.equal(skipped.code, 0, skipped.stderr);
  assert.equal(fs.existsSync(skillPath), false);

  const installed = await run(["--config", configPath]);
  assert.equal(installed.code, 0, installed.stderr);
  assert.equal(fs.existsSync(skillPath), true);
  assert.match(fs.readFileSync(skillPath, "utf8"), /name: dsh-acp-delegation/);
});
