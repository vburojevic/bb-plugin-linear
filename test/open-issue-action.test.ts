// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { loadPluginApp } from "@get-bb/plugin-sdk/testing/app";
import type { PluginMessageActionContext } from "@get-bb/plugin-sdk/app";
import { ISSUE_TAB } from "../app/tabs.js";

/**
 * "Open in Linear" opens tabs through the callback context's `panel`, the
 * name bb 0.51 gives the side panel controller. The context here carries no
 * `experimental_panel`, so reading the old name fails this test.
 */
async function runOpenIssue(text: string, selectedText?: string) {
  const app = await loadPluginApp(() => import("../app.js"));
  const action = app.messageActions.find((entry) => entry.id === "open-issue");
  expect(action?.title).toBe("Open in Linear");
  const openTab = vi.fn(() => true);
  const context = {
    message: { text },
    selectedText,
    panel: { openTab },
  } as unknown as PluginMessageActionContext;
  await action?.run?.(context);
  return openTab.mock.calls.map(([options]) => options);
}

describe("Open in Linear message action", () => {
  it("opens one issue tab per identifier the message names", async () => {
    expect(await runOpenIssue("Fixed ENG-42 and ENG-7.")).toEqual([
      { tab: ISSUE_TAB, title: "ENG-42", params: { issueId: "ENG-42" } },
      { tab: ISSUE_TAB, title: "ENG-7", params: { issueId: "ENG-7" } },
    ]);
  });

  it("prefers the selection over the whole message", async () => {
    expect(await runOpenIssue("Fixed ENG-42 and ENG-7.", "ENG-7")).toEqual([
      { tab: ISSUE_TAB, title: "ENG-7", params: { issueId: "ENG-7" } },
    ]);
  });

  it("falls back to the thread's own issue tab when none is named", async () => {
    expect(await runOpenIssue("No identifiers here.")).toEqual([{ tab: ISSUE_TAB }]);
  });
});
