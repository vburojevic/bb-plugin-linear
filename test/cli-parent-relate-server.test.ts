import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { createPlugin } from "../server.js";
import type { LinearClient } from "../src/linear/client.js";
import type { IssueNode } from "../src/linear/types.js";
import { createStore } from "../src/store/store.js";
import { issue, NOW, state, team } from "./helpers/store.js";

/*
 * Parents and relations from the CLI, through the real server wiring.
 *
 * Found live: an agent whose session had only `bb linear` created an issue
 * and could neither file it under its parent nor relate it to its neighbours,
 * because only the agent tools could. Only the Linear client is faked.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

const CREATED: IssueNode = {
  id: "new",
  identifier: "ENG-3",
  number: 3,
  title: "A sub-issue",
  description: null,
  url: "https://linear.app/acme/issue/ENG-3",
  branchName: null,
  priority: 0,
  estimate: null,
  dueDate: null,
  sortOrder: 0,
  subIssueSortOrder: null,
  labelIds: [],
  previousIdentifiers: [],
  startedAt: null,
  completedAt: null,
  canceledAt: null,
  triagedAt: null,
  archivedAt: null,
  createdAt: "2026-08-12T09:00:00.000Z",
  updatedAt: "2026-08-12T09:00:00.000Z",
  team: { id: "team_eng" },
  state: { id: "todo" },
  assignee: null,
  creator: null,
  project: null,
  projectMilestone: null,
  cycle: null,
  parent: { id: "a" },
};

async function fixture() {
  const creates: Record<string, unknown>[] = [];
  const updates: { issueId: string; input: Record<string, unknown> }[] = [];
  const relations: Record<string, unknown>[] = [];

  // Anything else fails loudly, so a passing test cannot have leaned on a
  // Linear call it did not mean to make — a lookup of a missing issue included.
  const client = new Proxy({} as LinearClient, {
    get: (_target, name) => {
      if (name === "then") return undefined;
      if (name === "createIssue") {
        return async (input: Record<string, unknown>) => {
          creates.push(input);
          return { issueCreate: { success: true, issue: CREATED } };
        };
      }
      if (name === "updateIssue") {
        return async (issueId: string, input: Record<string, unknown>) => {
          updates.push({ issueId, input });
          return {
            issueUpdate: {
              success: true,
              issue: {
                ...CREATED,
                id: issueId,
                identifier: "ENG-2",
                number: 2,
                title: "An issue",
                parent: typeof input["parentId"] === "string" ? { id: input["parentId"] } : null,
              },
            },
          };
        };
      }
      if (name === "createRelation") {
        return async (input: { issueId: string; relatedIssueId: string; type: string }) => {
          relations.push(input);
          return {
            issueRelationCreate: {
              success: true,
              issueRelation: {
                id: "rel_new",
                type: input.type,
                issue: { id: input.issueId },
                relatedIssue: { id: input.relatedIssueId },
              },
            },
          };
        };
      }
      return async () => {
        throw new Error(`Linear client method ${String(name)} is not faked`);
      };
    },
  });

  const { bb, harness } = createFakePluginHost({
    pluginId: "linear",
    settings: { apiKey: "lin_api_test", allowWrites: true },
    sdk: { projects: { list: async () => ({ projects: [] }) as never } },
  });
  cleanups.push(() => harness.lifecycle.dispose());
  await createPlugin(() => client)(bb as never);

  const store = createStore(bb.storage.database() as never);
  store.putTeams([team("team_eng", "ENG"), team("team_ops", "OPS")], NOW);
  store.replaceWorkflowStates("team_eng", [state("todo", "team_eng", "unstarted")]);
  store.putIssues(
    [
      issue({ id: "a", identifier: "ENG-1", number: 1, stateId: "todo" }),
      issue({ id: "b", identifier: "ENG-2", number: 2, stateId: "todo" }),
      // A team no project here is bound to.
      issue({ id: "o", identifier: "OPS-1", number: 1, teamId: "team_ops" }),
    ],
    NOW,
  );
  expect((await harness.behavior.runCli(["bind", "ENG", "--project", "p"])).exitCode).toBe(0);

  const run = async (argv: string[]) => {
    // Run from inside the bound project, as an agent's shell is.
    const result = await harness.behavior.runCli(argv, { projectId: "p" });
    return { exitCode: result.exitCode, output: `${result.stdout ?? ""}${result.stderr ?? ""}` };
  };
  return { run, creates, updates, relations };
}

describe("bb linear create --parent", () => {
  it("files the new issue under the parent, and says so", async () => {
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "sub-issue", "--parent", "ENG-1"]);
    expect(result.exitCode).toBe(0);
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({ title: "A sub-issue", parentId: "a" });
    expect(result.output).toContain("Created ENG-3");
    expect(result.output).toContain("under ENG-1");
  });

  it("creates nothing when the parent cannot be found", async () => {
    // An issue filed at the top level by mistake is worse than no issue: the
    // person who asked for a sub-issue will not go looking for it there.
    const { run, creates } = await fixture();
    const result = await run(["create", "A", "sub-issue", "--parent", "OPS-1"]);
    expect(result.exitCode).toBe(1);
    expect(creates).toEqual([]);
    expect(result.output).toContain("OPS-1");
  });

  it("still creates a top-level issue without the flag", async () => {
    const { run, creates } = await fixture();
    expect((await run(["create", "On", "its", "own"])).exitCode).toBe(0);
    expect(creates[0]).not.toHaveProperty("parentId");
  });

  it("creates nothing when --parent is given no issue", async () => {
    // `--parent "$PARENT"` with the variable unset, or `--parent --priority 1`:
    // dropping the flag would file the issue at the top level.
    const { run, creates } = await fixture();
    for (const argv of [
      ["create", "A", "sub-issue", "--parent"],
      ["create", "A", "sub-issue", "--parent", "--priority", "1"],
      ["create", "A", "sub-issue", "--parent", ""],
    ]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("--parent needs an issue such as ENG-42. Nothing was created.");
    }
    expect(creates).toEqual([]);
  });
});

describe("bb linear set --parent", () => {
  it("files an existing issue under another", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--parent", "ENG-1"]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { parentId: "a" } }]);
    expect(result.output).toContain("ENG-2: changed parent.");
  });

  it("clears the parent with none", async () => {
    const { run, updates } = await fixture();
    expect((await run(["set", "ENG-2", "--parent", "none"])).exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { parentId: null } }]);
  });

  it("refuses to make an issue its own parent", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--parent", "ENG-2"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
    expect(result.output).toContain("its own parent");
  });

  it("changes nothing when the parent cannot be found", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--parent", "OPS-1", "--priority", "1"]);
    expect(result.exitCode).toBe(1);
    expect(updates).toEqual([]);
  });

  it("changes nothing when --parent is given no issue", async () => {
    const { run, updates } = await fixture();
    const result = await run(["set", "ENG-2", "--parent", "--priority", "1"]);
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("--parent needs an issue such as ENG-42, or none to clear it.");
    expect(updates).toEqual([]);
  });
});

describe("bb linear relate", () => {
  it("records the relation in the direction it was typed", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "blocks", "ENG-2"]);
    expect(result.exitCode).toBe(0);
    expect(relations).toEqual([{ issueId: "a", relatedIssueId: "b", type: "blocks" }]);
    expect(result.output).toContain("ENG-1 now blocks ENG-2.");
  });

  it("names the relation for the types that have no direction", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "related", "ENG-2"]);
    expect(relations).toEqual([{ issueId: "a", relatedIssueId: "b", type: "related" }]);
    expect(result.output).toContain("ENG-1 is now marked related to ENG-2.");
  });

  it("reads a duplicate as a sentence", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-2", "duplicate", "ENG-1"]);
    expect(relations).toEqual([{ issueId: "b", relatedIssueId: "a", type: "duplicate" }]);
    expect(result.output).toContain("ENG-2 is now marked a duplicate of ENG-1.");
    // Read back from both sides, in the direction it was recorded.
    expect((await run(["issue", "ENG-2"])).output).toContain("duplicate of: ENG-1");
    expect((await run(["issue", "ENG-1"])).output).toContain("duplicated by: ENG-2");
  });

  it("refuses an issue outside the project's teams", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "blocks", "OPS-1"]);
    expect(result.exitCode).toBe(1);
    expect(relations).toEqual([]);
  });

  it("refuses to relate an issue to itself", async () => {
    const { run, relations } = await fixture();
    const result = await run(["relate", "ENG-1", "blocks", "ENG-1"]);
    expect(result.exitCode).toBe(1);
    expect(relations).toEqual([]);
  });
});

describe("bb linear issue", () => {
  it("shows the parent and the relations, so a link made here can be read back here", async () => {
    // Found live: after `set --parent`, the only place the CLI showed the
    // link was the parent's sub-issue list.
    const { run } = await fixture();
    expect((await run(["set", "ENG-2", "--parent", "ENG-1"])).exitCode).toBe(0);
    expect((await run(["relate", "ENG-2", "blocks", "ENG-1"])).exitCode).toBe(0);

    const child = await run(["issue", "ENG-2"]);
    expect(child.exitCode).toBe(0);
    expect(child.output).toContain("Parent: ENG-1 — An issue");
    expect(child.output).toContain("blocks: ENG-1 — An issue");

    const other = await run(["issue", "ENG-1"]);
    expect(other.output).toContain("blocked by: ENG-2 — An issue");
    expect(other.output).not.toContain("Parent:");
  });

  it("reads a similar relation back as similar, not related", async () => {
    const { run } = await fixture();
    expect((await run(["relate", "ENG-2", "similar", "ENG-1"])).exitCode).toBe(0);
    expect((await run(["issue", "ENG-2"])).output).toContain("similar: ENG-1 — An issue");
  });
});

describe("bb linear set --description", () => {
  it("replaces the description, keeping its line breaks", async () => {
    const { run, updates } = await fixture();
    const text = "## Outcome\n\n```mermaid\nflowchart LR\n  a --> b\n```";
    const result = await run(["set", "ENG-2", "--description", text]);
    expect(result.exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { description: text } }]);
    expect(result.output).toContain("ENG-2: changed description.");
  });

  it("clears the description with none", async () => {
    const { run, updates } = await fixture();
    expect((await run(["set", "ENG-2", "--description", "none"])).exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { description: null } }]);
  });

  it("refuses an empty description rather than wiping the issue by accident", async () => {
    // `--description "$(cat missing-file)"` arrives as an empty string.
    const { run, updates } = await fixture();
    for (const argv of [
      ["set", "ENG-2", "--description="],
      ["set", "ENG-2", "--description", "  \n"],
      ["set", "ENG-2", "--description"],
    ]) {
      const result = await run(argv);
      expect(result.exitCode).toBe(1);
      expect(result.output).toContain("--description needs some text, or none");
    }
    expect(updates).toEqual([]);
  });

  it("takes text that starts with -- through --description=", async () => {
    const { run, updates } = await fixture();
    const bare = await run(["set", "ENG-2", "--description", "--- Notes"]);
    expect(bare.exitCode).toBe(1);
    expect(bare.output).toContain("--description=<text>");
    expect(updates).toEqual([]);
    expect((await run(["set", "ENG-2", "--description=--- Notes\n\nKeep it."])).exitCode).toBe(0);
    expect(updates).toEqual([{ issueId: "b", input: { description: "--- Notes\n\nKeep it." } }]);
  });
});
