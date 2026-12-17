import { v } from "convex/values";
import { internal } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { logAudit } from "./lib/audit";

// One-off: closes the gaps deleted issues left in each team's numbering, so
// CORE-325, CORE-327, CORE-328 become CORE-325, CORE-326, CORE-327.
// Archived issues keep a number (they still exist). Old identifiers written
// as text (comments, descriptions, activity, audit log) are left as history.
// Pending assistant proposals in an org with renames are rejected, since
// they name issues by identifier and could now hit the wrong one.
//
// Run from the dashboard or CLI; check the dry run's logs first:
//   npx convex run issueRenumber:run '{"dryRun":true}'
//   npx convex run issueRenumber:run '{"dryRun":false}'
// It works a page at a time and schedules itself until done. Safe to rerun.
//
// Within a team, issues are walked in number order and given 1, 2, 3, ...
// A new number is never above the old one, so the target is always free.
// Issues created meanwhile take the team's highest number + 1, so they
// land after the walk's position and are picked up by it.

const ISSUE_PAGE = 100;
const PROPOSAL_PAGE = 200;
const SYSTEM = "system";
const MAX_LOGGED_RENAMES = 50;

const progress = {
  dryRun: v.boolean(),
  // Cursor over teams, past the team being worked on.
  teamCursor: v.optional(v.union(v.string(), v.null())),
  // The team being worked on, its issue cursor, the next number to give
  // and how many issues it renamed so far.
  teamId: v.optional(v.union(v.id("teams"), v.null())),
  issueCursor: v.optional(v.union(v.string(), v.null())),
  expected: v.optional(v.number()),
  renamed: v.optional(v.number()),
  // Orgs with at least one rename, for the proposal pass.
  orgIds: v.optional(v.array(v.string())),
  totalRenamed: v.optional(v.number()),
};

export const run = internalMutation({
  args: progress,
  returns: v.null(),
  handler: async (ctx, args) => {
    const prefix = args.dryRun ? "[dry run] " : "";
    const orgIds = args.orgIds ?? [];
    const totalRenamed = args.totalRenamed ?? 0;

    // Between teams: pick the next one.
    if (args.teamId === undefined || args.teamId === null) {
      const page = await ctx.db
        .query("teams")
        .paginate({ numItems: 1, cursor: args.teamCursor ?? null });
      const team = page.page[0];
      if (team === undefined) {
        console.log(`${prefix}Renumbering done: ${totalRenamed} issues renamed in ${orgIds.length} orgs.`);
        if (!args.dryRun && orgIds.length > 0) {
          await ctx.scheduler.runAfter(0, internal.issueRenumber.rejectStaleProposals, {
            orgIds,
            cursor: null,
            rejected: 0,
          });
        }
        return null;
      }
      const next = { ...args, teamCursor: page.continueCursor, orgIds, totalRenamed };
      if ((team.deletingAt ?? null) !== null) {
        await ctx.scheduler.runAfter(0, internal.issueRenumber.run, { ...next, teamId: null });
      } else {
        await ctx.scheduler.runAfter(0, internal.issueRenumber.run, {
          ...next,
          teamId: team._id,
          issueCursor: null,
          expected: 1,
          renamed: 0,
        });
      }
      return null;
    }

    const team = await ctx.db.get("teams", args.teamId);
    if (team === null) {
      // Deleted while we worked; move on.
      await ctx.scheduler.runAfter(0, internal.issueRenumber.run, { ...args, teamId: null });
      return null;
    }

    const page = await ctx.db
      .query("issues")
      .withIndex("by_teamId_and_number", (q) => q.eq("teamId", team._id))
      .paginate({ numItems: ISSUE_PAGE, cursor: args.issueCursor ?? null });
    let expected = args.expected ?? 1;
    let renamed = args.renamed ?? 0;
    for (const issue of page.page) {
      if (issue.number !== expected) {
        const identifier = `${team.key}-${expected}`;
        if (renamed < MAX_LOGGED_RENAMES) {
          console.log(`${prefix}${issue.identifier} → ${identifier}`);
        }
        if (!args.dryRun) {
          await ctx.db.patch("issues", issue._id, { number: expected, identifier });
        }
        renamed++;
      }
      expected++;
    }

    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.issueRenumber.run, {
        ...args,
        issueCursor: page.continueCursor,
        expected,
        renamed,
      });
      return null;
    }

    // The team is done.
    if (renamed > 0) {
      console.log(`${prefix}${team.key}: ${renamed} issues renamed; next number ${expected}.`);
    }
    if (!args.dryRun) {
      if (team.nextIssueNumber !== expected) {
        await ctx.db.patch("teams", team._id, { nextIssueNumber: expected });
      }
      if (renamed > 0) {
        await logAudit(
          ctx,
          { userId: SYSTEM, orgId: team.orgId, role: "admin" },
          {
            action: "issue.renumbered",
            targetType: "team",
            targetId: team._id,
            metadata: { team: team.key, renamed: String(renamed), nextNumber: String(expected) },
          },
        );
      }
    }
    await ctx.scheduler.runAfter(0, internal.issueRenumber.run, {
      dryRun: args.dryRun,
      teamCursor: args.teamCursor,
      teamId: null,
      orgIds: renamed > 0 && !orgIds.includes(team.orgId) ? [...orgIds, team.orgId] : orgIds,
      totalRenamed: totalRenamed + renamed,
    });
    return null;
  },
});

/** Rejects pending proposals in the given orgs that name an issue by identifier. */
export const rejectStaleProposals = internalMutation({
  args: { orgIds: v.array(v.string()), cursor: v.union(v.string(), v.null()), rejected: v.number() },
  returns: v.null(),
  handler: async (ctx, args) => {
    const orgs = new Set(args.orgIds);
    const page = await ctx.db
      .query("aiProposals")
      .paginate({ numItems: PROPOSAL_PAGE, cursor: args.cursor });
    let rejected = args.rejected;
    for (const proposal of page.page) {
      if (proposal.status !== "pending" || !orgs.has(proposal.orgId)) continue;
      if (!proposal.actions.some((action) => "identifier" in action)) continue;
      await ctx.db.patch("aiProposals", proposal._id, { status: "rejected" });
      rejected++;
    }
    if (!page.isDone) {
      await ctx.scheduler.runAfter(0, internal.issueRenumber.rejectStaleProposals, {
        orgIds: args.orgIds,
        cursor: page.continueCursor,
        rejected,
      });
    } else {
      console.log(`Renumbering: ${rejected} pending assistant proposals rejected.`);
    }
    return null;
  },
});
