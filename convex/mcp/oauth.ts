import { createClerkClient } from "@clerk/backend";
import { env } from "../_generated/server";

// OAuth for MCP clients that log in rather than take a key (ChatGPT,
// Claude.ai, ...). Clerk is the authorization server: it registers the
// client, signs the person in and asks their consent. Velo only checks the
// access token here, and that it was issued for this exact connector URL.

/** Whether OAuth login is set up on this deployment. */
export function oauthConfigured(): boolean {
  return Boolean(env.CLERK_SECRET_KEY);
}

/** The connector URL of an agent; also the OAuth `resource`. */
export function agentResourceUrl(agentId: string): string {
  return `${env.CONVEX_SITE_URL}/mcp/agents/${agentId}`;
}

/** Where clients read how to log in to an agent's connector URL. */
export function agentResourceMetadataUrl(agentId: string): string {
  return `${env.CONVEX_SITE_URL}/.well-known/oauth-protected-resource/mcp/agents/${agentId}`;
}

/** The OAuth server: the Clerk instance's Frontend API. */
export function authorizationServer(): string {
  return (env.CLERK_FRONTEND_API_URL ?? "").replace(/\/$/, "");
}

export type OAuthCheck =
  | { ok: true; clerkUserId: string }
  | { ok: false; reason: "INVALID" | "UNAVAILABLE" };

/**
 * Verifies a Clerk OAuth access token issued for `resourceUrl`. Clerk's
 * Backend API answers for opaque and JWT tokens alike, and reports revoked
 * ones. A Clerk outage is UNAVAILABLE, not INVALID, so clients don't start
 * a new login over it.
 */
export async function verifyOAuthToken(token: string, resourceUrl: string): Promise<OAuthCheck> {
  const secretKey = env.CLERK_SECRET_KEY;
  if (!secretKey) return { ok: false, reason: "UNAVAILABLE" };
  try {
    const verified = await createClerkClient({ secretKey }).idPOAuthAccessToken.verify(token, {
      audience: resourceUrl,
    });
    if (verified.revoked || verified.expired || !verified.subject) {
      return { ok: false, reason: "INVALID" };
    }
    return { ok: true, clerkUserId: verified.subject };
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (typeof status === "number" && (status === 429 || status >= 500)) {
      return { ok: false, reason: "UNAVAILABLE" };
    }
    // Unknown token, wrong audience or a malformed one.
    return { ok: false, reason: "INVALID" };
  }
}
