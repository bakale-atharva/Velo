import { internal } from "../_generated/api";
import { httpAction } from "../_generated/server";
import { hashKey, KEY_PREFIX } from "../agentKeys";
import { agentHttpClient } from "./client";
import {
  agentResourceMetadataUrl,
  agentResourceUrl,
  authorizationServer,
  oauthConfigured,
  verifyOAuthToken,
} from "./oauth";
import { handleMcp } from "./protocol";
import { agentTokensConfigured, signAgentToken, type AgentCaller } from "./token";
import { ALL_TOOLS } from "./tools";

// POST /mcp: checks the agent's API key (Authorization: Bearer velo_...),
// signs a 60-second token for that agent, and answers one MCP message with
// tools that call Velo's public functions as the agent.
//
// POST /mcp/agents/<agentId>: the same, for one agent, and it also takes a
// Clerk OAuth token, so clients that log in (ChatGPT, Claude.ai) need no
// key. A request without a valid token is told where to log in
// (WWW-Authenticate: resource_metadata=...).

const JSON_HEADERS = { "Content-Type": "application/json" };
const AGENT_PATH = "/mcp/agents/";
const METADATA_PATH = "/.well-known/oauth-protected-resource";
// What the OAuth token must allow: knowing who the person is.
const SCOPES = ["profile", "email"];

function httpError(status: number, message: string, extra: Record<string, string> = {}) {
  return new Response(
    JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32001, message } }),
    { status, headers: { ...JSON_HEADERS, ...extra } },
  );
}

const unauthorized = (message: string) =>
  httpError(401, message, { "WWW-Authenticate": 'Bearer realm="velo"' });

const rateLimited = (retryAfterMs: number) =>
  httpError(429, "Too many requests for this agent.", {
    "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
  });

function bearer(req: Request): string | null {
  const match = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  return match === null ? null : match[1];
}

/** Answers one MCP message as the checked agent. */
async function serve(req: Request, caller: AgentCaller) {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    body = undefined;
  }
  const token = await signAgentToken(caller, Date.now());
  const response = await handleMcp(body, req.headers, {
    tools: ALL_TOOLS,
    client: agentHttpClient(token),
  });
  if (response.status === 202) {
    return new Response(null, { status: 202 });
  }
  return new Response(JSON.stringify(response.body), {
    status: response.status,
    headers: JSON_HEADERS,
  });
}

export const mcpPost = httpAction(async (ctx, req) => {
  const key = bearer(req);
  if (key === null || !key.startsWith(KEY_PREFIX)) {
    return unauthorized("Missing API key. Send `Authorization: Bearer velo_...`.");
  }
  if (!agentTokensConfigured()) {
    return httpError(503, "Agent access is not set up on this deployment.");
  }

  const auth = await ctx.runMutation(internal.mcp.auth.authenticate, {
    keyHash: await hashKey(key),
  });
  if (!auth.ok) {
    if (auth.reason === "RATE_LIMITED") return rateLimited(auth.retryAfterMs);
    return unauthorized("Invalid, revoked or disabled API key.");
  }
  return await serve(req, auth.caller);
});

/** The agent id in /mcp/agents/<id>, or null for any other path. */
function agentIdFrom(pathname: string, prefix: string): string | null {
  if (!pathname.startsWith(prefix)) return null;
  const id = pathname.slice(prefix.length);
  return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

export const mcpAgentPost = httpAction(async (ctx, req) => {
  const agentId = agentIdFrom(new URL(req.url).pathname, AGENT_PATH);
  if (agentId === null) {
    return httpError(404, "Unknown agent.");
  }
  // Tells the client where to log in; `error` says why a token failed.
  const challenge = (message: string, error?: string) =>
    httpError(401, message, {
      "WWW-Authenticate": [
        'Bearer realm="velo"',
        `resource_metadata="${agentResourceMetadataUrl(agentId)}"`,
        `scope="${SCOPES.join(" ")}"`,
        ...(error ? [`error="${error}"`] : []),
      ].join(", "),
    });

  const token = bearer(req);
  if (token === null) {
    return challenge("Log in to Velo, or send `Authorization: Bearer velo_...`.");
  }
  if (!agentTokensConfigured()) {
    return httpError(503, "Agent access is not set up on this deployment.");
  }

  if (token.startsWith(KEY_PREFIX)) {
    const auth = await ctx.runMutation(internal.mcp.auth.authenticate, {
      keyHash: await hashKey(token),
      agentId,
    });
    if (!auth.ok) {
      if (auth.reason === "RATE_LIMITED") return rateLimited(auth.retryAfterMs);
      return challenge("Invalid or revoked API key for this agent.", "invalid_token");
    }
    return await serve(req, auth.caller);
  }

  if (!oauthConfigured()) {
    return httpError(503, "OAuth login is not set up on this deployment.");
  }
  const check = await verifyOAuthToken(token, agentResourceUrl(agentId));
  if (!check.ok) {
    if (check.reason === "UNAVAILABLE") {
      return httpError(503, "Couldn't check the login right now. Try again shortly.");
    }
    return challenge("The login has expired or isn't for this agent. Log in again.", "invalid_token");
  }
  const auth = await ctx.runMutation(internal.mcp.auth.authenticateOAuth, {
    agentId,
    clerkUserId: check.clerkUserId,
  });
  if (!auth.ok) {
    if (auth.reason === "RATE_LIMITED") return rateLimited(auth.retryAfterMs);
    if (auth.reason === "FORBIDDEN") {
      return httpError(403, "You aren't allowed to act as this agent. Ask a workspace admin.");
    }
    return httpError(404, "This agent doesn't exist or is disabled.");
  }
  return await serve(req, auth.caller);
});

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

/** OAuth protected resource metadata (RFC 9728) for an agent's URL. */
export const resourceMetadata = httpAction(async (_ctx, req) => {
  const agentId = agentIdFrom(new URL(req.url).pathname, `${METADATA_PATH}${AGENT_PATH}`);
  if (agentId === null) {
    return new Response(null, { status: 404, headers: CORS_HEADERS });
  }
  return new Response(
    JSON.stringify({
      resource: agentResourceUrl(agentId),
      authorization_servers: [authorizationServer()],
      scopes_supported: SCOPES,
      bearer_methods_supported: ["header"],
      resource_name: "Velo",
    }),
    { status: 200, headers: { ...JSON_HEADERS, ...CORS_HEADERS } },
  );
});

export const resourceMetadataOptions = httpAction(async () => {
  return new Response(null, { status: 204, headers: CORS_HEADERS });
});

/** GET and DELETE: this stateless server has no streams or sessions. */
export const mcpNotAllowed = httpAction(async () => {
  return new Response(null, { status: 405, headers: { Allow: "POST" } });
});
