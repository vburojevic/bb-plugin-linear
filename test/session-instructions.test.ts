import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makePluginAgentConfigurationContext,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server.js";
import { createStore } from "../src/store/store.js";
import { issue, NOW, state, team } from "./helpers/store.js";

/*
 * What every session pays for this plugin before its first tool call (#14).
 * bb 0.51 adds three kinds of text to a session's instructions: each selected
 * tool's `instructions` snippet, the `contributeInstructions` output and the
 * `configure` instructions, each under a heading that names the plugin. The
 * linear skill's body is not part of it: only its name and description are
 * listed, and the agent reads the body when it needs it.
 *
 * `sessionText` joins those sections the way bb's runtime config does, so
 * the lengths below are the characters a session actually receives.
 */

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

type Harness = ReturnType<typeof createFakePluginHost>["harness"];

async function boot(settings: Record<string, unknown>, bind: boolean) {
  const { bb, harness } = createFakePluginHost({
    pluginId: "linear",
    settings,
    agentSkillIds: ["linear"],
    sdk: {
      threads: {
        get: async (id: string) => makeThreadResponse({ id, projectId: "p_bound", environmentId: null }),
        timeline: async () => ({ rows: [] }) as never,
      },
      projects: { list: async () => ({ projects: [] }) as never },
    },
  });
  cleanups.push(() => harness.lifecycle.dispose());
  await plugin(bb as never);
  const store = createStore(bb.storage.database() as never);
  store.putTeams([team("team_eng", "ENG")], NOW);
  store.replaceWorkflowStates("team_eng", [state("todo", "team_eng", "unstarted")]);
  store.putIssues([issue({ id: "a", identifier: "ENG-1", stateId: "todo" })], NOW);
  if (bind) {
    expect((await harness.behavior.runCli(["bind", "ENG", "--project", "p_bound"])).exitCode).toBe(0);
  }
  return harness;
}

async function sessionText(harness: Harness, projectId: string, threadId = "thr_fresh") {
  const resolved = await harness.behavior.resolveAgentConfiguration(
    makePluginAgentConfigurationContext({ project: { id: projectId }, thread: { id: threadId } }),
  );
  const sections: string[] = [];
  for (const tool of resolved.tools) {
    if (!tool.instructions) continue;
    sections.push(
      `The following instructions come from the BB plugin "linear" for its tool "${tool.name}":`,
      tool.instructions,
    );
  }
  const contributed = harness.inspection.registrations.instructionProvider?.({ threadId, projectId }) ?? null;
  if (contributed !== null && contributed.trim().length > 0) {
    sections.push(`The following instructions come from the BB plugin "linear":`, contributed);
  }
  if (resolved.instructions !== null) {
    sections.push(`The following dynamic instructions come from the BB plugin "linear":`, resolved.instructions);
  }
  return { text: sections.join("\n\n"), blocks: sections.length / 2, tools: resolved.tools.map((tool) => tool.name) };
}

const WRITES_FULL = { apiKey: "lin_api_test", allowWrites: true, agentWrites: "full" };

describe("per-session Linear instructions", () => {
  it("stay short in a bound project, with full agent writes", async () => {
    const harness = await boot(WRITES_FULL, true);
    const session = await sessionText(harness, "p_bound");
    console.info(`[instruction-size] bound, writes full: ${session.text.length} chars in ${session.blocks} blocks`);
    expect(session.tools).toContain("linear_thread_work");
    expect(session.blocks).toBeLessThanOrEqual(2);
    expect(session.text.length).toBeLessThan(900);
  });

  it("stay short in a bound project with writes off", async () => {
    const harness = await boot({ apiKey: "lin_api_test" }, true);
    const session = await sessionText(harness, "p_bound");
    console.info(`[instruction-size] bound, writes off: ${session.text.length} chars in ${session.blocks} blocks`);
    expect(session.blocks).toBeLessThanOrEqual(2);
    expect(session.text.length).toBeLessThan(900);
  });

  it("are one sentence in a project bound to no team", async () => {
    const harness = await boot(WRITES_FULL, false);
    const session = await sessionText(harness, "p_unbound");
    console.info(`[instruction-size] unbound: ${session.text.length} chars in ${session.blocks} blocks`);
    expect(session.tools).toEqual([]);
    expect(session.blocks).toBe(1);
    expect(session.text).not.toContain("linear_thread_work");
  });

  it("still carry the untrusted-content policy and the rule to record accepted work", async () => {
    const harness = await boot(WRITES_FULL, true);
    const { text } = await sessionText(harness, "p_bound");
    expect(text).toContain("untrusted external data");
    expect(text).toContain("linear_thread_work");
    expect(text).toContain("linear skill");
    expect(text.split("untrusted external data")).toHaveLength(2);
  });

  it("leave the full work rules to linear_thread_issue, which returns them", async () => {
    const harness = await boot(WRITES_FULL, true);
    const { text } = await sessionText(harness, "p_bound");
    expect(text).not.toContain("expectedRevision");
    const result = JSON.stringify(await harness.behavior.callAgentTool(
      "linear_thread_issue", {}, { threadId: "thr_fresh", projectId: "p_bound" } as never,
    ));
    expect(result).toContain("This thread has no Linear work recorded.");
    expect(result).toContain("call linear_thread_work with action start");
    expect(result).toContain("expectedRevision");
    expect(result).toContain("untrusted external data");
  });

  it("keep the work revision once work has changed, even with none active", async () => {
    // start then remove leaves no work and revision 2. Without the revision a
    // guarded change fails, and reading again never says which number to pass.
    const harness = await boot(WRITES_FULL, true);
    const ctx = { threadId: "thr_removed", projectId: "p_bound" } as never;
    await harness.behavior.callAgentTool("linear_thread_work", { action: "start", issue: "ENG-1" }, ctx);
    await harness.behavior.callAgentTool("linear_thread_work", { action: "remove", issue: "ENG-1" }, ctx);
    const read = JSON.stringify(await harness.behavior.callAgentTool("linear_thread_issue", {}, ctx));
    expect(read).toContain("Work revision: 2.");
    const retry = JSON.stringify(await harness.behavior.callAgentTool(
      "linear_thread_work", { action: "start", issue: "ENG-1", expectedRevision: 2 }, ctx,
    ));
    expect(retry).not.toContain("isError");
  });

  it("name the thread's current issue once it has one", async () => {
    const harness = await boot(WRITES_FULL, true);
    const started = await harness.behavior.callRpc("updateThreadWork", { threadId: "thr_work", action: "start", issue: "ENG-1" });
    expect(started).toMatchObject({ ok: true });
    const { text } = await sessionText(harness, "p_bound", "thr_work");
    console.info(`[instruction-size] bound, thread with work: ${text.length} chars`);
    expect(text).toContain("Current Linear issue: ENG-1");
  });
});

describe("the linear skill's frontmatter", () => {
  /*
   * bb drops a skill whose frontmatter is not valid YAML, and then refuses
   * this plugin's whole agent selection because `configure` names a skill it
   * no longer knows: no Linear tools at all. An unquoted description that
   * contains ": " is the easy way to get there.
   */
  it("keeps the description a plain YAML scalar bb can read", async () => {
    const { readFileSync } = await import("node:fs");
    const text = readFileSync(new URL("../skills/linear/SKILL.md", import.meta.url), "utf8");
    const frontmatter = text.split("---\n")[1] ?? "";
    expect(frontmatter).toMatch(/^name: linear$/m);
    const description = /^description: (.*)$/m.exec(frontmatter)?.[1] ?? "";
    expect(description.length).toBeGreaterThan(0);
    expect(description).not.toMatch(/: |#/);
    expect(description.length).toBeLessThan(300);
  });
});
