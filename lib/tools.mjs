import {
  DEFAULT_LIMITS,
  DEFAULT_STATUS_MAX_CHARS,
  DEFAULT_TIMEOUT_MS,
  MAX_TIMER_MS,
} from "./constants.mjs";
import { isObject } from "./dsh-client.mjs";

const MAX_RETURN_CHARS = DEFAULT_LIMITS.maxTurnTextChars;
const PERMISSION_POLICIES = ["read_only", "allow_once", "reject"];

const cwd = {
  type: "string",
  minLength: 1,
  description: "Absolute working-directory path. Required when resuming a session that is not already active.",
};
const sessionId = {
  type: "string",
  minLength: 1,
  description: "DeepSeek Harness ACP session ID.",
};
const turnId = {
  type: "string",
  minLength: 1,
  description: "Turn ID returned by dsh_prompt_start or dsh_prompt.",
};
const model = {
  type: "string",
  minLength: 1,
  description: "Optional model config value exactly as advertised by configOptions.",
};
const reasoningEffort = {
  type: "string",
  description:
    "Opaque reasoning-effort value from the active model's configOptions; no fixed enum is imposed. Use an empty string to request the provider default when supported.",
};
const permissionPolicy = {
  type: "string",
  enum: PERMISSION_POLICIES,
  default: "read_only",
  description:
    "Policy for explicit ACP session/request_permission requests only; this is not the DSH filesystem/process sandbox. read_only fails closed for unknown or generic tool kinds.",
};
const includeThoughts = {
  type: "boolean",
  default: false,
  description: "Include retained streamed reasoning/thought chunks.",
};
const includeToolCalls = {
  type: "boolean",
  default: true,
  description: "Include the bounded summary of tool calls recorded during the turn.",
};
const timeoutMs = {
  type: "integer",
  minimum: 1,
  maximum: MAX_TIMER_MS,
  default: DEFAULT_TIMEOUT_MS,
  description:
    "Positive integer milliseconds. For a prompt, this is the delay before cancellation is requested, not a guaranteed terminal timeout; the turn remains active/cancelling until ACP settles it or the process is stopped after the cancellation grace period.",
};
const maxChars = {
  type: "integer",
  minimum: 0,
  maximum: MAX_RETURN_CHARS,
  default: DEFAULT_STATUS_MAX_CHARS,
  description:
    "Maximum retained characters returned for response/thoughts (latest tail kept). Zero returns all retained text, itself bound by the bridge memory limits.",
};

function objectSchema(properties, required = []) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}

const promptProperties = {
  prompt: { type: "string", minLength: 1, description: "Instruction or question to send to DSH." },
  session_id: {
    type: "string",
    minLength: 1,
    description: "Optional session to continue. Omit to create a new session; an inactive resumed session requires an absolute cwd.",
  },
  cwd,
  model,
  reasoning_effort: reasoningEffort,
  permission_policy: permissionPolicy,
  timeout_ms: timeoutMs,
};

export const TOOLS = [
  {
    name: "dsh_session_new",
    description: "Create a persistent DSH ACP session. cwd defaults to the bridge process cwd when omitted.",
    inputSchema: objectSchema({ cwd, model, reasoning_effort: reasoningEffort }),
  },
  {
    name: "dsh_session_list",
    description: "List persisted DSH sessions, optionally filtered by absolute cwd. Pass nextCursor back as cursor until it is null or omitted.",
    inputSchema: objectSchema({
      cwd,
      cursor: { type: "string", minLength: 1, description: "Opaque nextCursor returned by a previous session/list page." },
    }),
  },
  {
    name: "dsh_session_resume",
    description:
      "Resume a persisted session. An inactive session requires its absolute cwd; an already active session may omit cwd and reuses its recorded value.",
    inputSchema: objectSchema({ session_id: sessionId, cwd }, ["session_id"]),
  },
  {
    name: "dsh_prompt",
    description:
      "Send a prompt and wait for the real ACP terminal result. Creates or resumes a session as needed. Timeout requests cancellation but never fabricates a cancelled result.",
    inputSchema: objectSchema(
      { ...promptProperties, include_thoughts: includeThoughts, include_tool_calls: includeToolCalls },
      ["prompt"]
    ),
  },
  {
    name: "dsh_prompt_start",
    description:
      "Start a background prompt and return sessionId/turnId immediately. A second prompt on the same session is rejected while the first is running or cancelling.",
    inputSchema: objectSchema(promptProperties, ["prompt"]),
  },
  {
    name: "dsh_session_status",
    description:
      "Inspect live or retained status (running, cancelling, completed, cancelled, error, idle). Omit session_id and turn_id for a bounded overview of active work (fixed: include_thoughts=false, include_tool_calls=true, max_chars=1000).",
    inputSchema: objectSchema({
      session_id: sessionId,
      turn_id: turnId,
      include_thoughts: includeThoughts,
      include_tool_calls: includeToolCalls,
      max_chars: maxChars,
    }),
  },
  {
    name: "dsh_session_cancel",
    description:
      "Request ACP cancellation. Returns status cancelling with cancelled:false until the ACP prompt result actually confirms cancellation; it does not remove the active turn.",
    inputSchema: objectSchema({ session_id: sessionId }, ["session_id"]),
  },
  {
    name: "dsh_wait",
    description:
      "Wait for a background turn without polling. A wait timeout returns timedOut:true and does not cancel the turn. MCP cancellation of this request stops waiting only.",
    inputSchema: objectSchema({
      session_id: sessionId,
      turn_id: turnId,
      timeout_ms: timeoutMs,
      include_thoughts: includeThoughts,
      include_tool_calls: includeToolCalls,
      max_chars: maxChars,
    }),
  },
  {
    name: "dsh_restart",
    description:
      "Asynchronously and idempotently stop the old DSH ACP process with bounded cancellation/exit waits, clear stale state, then initialize a replacement.",
    inputSchema: objectSchema({}),
  },
  {
    name: "dsh_set_config",
    description:
      "Set an opaque configOptions value on an active session. reasoning_effort accepts dynamic provider values, including an empty string for the provider default.",
    inputSchema: objectSchema(
      {
        session_id: sessionId,
        config_id: { type: "string", minLength: 1, description: "Configuration option ID, such as model or reasoning_effort." },
        value: { type: "string", description: "Exact opaque configuration value; may be empty when the provider supports a default." },
      },
      ["session_id", "config_id", "value"]
    ),
  },
  {
    name: "dsh_session_close",
    description: "Cancel if needed, close an active ACP session, wait for quiescence with bounded cleanup, and purge its retained turn state.",
    inputSchema: objectSchema({ session_id: sessionId }, ["session_id"]),
  },
];

function validateValue(value, schema, pathName) {
  if (schema.type === "string" && typeof value !== "string") {
    throw new TypeError(`${pathName} must be a string`);
  }
  if (schema.type === "boolean" && typeof value !== "boolean") {
    throw new TypeError(`${pathName} must be a boolean`);
  }
  if (schema.type === "integer" && !Number.isInteger(value)) {
    throw new TypeError(`${pathName} must be an integer`);
  }
  if (schema.type === "string" && schema.minLength !== undefined && value.length < schema.minLength) {
    throw new TypeError(`${pathName} must not be empty`);
  }
  if (schema.minimum !== undefined && value < schema.minimum) {
    throw new RangeError(`${pathName} must be >= ${schema.minimum}`);
  }
  if (schema.maximum !== undefined && value > schema.maximum) {
    throw new RangeError(`${pathName} must be <= ${schema.maximum}`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    throw new TypeError(`${pathName} must be one of: ${schema.enum.join(", ")}`);
  }
}

export function validateToolArguments(name, args) {
  const tool = TOOLS.find((candidate) => candidate.name === name);
  if (!tool) throw new Error(`Unknown tool: ${String(name)}`);
  if (!isObject(args)) throw new TypeError("Tool arguments must be a JSON object");
  const schema = tool.inputSchema;
  for (const key of Object.keys(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw new TypeError(`Unknown argument for ${name}: ${key}`);
  }
  for (const key of schema.required || []) {
    if (!Object.hasOwn(args, key) || args[key] === undefined) {
      throw new TypeError(`Missing required argument for ${name}: ${key}`);
    }
  }
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) validateValue(value, schema.properties[key], `${name}.${key}`);
  }
  return args;
}

function promptOptions(args) {
  return {
    prompt: args.prompt,
    sessionId: args.session_id,
    cwd: args.cwd,
    model: args.model,
    reasoningEffort: args.reasoning_effort,
    permissionPolicy: args.permission_policy ?? "read_only",
    includeThoughts: args.include_thoughts ?? false,
    includeToolCalls: args.include_tool_calls ?? true,
    timeoutMs: args.timeout_ms ?? DEFAULT_TIMEOUT_MS,
  };
}

function statusOptions(args) {
  return {
    sessionId: args.session_id,
    turnId: args.turn_id,
    includeThoughts: args.include_thoughts ?? false,
    includeToolCalls: args.include_tool_calls ?? true,
    maxChars: args.max_chars ?? DEFAULT_STATUS_MAX_CHARS,
  };
}

export async function handleToolCall(dsh, name, args = {}, signal) {
  validateToolArguments(name, args);
  switch (name) {
    case "dsh_session_new":
      return dsh.sessionNew(args.cwd, args.model, args.reasoning_effort, signal);
    case "dsh_session_list":
      return dsh.sessionList(args.cwd, args.cursor, signal);
    case "dsh_session_resume":
      return dsh.sessionResume(args.session_id, args.cwd, signal);
    case "dsh_prompt":
      return dsh.prompt(promptOptions(args), signal);
    case "dsh_prompt_start":
      return dsh.promptStart(promptOptions(args), signal);
    case "dsh_session_status":
      return dsh.sessionStatus(statusOptions(args));
    case "dsh_session_cancel":
      return dsh.sessionCancel(args.session_id);
    case "dsh_wait":
      if (!args.session_id && !args.turn_id) {
        throw new TypeError("dsh_wait requires session_id or turn_id");
      }
      return dsh.waitTurn({ ...statusOptions(args), timeoutMs: args.timeout_ms ?? DEFAULT_TIMEOUT_MS }, signal);
    case "dsh_restart":
      return dsh.restart(signal);
    case "dsh_set_config":
      return dsh.setConfigOption(args.session_id, args.config_id, args.value, signal);
    case "dsh_session_close":
      return dsh.sessionClose(args.session_id, signal);
    default:
      throw new Error(`Unknown tool: ${String(name)}`);
  }
}
