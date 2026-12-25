---
name: dsh-acp-delegation
description: >-
  Delegate coding tasks, analysis, or background turns to DeepSeek Harness via the
  `dsh-acp` MCP server (`dsh_prompt`, `dsh_prompt_start`, `dsh_wait`, `dsh_session_*`,
  `dsh_set_config`, `dsh_restart`). Use this skill when running synchronous or asynchronous
  DSH turns, resuming sessions, handling cancellation truthfully, or configuring permissions.
---

# Delegating to `dsh-acp` (DeepSeek Harness)

Use the `dsh-acp` MCP tools safely and predictably across synchronous and background turns.

## 1. Choose the right execution pattern

- **Short task**: `dsh_prompt` (waits for the real ACP terminal result).
- **Long task**: `dsh_prompt_start` → keep working or call `dsh_wait` (do not busy-poll).
- **Inspect active work**: `dsh_session_status` (omit `session_id` and `turn_id` for a compact global overview).
- **List/resume sessions**: `dsh_session_list` (paginate with `cursor` / `nextCursor`), then `dsh_session_resume` (an **inactive** session always requires an absolute `cwd`).
- **Change model / reasoning effort**: `dsh_set_config` only when no turn is active on that session (values are opaque; `""` requests the provider default when supported).
- **Cleanup / recovery**: `dsh_session_close` for a single session, or `dsh_restart` if the ACP process is stuck.

## 2. Permissions vs. sandbox

- `permission_policy` only controls responses to **explicit** ACP `session/request_permission` requests — it is **not** a sandbox.
- Default to `permission_policy="read_only"` (fails closed on `other`/unknown tool kinds). Use `"allow_once"` only for approved edits/commands.
- For a real read-only sandbox, set `DSH_PERMISSION_MODE=read-only` in the MCP server's `env`.

## 3. Cancellation and timeouts (never assume cancelled)

- `dsh_wait` timing out returns `timedOut: true` **without cancelling** the turn.
- `dsh_session_cancel` returns `status: "cancelling"` with `cancelled: false` until ACP actually settles the turn.
- A prompt timeout requests `session/cancel`; if ACP does not confirm within the grace period, the bridge stops the process and reports `error` instead of fabricating `cancelled`.
