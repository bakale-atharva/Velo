import { MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { v } from "convex/values";
import { components } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { agentMembership, canManageAgent } from "../lib/agentAccess";

// The MCP endpoint's door. Every request is checked here, in one
// transaction, before a token is signed for it: the agent must exist and be
// neither disabled nor deleting, and it still needs a membership. Revoking
// a key, disabling an agent or losing the right to manage it therefore
// takes effect on the very next request.
//
// Two ways in, both acting as an agent:
// - `authenticate`: an API key (Authorization: Bearer velo_...).
// - `authenticateOAuth`: a Clerk OAuth token for a person, sent to the
//   agent's own URL (/mcp/agents/<id>). The person must be allowed to
//   manage that agent (today: an admin of its workspace).

const rateLimiter = new RateLimiter(components.rateLimiter, {
  mcpPerKey: { kind: "token bucket", rate: 120, period: MINUTE, capacity: 120 },
});

// Usage timestamps are written at most this often, to keep writes rare.
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;

const vCaller = v.object({
  userId: v.string(),
  orgId: v.string(),
  orgSlug: v.string(),
  role: v.string(),
  agentId: v.id("agents"),
  agentName: v.string(),
});

const vRateLimited = v.object({
  ok: v.literal(false),
  reason: v.literal("RATE_LIMITED"),
  retryAfterMs: v.number(),
});

const vResult = v.union(
  v.object({ ok: v.literal(true), caller: vCaller }),
  v.object({ ok: v.literal(false), reason: v.literal("INVALID_KEY") }),
  vRateLimited,
);

const vOAuthResult = v.union(
  v.object({ ok: v.literal(true), caller: vCaller }),
  // No such agent, or it is disabled, deleting or has no membership.
  v.object({ ok: v.literal(false), reason: v.literal("UNKNOWN_AGENT") }),
  // The person isn't allowed to act as this agent.
  v.object({ ok: v.literal(false), reason: v.literal("FORBIDDEN") }),
  vRateLimited,
);

function isLive(agent: Doc<"agents">, orgId: string): boolean {
  return agent.orgId === orgId && agent.disabledAt === null && agent.deletingAt === null;
}

/** Rate-limits, records use and builds the caller for a checked agent. */
async function admit(
  ctx: MutationCtx,
  agent: Doc<"agents">,
  membership: Doc<"memberships">,
  rateKey: string,
) {
  const status = await rateLimiter.limit(ctx, "mcpPerKey", { key: rateKey });
  if (!status.ok) {
    return { ok: false as const, reason: "RATE_LIMITED" as const, retryAfterMs: status.retryAfter };
  }
  const now = Date.now();
  if (agent.lastActiveAt === null || now - agent.lastActiveAt > TOUCH_INTERVAL_MS) {
    await ctx.db.patch("agents", agent._id, { lastActiveAt: now });
  }
  const org = await ctx.db
    .query("organizations")
    .withIndex("by_clerkOrgId", (q) => q.eq("clerkOrgId", agent.orgId))
    .unique();
  return {
    ok: true as const,
    caller: {
      userId: agent.userId,
      orgId: agent.orgId,
      orgSlug: org?.slug ?? agent.orgId,
      role: membership.role,
      agentId: agent._id,
      agentName: agent.name,
    },
  };
}

export const authenticate = internalMutation({
  args: {
    keyHash: v.string(),
    // On an agent's own URL, the key must belong to that agent.
    agentId: v.optional(v.string()),
  },
  returns: vResult,
  handler: async (ctx, { keyHash, agentId }) => {
    const invalid = { ok: false as const, reason: "INVALID_KEY" as const };
    const key = await ctx.db
      .query("agentKeys")
      .withIndex("by_hash", (q) => q.eq("hash", keyHash))
      .unique();
    if (key === null || key.revokedAt !== null) return invalid;
    if (agentId !== undefined && key.agentId !== agentId) return invalid;
    const agent = await ctx.db.get("agents", key.agentId);
    if (agent === null || !isLive(agent, key.orgId)) return invalid;
    const membership = await agentMembership(ctx, agent);
    if (membership === null) return invalid;

    const admitted = await admit(ctx, agent, membership, key._id);
    if (admitted.ok) {
      const now = Date.now();
      if (key.lastUsedAt === null || now - key.lastUsedAt > TOUCH_INTERVAL_MS) {
        await ctx.db.patch("agentKeys", key._id, { lastUsedAt: now });
      }
    }
    return admitted;
  },
});

export const authenticateOAuth = internalMutation({
  args: {
    // From the URL path, so not yet known to be an id.
    agentId: v.string(),
    // The person Clerk's OAuth token was issued to.
    clerkUserId: v.string(),
  },
  returns: vOAuthResult,
  handler: async (ctx, args) => {
    const unknown = { ok: false as const, reason: "UNKNOWN_AGENT" as const };
    const agentId = ctx.db.normalizeId("agents", args.agentId);
    if (agentId === null) return unknown;
    const agent = await ctx.db.get("agents", agentId);
    if (agent === null || !isLive(agent, agent.orgId)) return unknown;
    const membership = await agentMembership(ctx, agent);
    if (membership === null) return unknown;

    // Only a person who is a member of the agent's workspace, with the right
    // to manage the agent, may act as it.
    const person = await ctx.db
      .query("memberships")
      .withIndex("by_orgId_and_userId", (q) =>
        q.eq("orgId", agent.orgId).eq("userId", args.clerkUserId),
      )
      .unique();
    if (person === null || person.kind !== "human") {
      return { ok: false as const, reason: "FORBIDDEN" as const };
    }
    const member = { userId: person.userId, orgId: person.orgId, role: person.role };
    if (!(await canManageAgent(ctx, member, agent))) {
      return { ok: false as const, reason: "FORBIDDEN" as const };
    }
    return await admit(ctx, agent, membership, `oauth:${agent._id}`);
  },
});
