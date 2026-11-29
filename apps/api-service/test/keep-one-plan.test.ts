import { describe, expect, it } from "vitest";
import {
  describeKeepOne,
  isAdminRole,
  parseKeep,
  planKeepOne,
  summarizeKeepOne,
  type HeldMember,
  type HeldOrganization,
  type KeepOneFound,
  type KeepOnePlan,
  type KeepOneReady,
  type OrganizationRoles,
} from "../src/auth/keep-one.js";

// The plan of the one-off reduction to one Organization per account, without a database: what
// each account's choice does to the Organizations it does not keep, and what it refuses.

const NAMES: Record<string, string> = {
  user_ada: "Ada",
  user_babbage: "Charles",
  user_ida: "Ida",
  user_zed: "Zed",
};

function one(userId: string, role = "member", chats = 0, notifications = 0): HeldMember {
  return { userId, name: NAMES[userId] ?? userId, role, chats, notifications };
}

function org(
  id: string,
  members: HeldMember[],
  extra: Partial<Omit<HeldOrganization, "id" | "members">> = {},
): HeldOrganization {
  return {
    id,
    name: id.replace(/^org_/, "").toUpperCase(),
    members,
    inventory: {
      repositories: 0,
      privateWikis: 0,
      chats: members.reduce((n, held) => n + held.chats, 0),
      llmConfiguration: false,
      githubAccounts: [],
      generationRuns: 0,
      notifications: members.reduce((n, held) => n + held.notifications, 0),
    },
    runningSince: null,
    ...extra,
  };
}

/** What readKeepOne would find with these Organizations, plus `others` no account shares. */
function found(organizations: HeldOrganization[], others: OrganizationRoles[] = []): KeepOneFound {
  const ids = [...new Set(organizations.flatMap((held) => held.members.map((m) => m.userId)))];
  return {
    accounts: ids
      .map((id) => ({
        id,
        name: NAMES[id] ?? id,
        organizations: organizations.filter((held) => held.members.some((m) => m.userId === id)),
      }))
      .filter((account) => account.organizations.length > 1)
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    duplicates: [],
    organizations: [
      ...organizations.map((held) => ({
        id: held.id,
        name: held.name,
        members: held.members.map(({ userId, role }) => ({ userId, role })),
      })),
      ...others,
    ],
  };
}

function keep(...pairs: Array<[string, string]>): Map<string, string> {
  return new Map(pairs);
}

function ready(plan: KeepOnePlan): KeepOneReady {
  if (!plan.ok) throw new Error(`refused: ${plan.problems.join(" | ")}`);
  return plan;
}

/** Each drop, as "<user> <action> <org>[ -> <promoted>]", in the order they apply. */
function drops(plan: KeepOnePlan): string[] {
  return ready(plan).choices.flatMap((choice) =>
    choice.drops.map(
      (drop) =>
        `${drop.account.id} ${drop.action} ${drop.organization.id}` +
        (drop.action === "leave" && drop.promote ? ` -> ${drop.promote.id}` : ""),
    ),
  );
}

describe("parseKeep", () => {
  it("reads one <userId>=<orgId> per account", () => {
    expect(parseKeep(["user_ada=org_a", "user_babbage=org_b"])).toEqual({
      keep: keep(["user_ada", "org_a"], ["user_babbage", "org_b"]),
      problems: [],
    });
  });

  it("refuses a value of another form", () => {
    for (const value of ["org_a", "user_ada=", "=org_a", "user_ada=org_a=org_b", "", "a b=c"]) {
      expect(parseKeep([value]).problems, value).toEqual([
        `--keep ${value}: expected <userId>=<orgId>, as in --keep user_1=org_1.`,
      ]);
    }
  });

  it("refuses two for one account, even when they name the same Organization", () => {
    expect(parseKeep(["user_ada=org_a", "user_ada=org_b"]).problems).toEqual([
      "--keep names user_ada twice (org_a and org_b): an account keeps one Organization.",
    ]);
    expect(parseKeep(["user_ada=org_a", "user_ada=org_a"]).problems).toHaveLength(1);
  });
});

describe("planKeepOne", () => {
  const a = org("org_a", [one("user_ada", "owner")]);
  const b = org("org_b", [one("user_ada", "owner")]);

  it("keeps the one named and deletes the one the account alone belongs to", () => {
    const plan = ready(planKeepOne(found([a, b]), keep(["user_ada", "org_a"])));

    expect(plan.choices).toEqual([
      {
        account: { id: "user_ada", name: "Ada" },
        keeps: { id: "org_a", name: "A" },
        drops: [
          {
            action: "delete",
            account: { id: "user_ada", name: "Ada" },
            organization: { id: "org_b", name: "B" },
            inventory: b.inventory,
          },
        ],
      },
    ]);
    expect(plan.headless).toEqual([]);
  });

  it("refuses an account given no Organization, naming its choices", () => {
    expect(planKeepOne(found([a, b]), keep())).toEqual({
      ok: false,
      problems: [
        "Ada (user_ada) belongs to A (org_a), B (org_b): name the one it keeps with " +
          "--keep user_ada=<orgId>.",
      ],
    });
  });

  it("refuses a --keep for an account not in several Organizations", () => {
    const plan = planKeepOne(found([a, b]), keep(["user_ada", "org_a"], ["user_zed", "org_z"]));

    expect(plan).toEqual({
      ok: false,
      problems: [
        "--keep user_zed=org_z: user_zed is not an account that belongs to several Organizations.",
      ],
    });
  });

  it("refuses a --keep of another account's Organization", () => {
    const own = org("org_c", [one("user_babbage", "owner")]);
    const plan = planKeepOne(found([a, b, own]), keep(["user_ada", "org_c"]));

    expect(plan).toEqual({
      ok: false,
      problems: [
        "--keep user_ada=org_c: Ada (user_ada) does not belong to org_c; it belongs to A " +
          "(org_a), B (org_b).",
      ],
    });
  });

  it("refuses a membership row named twice, which migration 0017's unique index refuses", () => {
    const plan = planKeepOne(
      {
        ...found([a, b]),
        duplicates: [
          {
            account: { id: "user_ada", name: "Ada" },
            organization: { id: "org_a", name: "A" },
            memberIds: ["m1", "m9"],
          },
        ],
      },
      keep(["user_ada", "org_a"]),
    );

    expect(plan).toEqual({
      ok: false,
      problems: [
        "Ada (user_ada) has 2 membership rows in A (org_a) (member ids m1, m9): delete all but " +
          "one of them, then run this again.",
      ],
    });
  });

  it("refuses to delete an Organization with a Generation running, and says what to do", () => {
    const since = new Date("2026-11-23T10:00:00.000Z");
    const busy = org("org_b", [one("user_ada", "owner")], { runningSince: since });

    expect(planKeepOne(found([a, busy]), keep(["user_ada", "org_a"]))).toEqual({
      ok: false,
      problems: [
        "B (org_b) has a Generation running since 2026-11-23T10:00:00.000Z: start the worker, " +
          "let it end, then stop the services and run this again.",
      ],
    });
  });

  it("lets an account leave an Organization with a Generation running: it stays", () => {
    const since = new Date("2026-11-23T10:00:00.000Z");
    const team = org("org_team", [one("user_ada"), one("user_babbage", "owner")], {
      runningSince: since,
    });

    expect(drops(planKeepOne(found([a, team]), keep(["user_ada", "org_a"])))).toEqual([
      "user_ada leave org_team",
    ]);
  });

  it("deletes a two-member Organization both members leave: the second is its last member", () => {
    const team = org("org_team", [
      one("user_ada", "member", 2, 1),
      one("user_babbage", "owner", 1),
    ]);
    const c = org("org_c", [one("user_babbage", "owner")]);
    const plan = planKeepOne(
      found([a, team, c]),
      keep(["user_ada", "org_a"], ["user_babbage", "org_c"]),
    );

    expect(drops(plan)).toEqual(["user_ada leave org_team", "user_babbage delete org_team"]);
    // The deletion counts what Ada's leave left: Charles's chat, none of Ada's.
    const deletion = ready(plan).choices[1]!.drops[0]!;
    expect(deletion.action === "delete" && deletion.inventory).toMatchObject({
      chats: 1,
      notifications: 0,
    });
  });

  it("lets accounts that share an Organization choose apart: one keeps it, the other leaves", () => {
    const team = org("org_team", [one("user_ada"), one("user_babbage", "owner,admin")]);
    const c = org("org_c", [one("user_babbage", "owner")]);

    expect(
      drops(
        planKeepOne(found([a, team, c]), keep(["user_ada", "org_a"], ["user_babbage", "org_team"])),
      ),
    ).toEqual(["user_ada leave org_team", "user_babbage delete org_c"]);
  });

  it("makes the member who joined first the owner when the only owner or admin leaves", () => {
    const team = org("org_team", [one("user_ada", "owner"), one("user_babbage"), one("user_ida")]);

    expect(drops(planKeepOne(found([a, team]), keep(["user_ada", "org_a"])))).toEqual([
      "user_ada leave org_team -> user_babbage",
    ]);
  });

  it("promotes no one when another owner or admin stays", () => {
    const team = org("org_team", [
      one("user_ada", "owner"),
      one("user_babbage"),
      one("user_ida", "admin"),
    ]);

    expect(drops(planKeepOne(found([a, team]), keep(["user_ada", "org_a"])))).toEqual([
      "user_ada leave org_team",
    ]);
  });

  it("passes the role on again when the promoted member leaves too", () => {
    const team = org("org_team", [one("user_ada", "owner"), one("user_babbage"), one("user_ida")]);
    const c = org("org_c", [one("user_babbage", "owner")]);

    expect(
      drops(
        planKeepOne(found([a, team, c]), keep(["user_ada", "org_a"], ["user_babbage", "org_c"])),
      ),
    ).toEqual([
      "user_ada leave org_team -> user_babbage",
      "user_babbage leave org_team -> user_ida",
    ]);
  });

  it("lists every Organization left with members but no owner or admin, touched or not", () => {
    const team = org("org_team", [one("user_ada"), one("user_babbage")]);
    const untouched = {
      id: "org_x",
      name: "X",
      members: [{ userId: "user_zed", role: "member" }],
    };
    const fine = { id: "org_y", name: "Y", members: [{ userId: "user_zed", role: "owner" }] };

    expect(
      ready(planKeepOne(found([a, team], [untouched, fine]), keep(["user_ada", "org_a"]))).headless,
    ).toEqual([
      { id: "org_team", name: "TEAM" },
      { id: "org_x", name: "X" },
    ]);
    // With no account in several Organizations, there is nothing to choose, and still a list.
    expect(planKeepOne(found([], [untouched, fine]), keep())).toEqual({
      ok: true,
      choices: [],
      headless: [{ id: "org_x", name: "X" }],
    });
  });
});

describe("describeKeepOne and summarizeKeepOne", () => {
  it("say what goes, and count it", () => {
    const a = org("org_a", [one("user_ada", "owner")]);
    const b = org("org_b", [one("user_ada", "owner")], {
      inventory: {
        repositories: 1,
        privateWikis: 1,
        chats: 1,
        llmConfiguration: true,
        githubAccounts: ["b-gh", "b-gh2"],
        generationRuns: 1,
        notifications: 0,
      },
    });
    const team = org("org_team", [one("user_ada", "owner", 1, 2), one("user_babbage")]);
    const plan = ready(planKeepOne(found([a, b, team]), keep(["user_ada", "org_a"])));

    expect(describeKeepOne(plan)).toEqual([
      "Ada (user_ada) keeps A (org_a)",
      "Ada (user_ada) deletes B (org_b), of which it is the last member, with:",
      "  1 Workspace entry (the repositories and their public wikis stay)",
      "  1 private wiki",
      "  1 chat",
      "  its LLM Configuration",
      "  2 GitHub App links: b-gh, b-gh2",
      "  1 Generation run",
      "  0 notifications",
      "  Ada's membership and the Organization's invitations, by cascade",
      "Ada (user_ada) leaves TEAM (org_team): its 1 chat and 2 notifications there are " +
        "deleted; TEAM keeps its repositories and the other members' chats; Charles " +
        "(user_babbage) becomes its owner",
    ]);
    expect(summarizeKeepOne(plan)).toBe(
      "1 Organization deleted, 1 membership ended, 1 member made owner",
    );
  });
});

describe("isAdminRole", () => {
  it("reads each spelling Better Auth stores", () => {
    const spellings: Record<string, boolean> = {
      owner: true,
      admin: true,
      member: false,
      "owner,admin": true,
      "member,admin": true,
      " admin ": true,
      "member, owner": true,
      "": false,
      administrator: false,
      "member,member": false,
    };
    for (const [role, admin] of Object.entries(spellings)) {
      expect(isAdminRole(role), JSON.stringify(role)).toBe(admin);
    }
  });
});
