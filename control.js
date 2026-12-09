/**
 * Pure ES2023 playback control client targeting YesPlayMusic's local MCP endpoint.
 */

export const DEFAULT_MCP_PORT = 18888;
const DEFAULT_TIMEOUT_MS = 1500;
const VALID_ACTIONS = new Set(["prev", "toggle", "next"]);
const READONLY_RE = /read-?only|只读/i;

/**
 * Parse a user-configured MCP port within 1024..65535, falling back to 18888.
 */
export function parseMcpPort(raw) {
  const trimmed =
    typeof raw === "number" && Number.isFinite(raw)
      ? String(Math.trunc(raw))
      : typeof raw === "string"
        ? raw.trim()
        : "";
  if (!/^\d+$/.test(trimmed)) return DEFAULT_MCP_PORT;
  const port = Number(trimmed);
  return port >= 1024 && port <= 65535 ? port : DEFAULT_MCP_PORT;
}

function extractToolErrorText(data) {
  const parts = data?.result?.content;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((item) => (item && typeof item.text === "string" ? item.text : ""))
    .filter(Boolean)
    .join(" ")
    .trim();
}

/**
 * Send a stateless JSON-RPC `control_playback` call to YesPlayMusic's local MCP server.
 */
export async function sendMcpPlaybackControl(
  action,
  { port = "", token = "", fetchImpl = globalThis.fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {},
) {
  if (!VALID_ACTIONS.has(action)) {
    return { ok: false, reason: "invalid_action" };
  }
  if (typeof fetchImpl !== "function") {
    return { ok: false, reason: "unreachable", message: "fetch unavailable" };
  }

  const url = `http://127.0.0.1:${parseMcpPort(port)}/mcp`;
  const headers = { "Content-Type": "application/json" };
  if (typeof token === "string" && token.trim()) {
    headers.Authorization = `Bearer ${token.trim()}`;
  }

  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: {
      name: "control_playback",
      arguments: { action },
    },
  });

  const hasAbortController = typeof AbortController === "function";
  const controller = hasAbortController ? new AbortController() : null;
  let timer = null;
  if (controller && timeoutMs > 0) {
    timer = setTimeout(() => {
      try {
        controller.abort();
      } catch {}
    }, timeoutMs);
  }

  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body,
      signal: controller ? controller.signal : undefined,
    });

    if (res.status === 401 || res.status === 403) {
      return { ok: false, reason: "unauthorized", status: res.status };
    }
    if (!res.ok) {
      return { ok: false, reason: "http_error", status: res.status };
    }

    let data = null;
    try {
      data = await res.json();
    } catch {
      return { ok: false, reason: "invalid_response" };
    }

    if (data?.error) {
      const msg = String(data.error.message || "");
      return READONLY_RE.test(msg)
        ? { ok: false, reason: "readonly", message: msg }
        : { ok: false, reason: "rpc_error", message: msg };
    }

    if (data?.result?.isError) {
      const msg = extractToolErrorText(data);
      return READONLY_RE.test(msg)
        ? { ok: false, reason: "readonly", message: msg }
        : { ok: false, reason: "tool_error", message: msg };
    }

    if (data && typeof data === "object" && "result" in data) {
      return { ok: true };
    }

    return { ok: false, reason: "invalid_response" };
  } catch (err) {
    return {
      ok: false,
      reason: "unreachable",
      message: String(err && err.message ? err.message : err),
    };
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
