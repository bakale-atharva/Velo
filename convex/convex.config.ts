import agent from "@convex-dev/agent/convex.config";
import rateLimiter from "@convex-dev/rate-limiter/convex.config";
import { defineApp } from "convex/server";
import { v } from "convex/values";

const app = defineApp({
  env: {
    // Signing secret of the Clerk webhook endpoint (Clerk Dashboard → Webhooks).
    CLERK_WEBHOOK_SIGNING_SECRET: v.optional(v.string()),
    // OpenRouter key for the assistant (docs/ai-models.md).
    OPENROUTER_API_KEY: v.optional(v.string()),
    // NVIDIA NIM key (nvapi-...): the assistant's free fallback once
    // OpenRouter's daily free allowance is used up (docs/ai-models.md).
    NVIDIA_API_KEY: v.optional(v.string()),
    // Agent token signing (B9): made by `node scripts/agent-jwt-keys.mjs`.
    // The private key as a JWK (secret), and the public key set as a data URI.
    AGENT_JWT_PRIVATE_KEY: v.optional(v.string()),
    AGENT_JWT_JWKS: v.optional(v.string()),
    // Clerk secret key (sk_...): verifies the OAuth tokens MCP clients such
    // as ChatGPT and Claude send to an agent's connector URL.
    CLERK_SECRET_KEY: v.optional(v.string()),
    // Clerk Frontend API URL; also read by auth.config.ts. Here it names the
    // OAuth server in the MCP connector's metadata.
    CLERK_FRONTEND_API_URL: v.optional(v.string()),
    // Priority workspaces: Clerk org ids, comma-separated, that get the top
    // plan whatever their subscription says (convex/lib/entitlements.ts).
    PRIORITY_ORG_IDS: v.optional(v.string()),
  },
});

// Assistant threads and messages (B7).
app.use(agent);
// Per-org daily assistant limits (B7).
app.use(rateLimiter);

export default app;
