/// <reference types="vite/client" />
import { convexTest } from "convex-test";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import schema from "./schema";

const modules = import.meta.glob("./**/*.ts");
const ORG = "org_a";

const newTest = () => convexTest(schema, modules);
type T = ReturnType<typeof newTest>;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

async function setup() {
  const t = newTest();
  await t.mutation(internal.clerkSync.handleEvent, {
    svixId: "msg_renumber_1",
    type: "organizationMembership.created",
    data: {
      role: "org:admin",
      organization: { id: ORG },
      public_user_data: { user_id: "admin_a" },
    },
  });
  const admin = t.withIdentity({
    subject: "admin_a",
    tokenIdentifier: "https://clerk.test|admin_a",
    o: { id: ORG, rol: "admin", slg: ORG },
  });
  return { t, admin };
}

type Admin = Awaited<ReturnType<typeof setup>>["admin"];

/** Creates `count` issues in a new team and returns their ids in order. */
async function team(admin: Admin, key: string, count: number) {
  const teamId = await admin.mutation(api.teams.create, { name: key, key, isPrivate: false });
  const ids: Id<"issues">[] = [];
  for (let i = 0; i < count; i++) {
    ids.push((await admin.mutation(api.issues.create, { teamId, title: `${key} ${i + 1}` })).issueId);
  }
  return { teamId, ids };
}

/** Deletes rows straight from the database, as a manual delete would. */
async function wipe(t: T, ids: Id<"issues">[]) {
  await t.run(async (ctx) => {
    for (const id of ids) await ctx.db.delete("issues", id);
  });
}

async function identifiers(t: T, teamId: Id<"teams">) {
  return await t.run(async (ctx) =>
    (
      await ctx.db
        .query("issues")
        .withIndex("by_teamId_and_number", (q) => q.eq("teamId", teamId))
        .take(100)
    ).map((i) => [i.identifier, i.title]),
  );
}

async function migrate(t: T, dryRun: boolean) {
  await t.mutation(internal.issueRenumber.run, { dryRun });
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

describe("issue renumbering", () => {
  test("closes gaps per team, archived issues included, and resets the next number", async () => {
    const { t, admin } = await setup();
    const core = await team(admin, "CORE", 6);
    const ops = await team(admin, "OPS", 3);
    await admin.mutation(api.issues.archive, { issueId: core.ids[3] });
    // CORE-1, CORE-3, CORE-4 (archived), CORE-6 remain.
    await wipe(t, [core.ids[1], core.ids[4]]);

    await migrate(t, false);

    expect(await identifiers(t, core.teamId)).toEqual([
      ["CORE-1", "CORE 1"],
      ["CORE-2", "CORE 3"],
      ["CORE-3", "CORE 4"],
      ["CORE-4", "CORE 6"],
    ]);
    // A team without gaps is untouched.
    expect((await identifiers(t, ops.teamId)).map(([id]) => id)).toEqual(["OPS-1", "OPS-2", "OPS-3"]);
    expect(await admin.query(api.issues.get, { identifier: "CORE-2" })).toMatchObject({ title: "CORE 3" });
    expect((await admin.mutation(api.issues.create, { teamId: core.teamId, title: "new" })).identifier).toBe(
      "CORE-5",
    );
    const team_ = await t.run(async (ctx) => await ctx.db.get("teams", core.teamId));
    expect(team_?.nextIssueNumber).toBe(6);
    const audit = await t.run(async (ctx) =>
      (await ctx.db.query("auditLogs").take(100)).filter((row) => row.action === "issue.renumbered"),
    );
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ orgId: ORG, targetId: core.teamId, metadata: { renamed: "3" } });
  });

  test("follows the identifiers people see, oldest first where two share one", async () => {
    const { t, admin } = await setup();
    const core = await team(admin, "CORE", 5);
    await admin.mutation(api.issues.archive, { issueId: core.ids[0] });
    // As found in a real workspace: identifiers edited by hand, so they no
    // longer match `number`; one identifier used twice; one number shared.
    await t.run(async (ctx) => {
      const set = (i: number, number: number, identifier: string) =>
        ctx.db.patch("issues", core.ids[i], { number, identifier });
      await set(0, 1, "CORE-1"); // archived, older
      await set(1, 20, "CORE-1"); // live, newer, same identifier
      await set(2, 9, "CORE-3");
      await set(3, 9, "CORE-2"); // shares number 9
      await set(4, 30, "CORE-30");
    });

    await migrate(t, false);

    expect(await identifiers(t, core.teamId)).toEqual([
      ["CORE-1", "CORE 1"],
      ["CORE-2", "CORE 2"],
      ["CORE-3", "CORE 4"],
      ["CORE-4", "CORE 3"],
      ["CORE-5", "CORE 5"],
    ]);
    const issues = await t.run(async (ctx) =>
      (await ctx.db.query("issues").take(100)).map((i) => i.identifier === `CORE-${i.number}`),
    );
    expect(issues.every(Boolean)).toBe(true);
    expect((await admin.mutation(api.issues.create, { teamId: core.teamId, title: "new" })).identifier).toBe(
      "CORE-6",
    );
  });

  test("a dry run changes nothing", async () => {
    const { t, admin } = await setup();
    const core = await team(admin, "CORE", 3);
    await wipe(t, [core.ids[0]]);
    await migrate(t, true);
    expect((await identifiers(t, core.teamId)).map(([id]) => id)).toEqual(["CORE-2", "CORE-3"]);
  });

  test("running it twice changes nothing more", async () => {
    const { t, admin } = await setup();
    const core = await team(admin, "CORE", 4);
    await wipe(t, [core.ids[1]]);
    await migrate(t, false);
    const once = await identifiers(t, core.teamId);
    await migrate(t, false);
    expect(await identifiers(t, core.teamId)).toEqual(once);
    const audit = await t.run(async (ctx) =>
      (await ctx.db.query("auditLogs").take(100)).filter((row) => row.action === "issue.renumbered"),
    );
    expect(audit).toHaveLength(1);
  });

  test("rejects pending proposals that name issues in a renumbered org", async () => {
    const { t, admin } = await setup();
    const core = await team(admin, "CORE", 3);
    await wipe(t, [core.ids[0]]);
    const [named, create] = await t.run(async (ctx) => {
      const threadId = await ctx.db.insert("aiThreads", {
        orgId: ORG,
        userId: "admin_a",
        agentThreadId: "thread_1",
        title: "T",
      });
      const base = { orgId: ORG, userId: "admin_a", threadId, descriptions: ["x"], status: "pending" as const, appliedIdentifiers: [] };
      return [
        await ctx.db.insert("aiProposals", {
          ...base,
          actions: [{ kind: "setPriority", identifier: "CORE-3", priority: 1 }],
        }),
        await ctx.db.insert("aiProposals", {
          ...base,
          actions: [{ kind: "createIssue", teamKey: "CORE", title: "N", description: "", priority: 0, assigneeId: null }],
        }),
      ];
    });
    await migrate(t, false);
    const statuses = await t.run(async (ctx) => [
      (await ctx.db.get("aiProposals", named))?.status,
      (await ctx.db.get("aiProposals", create))?.status,
    ]);
    expect(statuses).toEqual(["rejected", "pending"]);
  });
});
