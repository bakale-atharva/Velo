import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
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
// It does one team per transaction and schedules the next. Safe to rerun.
//
// Order follows the identifier people see (CORE-12), not the stored
// `number`: the two can disagree where identifiers were edited by hand.
// Issues sharing an identifier go oldest first. Each team is renumbered in
// one transaction, so a team is never left half done and every issue ends
// with `number` and `identifier` in agreement.

// A team with more issues than this is skipped and reported, not split.
const MAX_TEAM_ISSUES = 4000;
const PROPOSAL_PAGE = 200;
const SYSTEM = "system";
const MAX_LOGGED_RENAMES = 50;

/** The number in an identifier (CORE-12 → 12), else the stored number. */
function shownNumber(issue: Doc<"issues">): number {
  const match = /-(\d+)$/.exec(issue.identifier);
  return match === null ? issue.number : Number(match[1]);
}

export const run = internalMutation({
  args: {
    dryRun: v.boolean(),
    // Cursor over teams, past those already done.
    teamCursor: v.optional(v.union(v.string(), v.null())),
    // Orgs with at least one rename, for the proposal pass.
    orgIds: v.optional(v.array(v.string())),
    totalRenamed: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const prefix = args.dryRun ? "[dry run] " : "";
    const orgIds = args.orgIds ?? [];
    const totalRenamed = args.totalRenamed ?? 0;

    const page = await ctx.db.query("teams").paginate({ numItems: 1, cursor: args.teamCursor ?? null });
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
    const next = (renamed: number) =>
      ctx.scheduler.runAfter(0, internal.issueRenumber.run, {
        dryRun: args.dryRun,
        teamCursor: page.continueCursor,
        orgIds: renamed > 0 && !orgIds.includes(team.orgId) ? [...orgIds, team.orgId] : orgIds,
        totalRenamed: totalRenamed + renamed,
      });

    if ((team.deletingAt ?? null) !== null) {
      await next(0);
      return null;
    }

    const issues = await ctx.db
      .query("issues")
      .withIndex("by_teamId_and_number", (q) => q.eq("teamId", team._id))
      .take(MAX_TEAM_ISSUES + 1);
    if (issues.length > MAX_TEAM_ISSUES) {
      console.log(`${prefix}${team.key}: skipped, more than ${MAX_TEAM_ISSUES} issues.`);
      await next(0);
      return null;
    }
    issues.sort(
      (a, b) => shownNumber(a) - shownNumber(b) || a._creationTime - b._creationTime,
    );

    let renamed = 0;
    for (const [index, issue] of issues.entries()) {
      const number = index + 1;
      const identifier = `${team.key}-${number}`;
      if (issue.number === number && issue.identifier === identifier) continue;
      if (renamed < MAX_LOGGED_RENAMES && issue.identifier !== identifier) {
        console.log(`${prefix}${issue.identifier} → ${identifier}`);
      }
      if (!args.dryRun) {
        await ctx.db.patch("issues", issue._id, { number, identifier });
      }
      renamed++;
    }
    const nextNumber = issues.length + 1;

    if (renamed > 0) {
      console.log(`${prefix}${team.key}: ${renamed} issues renumbered; next number ${nextNumber}.`);
    }
    if (!args.dryRun) {
      if (team.nextIssueNumber !== nextNumber) {
        await ctx.db.patch("teams", team._id, { nextIssueNumber: nextNumber });
      }
      if (renamed > 0) {
        await logAudit(
          ctx,
          { userId: SYSTEM, orgId: team.orgId, role: "admin" },
          {
            action: "issue.renumbered",
            targetType: "team",
            targetId: team._id,
            metadata: { team: team.key, renamed: String(renamed), nextNumber: String(nextNumber) },
          },
        );
      }
    }
    await next(renamed);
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
