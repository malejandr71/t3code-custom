// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-fetch -- Unit & HTTP integration tests for Copilot Web context budgeting, replay truncation, and fast-route gating.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { startCopilotApiBridge, type CopilotTurnEngine } from "./apiBridge.ts";
import {
  canFastRouteToWordSafely,
  computeWaterFillCaps,
  fitPromptBalanced,
  isAutoCompactSummarizationTurn,
  resolveContentBlockBudget,
  truncateMiddleWithNotice,
} from "./promptContextBudget.ts";

NodeTest.describe("promptContextBudget", () => {
  NodeTest.it("water-fills multi-block tool_results without truncating short blocks", () => {
    const caps = computeWaterFillCaps([200, 18_000, 15_000, 10_000], 4_000, 2_000, 400);
    NodeAssert.equal(caps[0], 200);
    NodeAssert.equal(caps[1], 1_266);
    NodeAssert.equal(caps[2], 1_266);
    NodeAssert.equal(caps[3], 1_266);
    const total = caps.reduce((sum, v) => sum + v, 0);
    NodeAssert.ok(total <= 4_000, `expected total <= 4000, got ${total}`);
  });

  NodeTest.it("keeps full caps when blocks already fit under budget", () => {
    const caps = computeWaterFillCaps([300, 900, 1_100], 4_000, 2_000, 400);
    NodeAssert.deepEqual(caps, [2_000, 2_000, 2_000]);
  });

  NodeTest.it(
    "preserves recent turns, original goal/compact summary, AND latest follow-up even when history entries are huge",
    () => {
      const compactSummary = `### USER MESSAGE\nThis session is being continued from a previous conversation.\nPRIMARY-GOAL-SPEC: Fix Clerk sign-up continue card missing fields.\n${"s".repeat(9_000)}\nPRIMARY-GOAL-END`;
      const history: string[] = [compactSummary];
      for (let i = 1; i <= 40; i += 1) {
        history.push(`### PREVIOUS ASSISTANT REPLY\nChecked step ${i}`);
        history.push(
          `<tool_result call_id="t_${i}">\nSTEP-${i}-HEAD ${"x".repeat(25_000)} STEP-${i}-TAIL\n</tool_result>`,
        );
      }
      history.push("### USER MESSAGE\nانت لسه ما اكتشفتش المشكلة لحد دلوقتي");
      history.push("### PREVIOUS ASSISTANT REPLY\nLatest step before live");
      history.push(
        `<tool_result call_id="t_last">\nLAST-HISTORY-OUTPUT ${"z".repeat(28_000)}\n</tool_result>`,
      );

      const prompt = fitPromptBalanced({
        md: true,
        maxChars: 100_000,
        protocol: "### STRUCTURED ACTION DRAFTING FORMAT\n" + "p".repeat(2_000),
        system: "SYS-HEAD " + "i".repeat(35_000) + " SYS-TAIL",
        toolCatalog: "### ToolA\n" + "t".repeat(48_000),
        history,
        live: `<tool_result call_id="t_live">\nLIVE-RESULT ${"y".repeat(12_000)}\n</tool_result>`,
        transparentLabels: true,
        trimToolCatalog: (s, cap) => truncateMiddleWithNotice(s, cap),
        isWrapperUserMessage: () => false,
      });

      NodeAssert.ok(prompt.length <= 100_000, `prompt exceeded cap: ${prompt.length}`);
      NodeAssert.ok(
        prompt.includes("PRIMARY-GOAL-SPEC"),
        "original task / compact summary must stay pinned even after short user follow-up",
      );
      NodeAssert.ok(
        prompt.includes("انت لسه ما اكتشفتش المشكلة لحد دلوقتي"),
        "latest substantive user follow-up must also be preserved",
      );
      NodeAssert.ok(
        prompt.includes("LAST-HISTORY-OUTPUT"),
        "oversized last history entry must be truncated to fit, NOT break and wipe all history",
      );
      NodeAssert.ok(
        prompt.includes("Checked step 40") && prompt.includes("Checked step 38"),
        "multiple recent turns must survive in PRIOR WORKFLOW LOG",
      );
      NodeAssert.ok(prompt.includes("older item(s) left out"), "omission notice preserved");
      NodeAssert.ok(prompt.includes("SYS-HEAD"), "system instructions head preserved");
      NodeAssert.ok(prompt.includes("LIVE-RESULT"), "live tool result preserved");
    },
  );

  NodeTest.it("gives auto-compact summarization turns a large history window", () => {
    const history = Array.from({ length: 50 }, (_, idx) =>
      idx === 0
        ? "### USER MESSAGE\nORIGINAL-TASK: Build DCNAUTO labs"
        : `### PREVIOUS ASSISTANT REPLY\nTurn ${idx} finding: ${"a".repeat(1_200)}`,
    );
    const live =
      "### USER MESSAGE\nYour task is to create a detailed summary of the conversation so far, including primary request and intent.";

    NodeAssert.equal(
      isAutoCompactSummarizationTurn({ hasTools: false, historyCount: history.length, live }),
      true,
    );

    const prompt = fitPromptBalanced({
      md: true,
      maxChars: 100_000,
      protocol: "### PROTOCOL\n" + "p".repeat(1_500),
      system: "SYS-HEAD " + "s".repeat(40_000),
      toolCatalog: "",
      history,
      live,
      transparentLabels: true,
      trimToolCatalog: (s, cap) => truncateMiddleWithNotice(s, cap),
      isWrapperUserMessage: () => false,
    });

    NodeAssert.ok(prompt.length <= 100_000);
    NodeAssert.ok(prompt.includes("ORIGINAL-TASK: Build DCNAUTO labs"));
    NodeAssert.ok(prompt.includes("Turn 49 finding:"));
    NodeAssert.ok(prompt.includes("Turn 15 finding:"), "compact turn should retain 35+ turns");
  });

  NodeTest.it("blocks PowerPoint -> Word fast-route when Word lanes are full or saturated", () => {
    NodeAssert.equal(
      canFastRouteToWordSafely(
        { maxLanes: 16, busyCount: 6, ownedByKey: true, hasFreeUnownedLane: false },
        false,
      ),
      true,
    );
    NodeAssert.equal(
      canFastRouteToWordSafely(
        { maxLanes: 4, busyCount: 1, ownedByKey: false, hasFreeUnownedLane: false },
        false,
      ),
      false,
    );
    NodeAssert.equal(
      canFastRouteToWordSafely(
        { maxLanes: 16, busyCount: 3, ownedByKey: false, hasFreeUnownedLane: true },
        false,
      ),
      false,
    );
    NodeAssert.equal(
      canFastRouteToWordSafely(
        { maxLanes: 16, busyCount: 1, ownedByKey: false, hasFreeUnownedLane: true },
        false,
      ),
      true,
    );
  });

  NodeTest.it("resolves tighter replay vs live content budgets", () => {
    const replay = resolveContentBlockBudget({
      replay: true,
      maxToolOutputChars: 35_000,
      maxReplayChars: 2_000,
    });
    const live = resolveContentBlockBudget({
      replay: false,
      maxToolOutputChars: 35_000,
      maxReplayChars: 2_000,
      liveTotalBudgetChars: 28_000,
    });
    NodeAssert.equal(replay.perToolResultMax, 2_000);
    NodeAssert.equal(replay.totalToolResultBudget, 3_000);
    NodeAssert.equal(live.perToolResultMax, 35_000);
    NodeAssert.equal(live.totalToolResultBudget, 28_000);
  });

  NodeTest.it(
    "HTTP bridge: truncates replayed Anthropic parallel tool_results, preserves primary goal + follow-up + all live parallel outputs, and handles auto-compact cleanly",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-ctx-budget-"));
      const capturedPrompts: string[] = [];
      const engine: CopilotTurnEngine = {
        maxLanes: () => 4,
        hasBackend: (b) => b === "word" || b === "powerpoint",
        sendTurn: async (turn) => {
          capturedPrompts.push(turn.prompt);
          return { text: "ok", deckUrl: "about:blank", modelUsed: "Opus55" };
        },
        recoverPage: async () => {},
        close: async () => {},
      };
      const started = await startCopilotApiBridge(
        { port: 0, token: "t", profileDir: dir, log: () => {} },
        () => engine,
      );
      try {
        const bigTools = Array.from({ length: 60 }, (_, idx) => ({
          name: idx === 0 ? "Read" : idx === 1 ? "Bash" : `mcp__svc__tool_${idx}`,
          description: `Tool ${idx} ` + "d".repeat(600),
          input_schema: {
            type: "object",
            properties: { path: { type: "string", description: "p".repeat(120) } },
          },
        }));
        const messages: Array<Record<string, unknown>> = [
          {
            role: "user",
            content:
              "This session is being continued from a previous conversation.\nPRIMARY-CLERK-GOAL: Fix SignUpContinueCard missing fields and protect-check.\n" +
              "g".repeat(8_000),
          },
        ];
        for (let step = 1; step <= 14; step += 1) {
          messages.push({
            role: "assistant",
            content: [
              { type: "text", text: `Inspecting step ${step}` },
              {
                type: "tool_use",
                id: `tu_${step}_a`,
                name: "Read",
                input: { file_path: `/a${step}` },
              },
              {
                type: "tool_use",
                id: `tu_${step}_b`,
                name: "Read",
                input: { file_path: `/b${step}` },
              },
              {
                type: "tool_use",
                id: `tu_${step}_c`,
                name: "Bash",
                input: { command: `echo ${step}` },
              },
            ],
          });
          messages.push({
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: `tu_${step}_a`,
                content: `STEP-${step}-A ` + "a".repeat(22_000),
              },
              {
                type: "tool_result",
                tool_use_id: `tu_${step}_b`,
                content: `STEP-${step}-B ` + "b".repeat(22_000),
              },
              {
                type: "tool_result",
                tool_use_id: `tu_${step}_c`,
                content: `STEP-${step}-C ` + "c".repeat(22_000),
              },
            ],
          });
        }
        messages.push({ role: "user", content: "انت لسه ما اكتشفتش المشكلة لحد دلوقتي" });
        messages.push({
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_live_1", name: "Read", input: { file_path: "/live1" } },
            { type: "tool_use", id: "tu_live_2", name: "Read", input: { file_path: "/live2" } },
            { type: "tool_use", id: "tu_live_3", name: "Read", input: { file_path: "/live3" } },
          ],
        });
        messages.push({
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: "tu_live_1",
              content: "LIVE-1-HEAD " + "1".repeat(16_000) + " LIVE-1-TAIL",
            },
            {
              type: "tool_result",
              tool_use_id: "tu_live_2",
              content: "LIVE-2-HEAD " + "2".repeat(16_000) + " LIVE-2-TAIL",
            },
            {
              type: "tool_result",
              tool_use_id: "tu_live_3",
              content: "LIVE-3-HEAD " + "3".repeat(16_000) + " LIVE-3-TAIL",
            },
          ],
        });

        const res = await fetch(`http://127.0.0.1:${started.port}/word/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "ctx-budget-session",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            max_tokens: 1024,
            stream: false,
            system: "SYSTEM-HEAD " + "s".repeat(35_000) + " SYSTEM-TAIL",
            tools: bigTools,
            messages,
          }),
        });
        NodeAssert.equal(res.status, 200);
        await res.json();

        const prompt = capturedPrompts[0]!;
        NodeAssert.ok(prompt.length <= 100_000, `prompt exceeded 100K: ${prompt.length}`);
        NodeAssert.ok(
          prompt.includes("PRIMARY-CLERK-GOAL"),
          "primary goal / compact summary preserved",
        );
        NodeAssert.ok(
          prompt.includes("انت لسه ما اكتشفتش المشكلة لحد دلوقتي"),
          "user follow-up preserved",
        );
        NodeAssert.ok(
          prompt.includes("Inspecting step 14") &&
            prompt.includes("Inspecting step 12") &&
            prompt.includes("Inspecting step 10"),
          "recent multi-tool turns must survive instead of being wiped by uncapped 35K tool_results",
        );
        NodeAssert.ok(
          prompt.includes("LIVE-1-HEAD") &&
            prompt.includes("LIVE-2-HEAD") &&
            prompt.includes("LIVE-3-HEAD"),
          "all 3 parallel live tool results must survive (middle tool result must not be obliterated)",
        );

        // Also verify an auto-compact summarization turn gets broad history visibility.
        const compactMessages = [
          ...messages,
          {
            role: "user",
            content:
              "Your task is to create a detailed summary of the conversation so far, including primary request and intent.",
          },
        ];
        const compactRes = await fetch(`http://127.0.0.1:${started.port}/word/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "ctx-compact-session",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            max_tokens: 4096,
            stream: false,
            system: "COMPACT-SYS " + "s".repeat(25_000),
            messages: compactMessages,
          }),
        });
        NodeAssert.equal(compactRes.status, 200);
        await compactRes.json();
        const compactPrompt = capturedPrompts[1]!;
        NodeAssert.ok(compactPrompt.length <= 100_000);
        NodeAssert.ok(compactPrompt.includes("PRIMARY-CLERK-GOAL"));
        NodeAssert.ok(
          compactPrompt.includes("Inspecting step 1") &&
            compactPrompt.includes("Inspecting step 14"),
          "auto-compact prompt should keep all 14 replayed turns intact",
        );
      } finally {
        await started.close();
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  NodeTest.it(
    "HTTP bridge: keeps PowerPoint heavy Opus on PowerPoint when Word lanes are owned so active Word sessions retain newConversation=false",
    async () => {
      const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "copilot-fastroute-gate-"));
      const recorded: Array<{ backend: string; lane: number; newConversation: boolean }> = [];
      const engine: CopilotTurnEngine = {
        maxLanes: () => 2,
        hasBackend: (b) => b === "word" || b === "powerpoint",
        sendTurn: async (turn) => {
          recorded.push({
            backend: turn.model.backend ?? "powerpoint",
            lane: turn.lane ?? 0,
            newConversation: Boolean(turn.newConversation),
          });
          return { text: "done", deckUrl: "about:blank", modelUsed: "Opus55" };
        },
        recoverPage: async () => {},
        close: async () => {},
      };
      const started = await startCopilotApiBridge(
        { port: 0, token: "t", profileDir: dir, log: () => {} },
        () => engine,
      );
      try {
        // Occupy both Word lanes with 2 distinct Word sessions.
        for (const sid of ["word-s1", "word-s2"]) {
          const r = await fetch(`http://127.0.0.1:${started.port}/word/v1/messages`, {
            method: "POST",
            headers: {
              "x-api-key": "t",
              "content-type": "application/json",
              "x-claude-code-session-id": sid,
            },
            body: JSON.stringify({
              model: "claude-opus-5.5",
              max_tokens: 256,
              stream: false,
              output_config: { effort: "max" },
              messages: [{ role: "user", content: `task for ${sid}` }],
            }),
          });
          NodeAssert.equal(r.status, 200);
          await r.json();
        }

        // Now send a PowerPoint heavy Opus (effort=max) request: Word has 0 free unowned lanes,
        // so it must stay on PowerPoint instead of evicting word-s1/word-s2!
        const pptRes = await fetch(`http://127.0.0.1:${started.port}/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "ppt-s1",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            max_tokens: 256,
            stream: false,
            output_config: { effort: "max" },
            messages: [{ role: "user", content: "heavy ppt task" }],
          }),
        });
        NodeAssert.equal(pptRes.status, 200);
        await pptRes.json();
        NodeAssert.equal(
          recorded[2]!.backend,
          "powerpoint",
          "must not fast-route to Word when Word has no free unowned lane",
        );

        // Turn 2 on word-s1 must still continue its Word conversation (newConversation=false)!
        const wordTurn2 = await fetch(`http://127.0.0.1:${started.port}/word/v1/messages`, {
          method: "POST",
          headers: {
            "x-api-key": "t",
            "content-type": "application/json",
            "x-claude-code-session-id": "word-s1",
          },
          body: JSON.stringify({
            model: "claude-opus-5.5",
            max_tokens: 256,
            stream: false,
            output_config: { effort: "max" },
            messages: [
              { role: "user", content: "task for word-s1" },
              { role: "assistant", content: "done" },
              { role: "user", content: "next step" },
            ],
          }),
        });
        NodeAssert.equal(wordTurn2.status, 200);
        await wordTurn2.json();
        NodeAssert.equal(recorded[3]!.backend, "word");
        NodeAssert.equal(
          recorded[3]!.newConversation,
          false,
          "active Word session must keep delta continuity without being evicted by PowerPoint",
        );
      } finally {
        await started.close();
        NodeFS.rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});
