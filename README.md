# dsh-acp-mcp

Zero-dependency MCP `stdio` bridge (JSON-RPC 2.0) between any MCP client and **DeepSeek Harness** running in ACP mode (`dsh --profile acp`). Exposes 11 tools to create, resume, and close sessions, send synchronous or background prompts, inspect or cancel turns, change session configuration, and restart the ACP subprocess safely.

## Quick Install (`npx`)

No `git clone` or hardcoded path needed on Linux, macOS, or Windows (requires **Node.js ≥ 18**, `npx`, and `dsh --profile acp`). Add this to `~/.gemini/config/mcp_config.json` (or `%USERPROFILE%\.gemini\config\mcp_config.json` on Windows), then reload MCP servers in Antigravity:

```json
{
  "mcpServers": {
    "dsh-acp": {
      "command": "npx",
      "args": ["-y", "github:ccdv-ai/dsh-acp-mcp"],
      "env": {
        "DSH_PERMISSION_MODE": "read-only"
      }
    }
  }
}
```

Remove `"env"` (or omit `DSH_PERMISSION_MODE`) if you want DSH's default permission mode instead of a read-only sandbox.

## Prerequisites: Two Separate Runtimes

| Component | Version / Install |
|---|---|
| `dsh-acp-mcp` bridge | **Node.js ≥ 18**, with `node` on `PATH` |
| DeepSeek Harness CLI launched by the bridge | Installed runtime providing `dsh --profile acp`, supported versions **`^24.22.3 \|\| >=26.13.1`** |

The bridge does not bundle the DSH CLI or download models. On Windows without overrides, it looks for `%LOCALAPPDATA%\Programs\DeepSeek Harness\DeepSeek Harness.exe` and its CLI `resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js`, launching with `ELECTRON_RUN_AS_NODE=1`. An explicit error is thrown if either is missing. On Linux/macOS, it defaults to `dsh --profile acp` on `PATH`.

Environment overrides read by the bridge process:

- `DSH_CMD`: explicit `dsh` command launched with `--profile acp`; on Windows a `.cmd`/`.bat` path uses the system shell.
- `DSH_EXE`: explicit DSH executable; pair with `DSH_CLI` for the associated CLI path.
- `DSH_CLI`: must be paired with `DSH_EXE` (or the auto-detected Windows install).

## Local Installation

```powershell
# Windows PowerShell, from repo root
.\install.ps1
```

```bash
# Linux / macOS
bash install.sh
```

Both launchers run the same Node installer, [scripts/update-mcp-config.mjs](scripts/update-mcp-config.mjs). They update `mcpServers["dsh-acp"]` in `~/.gemini/config/mcp_config.json` (or `%USERPROFILE%\.gemini\config\mcp_config.json`):

- sets `command` to `"node"` and `args` to `[absolute path to server.mjs]`;
- preserves existing fields on the `dsh-acp` entry (including `env`) and leaves all other servers untouched;
- creates a timestamped backup `mcp_config.json.<timestamp>.bak` before modifying an existing file;
- writes via temp file in the same directory + atomic rename;
- serializes concurrent installers with `mcp_config.json.lock` (bounded 10s wait, stale lock recovery);
- fails safely without modifying the original file on invalid JSON or invalid roots/entries;
- also installs [skills/dsh-acp-delegation/SKILL.md](skills/dsh-acp-delegation/SKILL.md) into `<config-dir>/skills/dsh-acp-delegation/` (pass `--skip-skills` to opt out).

Useful flags: `--config <path>`, `--server <path>`, `--lock-timeout-ms <n>`, `--stale-lock-ms <n>` (env equivalents: `MCP_CONFIG_FILE`, `MCP_SERVER_JS`, `MCP_INSTALL_LOCK_TIMEOUT_MS`, `MCP_INSTALL_STALE_LOCK_MS`).

Reload MCP servers in your client afterwards (in Antigravity: MCP Servers settings → Refresh/Restart).

## Model Provider Configuration

The `acp` profile is separate from the desktop profile. For an OpenAI-compatible provider, copy [cordis.patch.example.yml](cordis.patch.example.yml) into your DSH `acp` profile file and adjust the endpoint and models.

**Never put plaintext API keys in the YAML.** `@deepseek-ai/dsh-llm-pi-ai` accepts an `apiKeyEnv` reference:

```yaml
providers:
  local:
    displayName: local
    apiKeyEnv: LOCAL_API_KEY
    api: openai-completions
    baseURL: https://your-openai-compatible-endpoint.example/v1
```

Configure the matching credential via DSH's **Models** page or credential store; otherwise DSH may return `MISSING_CREDENTIAL`.

## MCP Tools

| Tool | Purpose |
|---|---|
| `dsh_session_new` | Create an ACP session (optional `cwd`, `model`, `reasoning_effort`) |
| `dsh_session_list` | List sessions with `cwd` and pagination (`cursor` → `nextCursor`) |
| `dsh_session_resume` | Resume an active or inactive session (inactive requires an absolute `cwd`) |
| `dsh_prompt` | Send a synchronous prompt and wait for the real ACP terminal result |
| `dsh_prompt_start` | Start a background turn and return `sessionId`, `turnId`, `status` |
| `dsh_session_status` | Live or retained status: `running`, `cancelling`, `completed`, `cancelled`, `error`, `idle` |
| `dsh_wait` | Wait for a turn by `session_id` and/or `turn_id`; timeout returns `timedOut: true` **without cancelling** |
| `dsh_session_cancel` | Request ACP cancellation and immediately return `cancelling` |
| `dsh_set_config` | Update an active `configOptions` entry (e.g. `model`, `reasoning_effort`) |
| `dsh_session_close` | Cancel if needed, close the ACP session, wait boundedly for quiescence, and purge turn state |
| `dsh_restart` | Stop the old process, clear stale state, and initialize a replacement |

### Configuration & Concurrency

- `reasoning_effort` and other `configOptions` values are **opaque** (no fixed enum; `""` requests the provider default when supported).
- Only one active turn is allowed per session. Concurrent prompts are rejected before any `session/set_config_option` call, and `model`/`reasoning_effort` cannot be changed while a turn is active.
- Omitting `cwd` on `dsh_session_new` defaults to the bridge process cwd. An explicit `""` or relative path is rejected. Resuming an inactive session always requires an absolute `cwd`.

### Cancellation, Timeouts & Honest States

- Prompt `timeout_ms` triggers `session/cancel`; status stays `cancelling` until ACP settles.
- `dsh_session_cancel` returns `cancelRequested: true`, `cancelled: false`, `cancellationConfirmed: false`, `status: "cancelling"`.
- ACP `stopReason: "cancelled"` produces `cancelled`; `end_turn` produces `completed`. If cancellation is not confirmed within the grace period, the bridge stops the process and reports `error` instead of fabricating `cancelled`.
- MCP `notifications/cancelled` aborts the MCP request without emitting a response; for an already-admitted prompt, the turn remains tracked and receives `session/cancel`.
- Default grace periods: `5000ms` cancel confirmation, `2000ms` process exit (configurable via `DSH_ACP_CANCEL_GRACE_MS` and `DSH_ACP_SHUTDOWN_GRACE_MS`).

### Permissions vs. Sandbox

By default, DSH keeps its own mode (typically `workspace-write`). For true read-only isolation, set `"DSH_PERMISSION_MODE": "read-only"` in the MCP entry's `env`.

`permission_policy` only controls responses to **explicit** ACP `session/request_permission` requests—it is not a sandbox:

- `read_only` allows only `read`, `search`, and `think` tool kinds; `other` and unknown kinds fail closed.
- `allow_once` grants one-shot `allow_once` options only.
- `reject` selects `reject_once`.
- Never selects `allow_always` or `reject_always`. Falls back to `cancelled` if the required one-shot option is missing.

## Memory Bounds & Lifecycle

Completed turns are kept in a rolling window (default 50); eviction also cleans `lastTurns`. Each turn retains up to 200,000 response chars (tail), 100,000 thought chars, 200 tool calls, and 100 denied permissions, with exact total char counts and truthful `*Truncated` flags. Tool metadata is capped at 2,048 chars (IDs at 512). All responses and notifications are scoped to the owning child process so stale output from an old process can never mutate its replacement's turns.

## Companion Skill

See [skills/dsh-acp-delegation/SKILL.md](skills/dsh-acp-delegation/SKILL.md) for a concise delegation guide covering synchronous vs. background turns, permissions, and honest cancellation semantics.

## Development & Verification

```bash
npm run check
npm test
```

Tests use only `node:test`, a local mock ACP agent ([test/fake-acp.mjs](test/fake-acp.mjs)), and temp directories. They make no live model calls and never touch user config files.

## License

[MIT](LICENSE)
