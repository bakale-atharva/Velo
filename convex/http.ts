import { verifyWebhook } from "@clerk/backend/webhooks";
import { httpRouter } from "convex/server";
import { internal } from "./_generated/api";
import { env, httpAction } from "./_generated/server";
import {
  mcpAgentPost,
  mcpNotAllowed,
  mcpPost,
  resourceMetadata,
  resourceMetadataOptions,
} from "./mcp/endpoint";

const http = httpRouter();

// MCP server for agents (B9); see convex/mcp/endpoint.ts.
http.route({ path: "/mcp", method: "POST", handler: mcpPost });
http.route({ path: "/mcp", method: "GET", handler: mcpNotAllowed });
http.route({ path: "/mcp", method: "DELETE", handler: mcpNotAllowed });

// One agent's connector URL, which also takes Clerk OAuth logins.
http.route({ pathPrefix: "/mcp/agents/", method: "POST", handler: mcpAgentPost });
http.route({ pathPrefix: "/mcp/agents/", method: "GET", handler: mcpNotAllowed });
http.route({ pathPrefix: "/mcp/agents/", method: "DELETE", handler: mcpNotAllowed });
// Where those clients read how to log in (RFC 9728).
http.route({
  pathPrefix: "/.well-known/oauth-protected-resource/",
  method: "GET",
  handler: resourceMetadata,
});
http.route({
  pathPrefix: "/.well-known/oauth-protected-resource/",
  method: "OPTIONS",
  handler: resourceMetadataOptions,
});

http.route({
  path: "/clerk-webhook",
  method: "POST",
  handler: httpAction(async (ctx, req) => {
    const signingSecret = env.CLERK_WEBHOOK_SIGNING_SECRET;
    if (!signingSecret) {
      console.error("CLERK_WEBHOOK_SIGNING_SECRET is not set");
      return new Response("Webhook not configured", { status: 500 });
    }

    const svixId = req.headers.get("svix-id");
    if (!svixId) {
      return new Response("Missing svix-id", { status: 400 });
    }

    let event;
    try {
      event = await verifyWebhook(req, { signingSecret });
    } catch {
      return new Response("Invalid signature", { status: 400 });
    }

    await ctx.runMutation(internal.clerkSync.handleEvent, {
      svixId,
      type: event.type,
      data: event.data,
    });
    return new Response(null, { status: 200 });
  }),
});

export default http;
