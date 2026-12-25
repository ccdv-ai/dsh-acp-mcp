#!/usr/bin/env node
// Zero-dependency, cross-platform installer for the dsh-acp MCP entry.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
const DEFAULT_STALE_LOCK_MS = 30_000;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const errorWithCode = (message, code) => Object.assign(new Error(message), { code });

function processExists(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

async function acquireLock(lockPath, { timeoutMs, staleMs }) {
  const deadline = Date.now() + timeoutMs;
  const token = crypto.randomUUID();
  for (;;) {
    let fd;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }));
      } catch (error) {
        try { fs.closeSync(fd); } catch {}
        fd = undefined;
        try { fs.unlinkSync(lockPath); } catch {}
        throw error;
      }
      return () => {
        try { fs.closeSync(fd); } catch {}
        try {
          const owner = JSON.parse(fs.readFileSync(lockPath, "utf8"));
          if (owner.token === token) fs.unlinkSync(lockPath);
        } catch {}
      };
    } catch (error) {
      if (fd !== undefined) try { fs.closeSync(fd); } catch {}
      if (error.code !== "EEXIST") throw error;
    }
    let stale = false;
    try {
      const stat = fs.statSync(lockPath);
      let owner = null;
      try { owner = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch {}
      const age = Date.now() - stat.mtimeMs;
      const ownerAlive = owner && Number.isInteger(owner.pid) ? processExists(owner.pid) : null;
      // Never steal a lock held by a still-live process; recover dead-owner locks
      // promptly and unparseable/abandoned locks after staleMs.
      stale = (ownerAlive === false && age > 250) || (ownerAlive === null && age > staleMs);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (stale) {
      try {
        let currentOwner = null;
        try { currentOwner = JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch {}
        if (currentOwner && Number.isInteger(currentOwner.pid) && processExists(currentOwner.pid)) {
          continue;
        }
        fs.unlinkSync(lockPath);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      continue;
    }
    if (Date.now() >= deadline) {
      throw errorWithCode(
        `Timed out after ${timeoutMs}ms waiting for installer lock ${lockPath}. ` +
          "Another installer may be running; retry once it has finished.",
        "ELOCKTIMEOUT"
      );
    }
    await sleep(15 + Math.floor(Math.random() * 20));
  }
}

function uniqueBackupPath(configPath, now) {
  const stamp = now.toISOString().replace(/[-:.]/g, "");
  for (let index = 0; ; index++) {
    const suffix = index === 0 ? "" : `-${index}`;
    const candidate = `${configPath}.${stamp}${suffix}.bak`;
    if (!fs.existsSync(candidate)) return candidate;
  }
}

export async function updateMcpConfig({
  configPath,
  serverJs,
  installSkills = false,
  lockTimeoutMs = DEFAULT_LOCK_TIMEOUT_MS,
  staleLockMs = DEFAULT_STALE_LOCK_MS,
  now = new Date(),
  log = console.log,
}) {
  if (!configPath || !serverJs) throw new Error("configPath and serverJs are required");
  configPath = path.resolve(configPath);
  if (fs.existsSync(configPath)) {
    try {
      configPath = fs.realpathSync(configPath);
    } catch {
      // Keep the resolved path if realpath fails unexpectedly.
    }
  }
  serverJs = path.resolve(serverJs);
  if (!fs.existsSync(serverJs) || !fs.statSync(serverJs).isFile()) {
    throw new Error(`Bridge entry point not found: ${serverJs}`);
  }
  if (fs.existsSync(configPath) && fs.statSync(configPath).isDirectory()) {
    throw new Error(`MCP configuration path is a directory: ${configPath}`);
  }
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const lockPath = `${configPath}.lock`;
  const release = await acquireLock(lockPath, { timeoutMs: lockTimeoutMs, staleMs: staleLockMs });
  let temporaryPath = null;
  try {
    let original = null;
    let config = {};
    if (fs.existsSync(configPath)) {
      original = fs.readFileSync(configPath);
      const text = original.toString("utf8").replace(/^\uFEFF/, "");
      if (text.trim() !== "") {
        try {
          config = JSON.parse(text);
        } catch (error) {
          throw new Error(`Invalid JSON in ${configPath}; configuration left unchanged (${error.message})`);
        }
      }
    }
    if (!isObject(config)) throw new Error(`Invalid MCP configuration in ${configPath}: root must be a JSON object`);
    if (config.mcpServers === undefined) config.mcpServers = {};
    if (!isObject(config.mcpServers)) {
      throw new Error(`Invalid MCP configuration in ${configPath}: mcpServers must be a JSON object`);
    }
    const previous = config.mcpServers["dsh-acp"];
    if (previous !== undefined && !isObject(previous)) {
      throw new Error(`Invalid MCP configuration in ${configPath}: mcpServers.dsh-acp must be a JSON object`);
    }

    const entry = { ...(previous || {}), command: "node", args: [serverJs] };
    config.mcpServers["dsh-acp"] = entry;
    const output = `${JSON.stringify(config, null, 2)}\n`;
    const changed = original === null || original.toString("utf8") !== output;
    let backupPath = null;
    if (changed) {
      if (original !== null) {
        backupPath = uniqueBackupPath(configPath, now);
        fs.copyFileSync(configPath, backupPath, fs.constants.COPYFILE_EXCL);
      }
      temporaryPath = path.join(
        path.dirname(configPath),
        `.${path.basename(configPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`
      );
      const mode = original !== null && process.platform !== "win32" ? fs.statSync(configPath).mode & 0o777 : 0o600;
      const fd = fs.openSync(temporaryPath, "wx", mode);
      try {
        fs.writeFileSync(fd, output, "utf8");
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temporaryPath, configPath);
      temporaryPath = null;
      log(`Updated: ${configPath}`);
      if (backupPath) log(`Backup: ${backupPath}`);
    } else {
      log(`Already up to date: ${configPath}`);
    }
    log(`dsh-acp -> ${serverJs}`);
    let skillPath = null;
    if (installSkills) {
      const sourceSkill = path.join(path.dirname(serverJs), "skills", "dsh-acp-delegation", "SKILL.md");
      if (fs.existsSync(sourceSkill) && fs.statSync(sourceSkill).isFile()) {
        skillPath = path.join(path.dirname(configPath), "skills", "dsh-acp-delegation", "SKILL.md");
        const content = fs.readFileSync(sourceSkill, "utf8");
        const existing = fs.existsSync(skillPath) ? fs.readFileSync(skillPath, "utf8") : null;
        if (existing !== content) {
          fs.mkdirSync(path.dirname(skillPath), { recursive: true });
          fs.writeFileSync(skillPath, content, "utf8");
          log(`Skill installed: ${skillPath}`);
        } else {
          log(`Skill already up to date: ${skillPath}`);
        }
      }
    }
    log("Done. Reload MCP servers in Antigravity (Settings/Customizations > MCP Servers > Refresh).");
    return { configPath, backupPath, entry, changed, skillPath };
  } finally {
    if (temporaryPath) try { fs.unlinkSync(temporaryPath); } catch {}
    release();
  }
}

function parseEnvNumber(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) {
    throw new Error(`Invalid ${name}: expected a number >= ${min}`);
  }
  return value;
}

export function parseArgs(argv) {
  const scriptDir = path.dirname(fileURLToPath(import.meta.url));
  const options = {
    configPath: process.env.MCP_CONFIG_FILE || path.join(os.homedir(), ".gemini", "config", "mcp_config.json"),
    serverJs: process.env.MCP_SERVER_JS || path.join(scriptDir, "..", "server.mjs"),
    installSkills: true,
    lockTimeoutMs: parseEnvNumber("MCP_INSTALL_LOCK_TIMEOUT_MS", DEFAULT_LOCK_TIMEOUT_MS, 1),
    staleLockMs: parseEnvNumber("MCP_INSTALL_STALE_LOCK_MS", DEFAULT_STALE_LOCK_MS, 0),
  };
  const valueFlags = new Set(["--config", "--server", "--lock-timeout-ms", "--stale-lock-ms"]);
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    if (flag === "--skip-skills") {
      options.installSkills = false;
      continue;
    }
    if (!valueFlags.has(flag)) throw new Error(`Unknown or invalid installer option: ${flag}`);
    const value = argv[++index];
    if (value === undefined) throw new Error(`Missing value for ${flag}`);
    if (flag === "--config") options.configPath = value;
    else if (flag === "--server") options.serverJs = value;
    else if (flag === "--lock-timeout-ms" && Number.isFinite(Number(value)) && Number(value) > 0) {
      options.lockTimeoutMs = Number(value);
    } else if (flag === "--stale-lock-ms" && Number.isFinite(Number(value)) && Number(value) >= 0) {
      options.staleLockMs = Number(value);
    } else throw new Error(`Unknown or invalid installer option: ${flag}`);
  }
  return options;
}

let isDirectInvocation = false;
try {
  const invokedPath = process.argv[1] ? fs.realpathSync(path.resolve(process.argv[1])) : null;
  isDirectInvocation = Boolean(invokedPath && invokedPath === fs.realpathSync(fileURLToPath(import.meta.url)));
} catch {
  isDirectInvocation = false;
}
if (isDirectInvocation) {
  updateMcpConfig(parseArgs(process.argv.slice(2))).catch((error) => {
    process.stderr.write(`Installer error: ${error.message}\n`);
    process.exitCode = 1;
  });
}
