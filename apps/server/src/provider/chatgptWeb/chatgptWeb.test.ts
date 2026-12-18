// oxlint-disable effecttsgo/node-builtin-import -- Standalone ChatGPT Web ACP integration and fixture tests.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeReadline from "node:readline";
import * as NodeURL from "node:url";

import { describe, it } from "vite-plus/test";

import {
  buildConversationStreamTapScript,
  buildExtractLatestAssistantStateScript,
  cleanStaleChromiumLocks,
  classifyAuthProbe,
  computeStreamDelta,
  createChatGptWireParser,
  hasAuthenticatedStorageState,
  hasDilMarkup,
  hasToolCallMarkup,
  isBareEmptyCodeFence,
  resolveDesktopUserAgent,
  seedLegacyStorageStateIfNeeded,
  shouldUseHeadless,
  stripDilMarkupToMarkdown,
  trimUnfinishedTailBlock,
  writeSessionState,
} from "./browserEngine.ts";
import { modelsForCapabilities, resolveChatGptWebModelTarget } from "./modelCatalog.ts";
import {
  buildAgentSystemEnvelope,
  extractStreamableProse,
  extractT3PromptContext,
  looksLikeInabilityRefusal,
  parseAssistantTurnOutput,
} from "./toolProtocol.ts";
import { ChatGptWebToolExecutor } from "./toolExecutor.ts";

describe("chatgptWeb.modelCatalog", () => {
  it("filters catalog based on Sol and Pro account capabilities", () => {
    const solModels = modelsForCapabilities({ solAvailable: true, proAvailable: true });
    NodeAssert.ok(solModels.some((m) => m.slug === "chatgpt-web/gpt-6.2-sol"));
    NodeAssert.ok(solModels.some((m) => m.slug === "chatgpt-web/gpt-6-pro"));
    NodeAssert.ok(!solModels.some((m) => m.slug === "chatgpt-web/luna"));

    const noProModels = modelsForCapabilities({ solAvailable: true, proAvailable: false });
    NodeAssert.ok(!noProModels.some((m) => m.slug === "chatgpt-web/gpt-6-pro"));

    const lunaModels = modelsForCapabilities({ solAvailable: false, proAvailable: false });
    NodeAssert.deepEqual(
      lunaModels.map((m) => m.slug),
      ["chatgpt-web/luna"],
    );
  });

  it("resolves target family, variant, and effort across web models", () => {
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/gpt-6.2-sol", "xhigh"), {
      slug: "chatgpt-web/gpt-6.2-sol",
      family: "6.2",
      variant: "sol",
      defaultEffort: "xhigh",
    });
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/gpt-6-pro", "low"), {
      slug: "chatgpt-web/gpt-6-pro",
      family: "6",
      variant: "astra",
      defaultEffort: "max",
      fixedEffort: "max",
    });
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/gpt-5.6-instant", "high"), {
      slug: "chatgpt-web/gpt-5.6-instant",
      family: "5.6",
      variant: "instant",
      defaultEffort: "low",
      fixedEffort: "low",
    });
    NodeAssert.deepEqual(resolveChatGptWebModelTarget("chatgpt-web/luna", "low"), {
      slug: "chatgpt-web/luna",
      family: "luna",
      variant: "luna",
      defaultEffort: "low",
    });
  });
});

describe("chatgptWeb.toolProtocol", () => {
  it("builds full autonomous capability prompt with anti-refusal, sudo, and MCP guidance", () => {
    const prompt = buildAgentSystemEnvelope({
      cwd: "/tmp/project",
      mcpServers: [{ name: "t3-code", transport: "http" }],
      skills: [{ name: "sample", description: "Sample skill", path: "/tmp/SKILL.md" }],
    });
    for (const token of [
      "STRICT ANTI-REFUSAL RULE",
      "bash",
      "sudo",
      "request_secret",
      "read_file",
      "write_file",
      "edit_file",
      "view_image",
      "mcp_call",
      "t3-code (http)",
      "sample: /tmp/SKILL.md",
    ]) {
      NodeAssert.ok(prompt.includes(token), `Expected envelope to include ${token}`);
    }
  });

  it("parses raw, fenced, and batched <t3_tool_call> tags plus <think> blocks", () => {
    const raw = [
      "<think>Planning next reads</think>",
      "Checking two files.",
      "<t3_tool_call>",
      '{"name": "read_file", "arguments": {"path": "a.txt"}}',
      "</t3_tool_call>",
      "```xml",
      "<t3_tool_call>",
      '{"name": "bash", "arguments": {"command": "ls -la"}}',
      "</t3_tool_call>",
      "```",
    ].join("\n");

    const parsed = parseAssistantTurnOutput(raw);
    NodeAssert.equal(parsed.thoughtText, "Planning next reads");
    NodeAssert.equal(parsed.visibleText, "Checking two files.");
    NodeAssert.equal(parsed.toolCalls.length, 2);
    NodeAssert.equal(parsed.toolCalls[0]?.name, "read_file");
    NodeAssert.deepEqual(parsed.toolCalls[0]?.arguments, { path: "a.txt" });
    NodeAssert.equal(parsed.toolCalls[1]?.name, "bash");
    NodeAssert.deepEqual(parsed.toolCalls[1]?.arguments, { command: "ls -la" });
  });

  it("parses fenced <t3_tool_call> blocks regardless of markdown fence language tag", () => {
    const raw = [
      "Running command now.",
      "```html",
      "<t3_tool_call>",
      '{"name": "bash", "arguments": {"command": "echo hi"}}',
      "</t3_tool_call>",
      "```",
      "```tool",
      "<t3_tool_call>",
      '{"name": "read_file", "arguments": {"path": "README.md"}}',
      "</t3_tool_call>",
      "```",
    ].join("\n");

    const parsed = parseAssistantTurnOutput(raw);
    NodeAssert.equal(parsed.visibleText, "Running command now.");
    NodeAssert.equal(parsed.toolCalls.length, 2);
    NodeAssert.equal(parsed.toolCalls[0]?.name, "bash");
    NodeAssert.equal(parsed.toolCalls[1]?.name, "read_file");

    NodeAssert.equal(extractStreamableProse("Wait...\n```tool\n<t3_tool"), "Wait...\n");
    NodeAssert.equal(
      extractStreamableProse("Ok.\n```html\n<t3_tool_call>\n{}\n</t3_tool_call>\n```"),
      "Ok.\n",
    );
  });

  it("withholds partial <t3_ prefixes while streaming prose cleanly", () => {
    NodeAssert.equal(extractStreamableProse("Hello world\n<t3_tool"), "Hello world\n");
    NodeAssert.equal(
      extractStreamableProse("Done.\n<t3_tool_call>\n{}\n</t3_tool_call>\nAll set."),
      "Done.\n\nAll set.",
    );
  });

  it("detects inability refusal phrases for corrective retry", () => {
    NodeAssert.equal(
      looksLikeInabilityRefusal("Sorry, I cannot access your local files or terminal."),
      true,
    );
    NodeAssert.equal(looksLikeInabilityRefusal("Here is the updated file."), false);
  });
});

it("rejects detached arguments and preserves the order and contents of complete tool calls", () => {
  const script = "printf '%s' '```'";

  const parsed = parseAssistantTurnOutput(
    [
      "Checking files.",
      "t3_tool_call",
      '{"name":"read_file","arguments":{"path":"README.md"}}',
      "```t3_tool_call",
      JSON.stringify({ name: "bash", arguments: { command: script } }),
      "```",
      '<t3_tool_call>{"name":"propose_plan","arguments":{"markdown":"Plan"}}</t3_tool_call>',
    ].join("\n"),
  );

  NodeAssert.equal(parsed.visibleText, "Checking files.");
  NodeAssert.deepEqual(
    parsed.toolCalls.map((call) => call.name),
    ["read_file", "bash", "propose_plan"],
  );
  NodeAssert.equal(parsed.toolCalls[1]?.arguments.command, script);
  NodeAssert.equal(parsed.malformedToolCallCount, 0);

  const corrupt = parseAssistantTurnOutput('Checking files.\nsh","arguments":{"command":"abc');
  NodeAssert.equal(corrupt.visibleText, "Checking files.");
  NodeAssert.equal(corrupt.malformedToolCallCount, 1);
  NodeAssert.deepEqual(corrupt.toolCalls, []);
});

describe("chatgptWeb.browserEngine", () => {
  it("distinguishes confirmed login loss from an unavailable or unreadable auth probe", () => {
    NodeAssert.deepEqual(classifyAuthProbe({ sessionStatus: 200, hasSessionCreds: true }), {
      loggedIn: true,
    });
    NodeAssert.deepEqual(classifyAuthProbe({ sessionStatus: 200, hasSessionCreds: false }), {
      loggedIn: false,
    });
    NodeAssert.deepEqual(classifyAuthProbe({ sessionStatus: 401 }), {
      loggedIn: false,
      expired: true,
    });
    for (const sessionStatus of [0, 200, 403, 429, 503]) {
      NodeAssert.deepEqual(classifyAuthProbe({ sessionStatus }), {
        loggedIn: false,
        transient: true,
      });
    }
  });

  it("checks session_state.json and ChatGPT auth cookies cleanly", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-auth-"));
    try {
      const missingLegacy = NodePath.join(tmpRoot, "no-legacy.json");
      const emptyDir = NodePath.join(tmpRoot, "empty");
      NodeAssert.equal(hasAuthenticatedStorageState(emptyDir, missingLegacy), false);

      const sessionDir = NodePath.join(tmpRoot, "session");
      writeSessionState(sessionDir, { logged_in: true, email: "user@example.com" });
      NodeAssert.equal(hasAuthenticatedStorageState(sessionDir, missingLegacy), true);

      const cookieDir = NodePath.join(tmpRoot, "cookies");
      NodeFS.mkdirSync(cookieDir, { recursive: true });
      NodeFS.writeFileSync(
        NodePath.join(cookieDir, "storage-state.json"),
        JSON.stringify({
          cookies: [{ name: "_puid", domain: ".chatgpt.com", value: "abc" }],
        }),
      );
      NodeAssert.equal(hasAuthenticatedStorageState(cookieDir, missingLegacy), true);

      // Expired session_state.json (logged_in: false) overrides stale storage cookies.
      writeSessionState(cookieDir, { logged_in: false, email: null });
      NodeAssert.equal(hasAuthenticatedStorageState(cookieDir, missingLegacy), false);

      // Omitting legacyStoragePath never seeds from external app paths.
      const isolatedDir = NodePath.join(tmpRoot, "isolated");
      NodeAssert.equal(seedLegacyStorageStateIfNeeded(isolatedDir), false);
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("defaults to silent headless mode and resolves a non-HeadlessChrome User-Agent", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-ua-"));
    const prevHeadless = process.env.CHATGPT_WEB_HEADLESS;
    const prevShow = process.env.CHATGPT_WEB_SHOW_WINDOW;
    try {
      delete process.env.CHATGPT_WEB_HEADLESS;
      delete process.env.CHATGPT_WEB_SHOW_WINDOW;
      NodeAssert.equal(shouldUseHeadless(), true);

      process.env.CHATGPT_WEB_HEADLESS = "0";
      NodeAssert.equal(shouldUseHeadless(), false);
      delete process.env.CHATGPT_WEB_HEADLESS;

      process.env.CHATGPT_WEB_SHOW_WINDOW = "1";
      NodeAssert.equal(shouldUseHeadless(), false);
      delete process.env.CHATGPT_WEB_SHOW_WINDOW;

      const defaultUa = resolveDesktopUserAgent(undefined, tmpRoot);
      NodeAssert.ok(defaultUa.includes("Chrome/"));
      NodeAssert.ok(!defaultUa.includes("HeadlessChrome"));

      writeSessionState(tmpRoot, {
        logged_in: true,
        email: "user@example.com",
        userAgent:
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/159.0.0.0 Safari/537.36",
      });
      const savedUa = resolveDesktopUserAgent(undefined, tmpRoot);
      NodeAssert.equal(
        savedUa,
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36",
      );
    } finally {
      if (prevHeadless === undefined) delete process.env.CHATGPT_WEB_HEADLESS;
      else process.env.CHATGPT_WEB_HEADLESS = prevHeadless;
      if (prevShow === undefined) delete process.env.CHATGPT_WEB_SHOW_WINDOW;
      else process.env.CHATGPT_WEB_SHOW_WINDOW = prevShow;
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("extracts sibling markdown answers from grouped [data-turn-key] and legacy turns", () => {
    class MiniNode {
      readonly nodeType: number;
      private readonly rawText: string | null;
      parentElement: MiniElement | null = null;
      constructor(nodeType: number, text: string | null) {
        this.nodeType = nodeType;
        this.rawText = text;
      }
      get textContent(): string | null {
        return this.rawText;
      }
      compareDocumentPosition(other: MiniNode): number {
        const order: MiniNode[] = [];
        let root: MiniElement | null = this as unknown as MiniElement;
        while (root.parentElement) root = root.parentElement;
        const walk = (n: MiniNode) => {
          order.push(n);
          if (n instanceof MiniElement) {
            for (const c of n.childNodes) walk(c);
          }
        };
        walk(root);
        const i1 = order.indexOf(this);
        const i2 = order.indexOf(other);
        if (i1 < 0 || i2 < 0 || i1 === i2) return 0;
        return i1 < i2 ? 4 : 2;
      }
    }

    class MiniElement extends MiniNode {
      readonly tagName: string;
      readonly attrs: Record<string, string>;
      readonly childNodes: MiniNode[] = [];
      readonly isConnected = true;
      constructor(
        tagName: string,
        attrs: Record<string, string> = {},
        children: Array<MiniNode | string> = [],
      ) {
        super(1, null);
        this.tagName = tagName.toUpperCase();
        this.attrs = { ...attrs };
        for (const ch of children) {
          const node = typeof ch === "string" ? new MiniNode(3, ch) : ch;
          node.parentElement = this;
          this.childNodes.push(node);
        }
      }
      get children(): MiniElement[] {
        return this.childNodes.filter((c): c is MiniElement => c instanceof MiniElement);
      }
      get className(): string {
        return this.attrs.class ?? "";
      }
      override get textContent(): string {
        return this.childNodes.map((c) => c.textContent ?? "").join("");
      }
      getAttribute(name: string): string | null {
        return Object.prototype.hasOwnProperty.call(this.attrs, name) ? this.attrs[name]! : null;
      }
      hasAttribute(name: string): boolean {
        return Object.prototype.hasOwnProperty.call(this.attrs, name);
      }
      matches(selector: string): boolean {
        const parts: string[] = [];
        let depthParen = 0;
        let depthBracket = 0;
        let start = 0;
        for (let i = 0; i < selector.length; i++) {
          const ch = selector[i];
          if (ch === "(") depthParen++;
          else if (ch === ")" && depthParen > 0) depthParen--;
          else if (ch === "[") depthBracket++;
          else if (ch === "]" && depthBracket > 0) depthBracket--;
          else if (ch === "," && depthParen === 0 && depthBracket === 0) {
            parts.push(selector.slice(start, i).trim());
            start = i + 1;
          }
        }
        parts.push(selector.slice(start).trim());
        return parts.some((part) => matchCompound(this, part));
      }
      closest(selector: string): MiniElement | null {
        for (let cur: MiniElement | null = this; cur; cur = cur.parentElement) {
          if (cur.matches(selector)) return cur;
        }
        return null;
      }
      querySelectorAll(selector: string): MiniElement[] {
        const out: MiniElement[] = [];
        const visit = (el: MiniElement) => {
          for (const ch of el.children) {
            if (ch.matches(selector)) out.push(ch);
            visit(ch);
          }
        };
        visit(this);
        return out;
      }
      querySelector(selector: string): MiniElement | null {
        return this.querySelectorAll(selector)[0] ?? null;
      }
    }

    const matchSimple = (el: MiniElement, token: string): boolean => {
      if (!token) return true;
      if (token.startsWith(".")) {
        const cls = token.slice(1);
        return el.className.split(/\s+/).includes(cls);
      }
      if (token.startsWith("[")) {
        const inner = token.slice(1, -1);
        const eqIdx = inner.indexOf("=");
        if (eqIdx < 0) return el.hasAttribute(inner);
        const rawKey = inner.slice(0, eqIdx);
        const val = inner.slice(eqIdx + 1).replace(/^["']|["']$/g, "");
        if (rawKey.endsWith("^")) {
          return (el.getAttribute(rawKey.slice(0, -1)) ?? "").startsWith(val);
        }
        if (rawKey.endsWith("*")) {
          return (el.getAttribute(rawKey.slice(0, -1)) ?? "").includes(val);
        }
        return el.getAttribute(rawKey) === val;
      }
      return el.tagName.toLowerCase() === token.toLowerCase();
    };

    const matchCompound = (el: MiniElement, sel: string): boolean => {
      const notIdx = sel.indexOf(":not(");
      if (notIdx >= 0) {
        const before = sel.slice(0, notIdx);
        const closeIdx = sel.lastIndexOf(")");
        const neg = sel.slice(notIdx + 5, closeIdx);
        if (!matchCompound(el, before)) return false;
        if (neg.endsWith(" *")) {
          const ancSel = neg.slice(0, -2).trim();
          if (el.parentElement?.closest(ancSel)) return false;
        } else if (el.matches(neg)) {
          return false;
        }
        return true;
      }
      const hasIdx = sel.indexOf(":has(");
      if (hasIdx >= 0) {
        const before = sel.slice(0, hasIdx);
        const closeIdx = sel.lastIndexOf(")");
        const inner = sel.slice(hasIdx + 5, closeIdx);
        if (!matchCompound(el, before)) return false;
        return el.querySelectorAll(inner).length > 0;
      }
      const spaceParts = sel.split(/\s+(?![^[]*\])/).filter(Boolean);
      if (spaceParts.length > 1) {
        const last = spaceParts[spaceParts.length - 1]!;
        if (!matchCompound(el, last)) return false;
        if (spaceParts[spaceParts.length - 2] === ">") {
          const parentSel = spaceParts.slice(0, -2).join(" ");
          return el.parentElement ? matchCompound(el.parentElement, parentSel) : false;
        }
        const ancSel = spaceParts.slice(0, -1).join(" ");
        return Boolean(el.parentElement?.closest(ancSel));
      }
      const tokens = sel.match(/(\[[^\]]+\]|\.[a-zA-Z0-9_-]+|[a-zA-Z0-9_-]+)/g) ?? [];
      return tokens.length > 0 && tokens.every((tok) => matchSimple(el, tok));
    };

    const runScript = (
      rootEl: MiniElement,
      prevCount: number,
      knownIds: ReadonlyArray<string> = [],
    ) => {
      const script = buildExtractLatestAssistantStateScript(prevCount, knownIds);
      const getStyle = (el: MiniElement) => ({
        display: el.hasAttribute("data-hidden-style") ? "none" : "block",
        visibility: "visible",
        opacity: "1",
      });
      const fn = new Function("document", "getComputedStyle", `return ${script}`);
      return fn(rootEl, getStyle) as {
        hasAssistantTurn: boolean;
        text: string;
        statusText: string;
        hasCompletionControl: boolean;
      };
    };

    // 1. Live grouped [data-turn-key] turn where [data-conversation-role="assistant"] is an empty
    // leaf sibling of the markdown container inside [data-content-search-unit-key].
    const groupedDoc = new MiniElement("div", {}, [
      new MiniElement("div", { "data-turn-key": "turn-1" }, [
        new MiniElement("div", { "data-user-message-bubble": "true" }, [
          new MiniElement("div", { "data-conversation-role": "user" }, ["ping"]),
          new MiniElement("div", { "data-markdown-text-style": "user-message" }, ["ping"]),
          new MiniElement("div", { class: "turn-action-controls" }, [
            new MiniElement("button", { type: "button" }, ["Copy user"]),
          ]),
        ]),
        new MiniElement("div", { "data-hidden-style": "true" }, [
          new MiniElement("span", { "data-chatgpt-agent-turn-start": "true" }),
          new MiniElement("div", { class: "markdown" }, ["Hidden activity"]),
        ]),
        new MiniElement("div", { "data-content-search-unit-key": "unit-1" }, [
          new MiniElement("div", { "data-conversation-role": "assistant" }),
          new MiniElement("div", {}, [
            new MiniElement(
              "div",
              { class: "markdown", "data-markdown-text-style": "assistant-message" },
              [
                new MiniElement("p", {}, ["PONG"]),
                new MiniElement("pre", {}, [
                  new MiniElement("div", { class: "cm-content" }, [
                    new MiniElement("div", { class: "cm-line" }, ["echo ok"]),
                  ]),
                ]),
              ],
            ),
          ]),
        ]),
        new MiniElement("div", { class: "turn-action-controls" }, [
          new MiniElement("button", { "data-testid": "copy-turn-action-button" }, ["Copy"]),
        ]),
      ]),
    ]);

    const groupedResult = runScript(groupedDoc, 0);
    NodeAssert.equal(groupedResult.hasAssistantTurn, true);
    NodeAssert.equal(groupedResult.hasCompletionControl, true);
    NodeAssert.ok(groupedResult.text.includes("PONG"));
    NodeAssert.ok(groupedResult.text.includes("echo ok"));
    NodeAssert.ok(!groupedResult.text.includes("Hidden activity"));
    NodeAssert.ok(!groupedResult.text.includes("ping"));

    // 2. Legacy article turn fixture.
    const legacyDoc = new MiniElement("div", {}, [
      new MiniElement("article", { "data-testid": "conversation-turn-2" }, [
        new MiniElement("div", { "data-message-author-role": "assistant" }, [
          new MiniElement("div", { class: "markdown" }, [
            new MiniElement("p", {}, ["Legacy reply"]),
          ]),
        ]),
      ]),
    ]);
    const legacyResult = runScript(legacyDoc, 0);
    NodeAssert.equal(legacyResult.hasAssistantTurn, true);
    NodeAssert.equal(legacyResult.text, "Legacy reply");

    // 3. Rich GFM serialization (headings, bold, lists, links, tables) and aria-label Copy control.
    const richDoc = new MiniElement("div", {}, [
      new MiniElement("div", { "data-turn-key": "turn-3" }, [
        new MiniElement("div", { "data-content-search-unit-key": "unit-3" }, [
          new MiniElement("div", { "data-conversation-role": "assistant" }),
          new MiniElement("div", {}, [
            new MiniElement(
              "div",
              { class: "markdown", "data-markdown-text-style": "assistant-message" },
              [
                new MiniElement("h2", {}, ["2. Main Files"]),
                new MiniElement("ul", {}, [
                  new MiniElement("li", {}, [
                    new MiniElement("strong", {}, ["main.py"]),
                    ": entry",
                  ]),
                ]),
                new MiniElement("a", { href: "https://example.com/docs" }, ["Docs"]),
                new MiniElement("table", {}, [
                  new MiniElement("tr", {}, [
                    new MiniElement("th", {}, ["File"]),
                    new MiniElement("th", {}, ["Size"]),
                  ]),
                  new MiniElement("tr", {}, [
                    new MiniElement("td", {}, ["calc.js"]),
                    new MiniElement("td", {}, ["1 KB"]),
                  ]),
                ]),
              ],
            ),
          ]),
        ]),
        new MiniElement("div", {}, [new MiniElement("button", { "aria-label": "Feedback" }, [""])]),
      ]),
    ]);
    const richResult = runScript(richDoc, 0);
    NodeAssert.equal(richResult.hasCompletionControl, true);
    NodeAssert.match(richResult.text, /## 2\. Main Files/);
    NodeAssert.match(richResult.text, /- \*\*main\.py\*\*: entry/);
    NodeAssert.match(richResult.text, /\[Docs\]\(https:\/\/example\.com\/docs\)/);
    NodeAssert.match(richResult.text, /\| File \| Size \|/);
    NodeAssert.match(richResult.text, /\| calc\.js \| 1 KB \|/);

    // 4. Virtualized grouped [data-turn-key] DOM where oldest turn was evicted so count stays 3.
    const makeGroupedTurn = (key: string, body: string, withFooter = true) =>
      new MiniElement("div", { "data-turn-key": key }, [
        new MiniElement("div", { "data-content-search-unit-key": `unit-${key}` }, [
          new MiniElement("div", { "data-conversation-role": "assistant" }),
          new MiniElement("div", {}, [
            new MiniElement(
              "div",
              { class: "markdown", "data-markdown-text-style": "assistant-message" },
              [new MiniElement("p", {}, [body])],
            ),
          ]),
        ]),
        ...(withFooter
          ? [
              new MiniElement("div", {}, [
                new MiniElement("button", { "aria-label": "Feedback" }, [""]),
              ]),
            ]
          : []),
      ]);

    const virtualizedGroupedDoc = new MiniElement("div", {}, [
      makeGroupedTurn("turn-2", "Second reply"),
      makeGroupedTurn("turn-3", "Third reply"),
      makeGroupedTurn("turn-4", "Fourth virtualized reply"),
    ]);
    const virtualizedGroupedRes = runScript(virtualizedGroupedDoc, 3, [
      "tk:turn-1",
      "tk:turn-2",
      "tk:turn-3",
    ]);
    NodeAssert.equal(virtualizedGroupedRes.hasAssistantTurn, true);
    NodeAssert.equal(virtualizedGroupedRes.hasCompletionControl, true);
    NodeAssert.equal(virtualizedGroupedRes.text, "Fourth virtualized reply");

    // 5. Stale-turn rejection when only previously known turns are mounted.
    const staleGroupedDoc = new MiniElement("div", {}, [
      makeGroupedTurn("turn-1", "First reply"),
      makeGroupedTurn("turn-2", "Second reply"),
      makeGroupedTurn("turn-3", "Third reply"),
    ]);
    const staleGroupedRes = runScript(staleGroupedDoc, 3, ["tk:turn-1", "tk:turn-2", "tk:turn-3"]);
    NodeAssert.equal(staleGroupedRes.hasAssistantTurn, false);
    NodeAssert.equal(staleGroupedRes.text, "");

    // 6. Virtualized legacy conversation-turn-N DOM where count stays 2 after eviction.
    const virtualizedLegacyDoc = new MiniElement("div", {}, [
      new MiniElement("article", { "data-testid": "conversation-turn-4" }, [
        new MiniElement("div", { "data-message-author-role": "assistant" }, [
          new MiniElement("div", { class: "markdown" }, [new MiniElement("p", {}, ["Old turn 4"])]),
        ]),
      ]),
      new MiniElement("article", { "data-testid": "conversation-turn-6" }, [
        new MiniElement("div", { "data-message-author-role": "assistant" }, [
          new MiniElement("div", { class: "markdown" }, [new MiniElement("p", {}, ["New turn 6"])]),
        ]),
      ]),
    ]);
    const virtualizedLegacyRes = runScript(virtualizedLegacyDoc, 2, [
      "tid:conversation-turn-2",
      "tid:conversation-turn-4",
    ]);
    NodeAssert.equal(virtualizedLegacyRes.hasAssistantTurn, true);
    NodeAssert.equal(virtualizedLegacyRes.text, "New turn 6");

    // 7. Code block header language label & talvt completion marker without footer buttons.
    const widgetDoc = new MiniElement("div", {}, [
      new MiniElement("div", { "data-turn-key": "turn-7" }, [
        new MiniElement("div", { "data-talvt-turn-state": "complete" }, [
          new MiniElement("div", { "data-content-search-unit-key": "unit-7" }, [
            new MiniElement("div", { "data-conversation-role": "assistant" }),
            new MiniElement("div", {}, [
              new MiniElement(
                "div",
                { class: "markdown", "data-markdown-text-style": "assistant-message" },
                [
                  new MiniElement("div", { "data-client-defined-widget": "code_block" }, [
                    new MiniElement("div", {}, [new MiniElement("span", {}, ["t3_tool_call"])]),
                    new MiniElement("pre", {}, [
                      new MiniElement("div", { class: "cm-content" }, [
                        new MiniElement("div", { class: "cm-line" }, [
                          '{"name":"bash","arguments":{"command":"pwd"}}',
                        ]),
                      ]),
                    ]),
                  ]),
                ],
              ),
            ]),
          ]),
        ]),
      ]),
    ]);
    const widgetRes = runScript(widgetDoc, 0);
    NodeAssert.equal(widgetRes.hasAssistantTurn, true);
    NodeAssert.equal(widgetRes.hasCompletionControl, true);
    NodeAssert.ok(
      widgetRes.text.includes(
        '```t3_tool_call\n{"name":"bash","arguments":{"command":"pwd"}}\n```',
      ),
    );
  });

  it("cleans stale Chromium SingletonLock symlinks while preserving live locks", () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-lock-"));
    try {
      const host = NodeOS.hostname();

      // 1. Live PID lock must NOT be removed.
      const liveDir = NodePath.join(tmpRoot, "live");
      NodeFS.mkdirSync(liveDir, { recursive: true });
      NodeFS.symlinkSync(`${host}-${process.pid}`, NodePath.join(liveDir, "SingletonLock"));
      NodeFS.symlinkSync("/tmp/fake-sock", NodePath.join(liveDir, "SingletonSocket"));
      NodeAssert.equal(cleanStaleChromiumLocks(liveDir), false);
      NodeAssert.ok(NodeFS.lstatSync(NodePath.join(liveDir, "SingletonLock")).isSymbolicLink());

      // 2. Dead PID lock on this host MUST be removed along with SingletonSocket/Cookie.
      const staleDir = NodePath.join(tmpRoot, "stale");
      NodeFS.mkdirSync(staleDir, { recursive: true });
      NodeFS.symlinkSync(`${host}-99999999`, NodePath.join(staleDir, "SingletonLock"));
      NodeFS.symlinkSync("/tmp/stale-sock", NodePath.join(staleDir, "SingletonSocket"));
      NodeFS.symlinkSync("1234567890", NodePath.join(staleDir, "SingletonCookie"));
      NodeAssert.equal(cleanStaleChromiumLocks(staleDir), true);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(staleDir, "SingletonLock")), false);
      NodeAssert.throws(() => NodeFS.lstatSync(NodePath.join(staleDir, "SingletonLock")));
      NodeAssert.throws(() => NodeFS.lstatSync(NodePath.join(staleDir, "SingletonSocket")));
      NodeAssert.throws(() => NodeFS.lstatSync(NodePath.join(staleDir, "SingletonCookie")));

      // 3. Different host lock must NOT be removed.
      const foreignDir = NodePath.join(tmpRoot, "foreign");
      NodeFS.mkdirSync(foreignDir, { recursive: true });
      NodeFS.symlinkSync("other-machine-99999999", NodePath.join(foreignDir, "SingletonLock"));
      NodeAssert.equal(cleanStaleChromiumLocks(foreignDir), false);
      NodeAssert.ok(NodeFS.lstatSync(NodePath.join(foreignDir, "SingletonLock")).isSymbolicLink());
    } finally {
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("chatgptWeb.acpServer", () => {
  it("executes a repaired tool batch and resumes a persisted result after the worker exits", async () => {
    const workspace = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-agent-"));
    const profileDir = NodePath.join(workspace, "profile");
    const proofPath = NodePath.join(workspace, "proof.txt");
    writeSessionState(profileDir, { logged_in: true });
    const moduleUrl = new URL("./acpServer.ts", import.meta.url).href;
    const browserUrl = new URL("./browserEngine.ts", import.meta.url).href;

    const runWorker = async (sessionId?: string) => {
      const fixture = String.raw`
        import assert from "node:assert/strict";
        import { existsSync } from "node:fs";
        import { runChatGptWebAcpServer } from ${JSON.stringify(moduleUrl)};
        import { ChatGptAuthRequiredError } from ${JSON.stringify(browserUrl)};

        const proofPath = ${JSON.stringify(proofPath)};
        const resumed = ${Boolean(sessionId)};
        const conversationUrl = "https://chatgpt.com/c/abc12345";
        const write = [${JSON.stringify("```t3_tool_call")},
          JSON.stringify({name:"write_file", arguments:{path:"proof.txt",content:"once",append:true}}),
          ${JSON.stringify("```")}].join("\n");
        let round = 0;
        await runChatGptWebAcpServer(() => ({
          async sendTurn(turn) {
            assert.equal(turn.onDelta, undefined);
            round += 1;
            if (resumed) {
              assert.equal(turn.conversationUrl, conversationUrl);
              assert.match(turn.prompt, /Resuming after interruption/);
              assert.match(turn.prompt, /exit_code: 0\s+once/);
              return { text: "Verified after restart.", conversationUrl };
            }
            if (round === 1) {
              return { text: write + '\nsh","arguments":{"command":"partial', conversationUrl };
            }
            if (round === 2) {
              assert.equal(existsSync(proofPath), false);
              assert.match(turn.prompt, /No tools from that response were executed/);
              return { text: write + "\n<t3_tool_call>" +
                JSON.stringify({name:"bash", arguments:{command:"cat proof.txt"}}) +
                "</t3_tool_call>", conversationUrl };
            }
            assert.match(turn.prompt, /exit_code: 0\s+once/);
            throw new ChatGptAuthRequiredError("Fixture sign-in required");
          },
          async recoverPage() {},
          async close() {},
        }));
      `;
      const child = NodeChildProcess.spawn(
        process.execPath,
        ["--input-type=module", "--eval", fixture],
        {
          env: { ...process.env, CHATGPT_WEB_PROFILE_DIR: profileDir },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
      const output = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const lines = output[Symbol.asyncIterator]();
      const updates: Array<Record<string, unknown>> = [];
      let id = 0;
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      const call = async (method: string, params: Record<string, unknown>) => {
        child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
        for (let line = await lines.next(); !line.done; line = await lines.next()) {
          const message = JSON.parse(line.value);
          if (message.id === id) return message;
          if (message.method === "session/update") updates.push(message.params.update);
        }
        throw new Error(`ChatGPT Web ACP worker exited early: ${stderr}`);
      };

      try {
        await call("initialize", { protocolVersion: 1 });
        const session = await call(sessionId ? "session/load" : "session/new", {
          ...(sessionId ? { sessionId } : {}),
          cwd: workspace,
          mcpServers: [],
        });
        const id = sessionId ?? session.result.sessionId;
        const turn = await call("session/prompt", {
          sessionId: id,
          prompt: [{ type: "text", text: sessionId ? "Resume" : "Write and verify proof" }],
        });
        return { sessionId: id as string, turn, updates };
      } finally {
        child.stdin.end();
        output.close();
        NodeAssert.equal(await closed, 0, stderr);
      }
    };

    try {
      const first = await runWorker();
      NodeAssert.equal(first.turn.error?.message, "Fixture sign-in required");
      NodeAssert.equal(
        first.updates.filter((update) => update.sessionUpdate === "tool_call").length,
        2,
      );
      NodeAssert.equal(
        first.updates.some((update) => update.sessionUpdate === "agent_message_chunk"),
        false,
      );

      const resumed = await runWorker(first.sessionId);
      NodeAssert.equal(resumed.turn.result?.stopReason, "end_turn");
      NodeAssert.deepEqual(
        resumed.updates
          .filter((update) => update.sessionUpdate === "agent_message_chunk")
          .map((update) => update.content),
        [{ type: "text", text: "Verified after restart." }],
      );
      NodeAssert.equal(NodeFS.readFileSync(proofPath, "utf8"), "once");
    } finally {
      NodeFS.rmSync(workspace, { recursive: true, force: true });
    }
  });

  it("handles initialize, auth gating, session lifecycle, config updates, and logout over stdio", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-acp-"));
    const profileDir = NodePath.join(tmpRoot, "profile");
    const serverBin = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../../bin.ts",
    );

    const spawnAcp = () => {
      const child = NodeChildProcess.spawn(process.execPath, [serverBin, "__chatgpt-web-acp"], {
        env: {
          ...process.env,
          HOME: tmpRoot,
          CHATGPT_WEB_PROFILE_DIR: profileDir,
        },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      const pending = new Map<
        number,
        { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
      >();
      rl.on("line", (line) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        const msg = JSON.parse(trimmed) as { id?: number };
        if (typeof msg.id === "number") {
          const entry = pending.get(msg.id);
          if (entry) {
            pending.delete(msg.id);
            entry.resolve(msg as Record<string, unknown>);
          }
        }
      });
      child.once("exit", (code) => {
        for (const entry of pending.values()) {
          entry.reject(new Error(`ACP child exited early (${code ?? "signal"})`));
        }
        pending.clear();
      });
      let nextId = 1;
      const call = (method: string, params: Record<string, unknown>) =>
        new Promise<Record<string, unknown>>((resolve, reject) => {
          const id = nextId++;
          pending.set(id, { resolve, reject });
          child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
        });
      const close = async () => {
        rl.close();
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => {
            child.once("exit", () => resolve());
          });
          child.stdin.end();
          await exited;
        }
      };
      return { call, close };
    };

    const client = spawnAcp();
    let secondClient: ReturnType<typeof spawnAcp> | undefined;
    try {
      const init = await client.call("initialize", { protocolVersion: 1 });
      const initResult = init.result as {
        protocolVersion?: number;
        agentCapabilities?: {
          loadSession?: boolean;
          sessionCapabilities?: { resume?: unknown; delete?: unknown };
        };
        authMethods?: Array<{ id: string }>;
      };
      NodeAssert.equal(initResult.protocolVersion, 1);
      NodeAssert.equal(initResult.agentCapabilities?.loadSession, true);
      NodeAssert.ok(initResult.agentCapabilities?.sessionCapabilities?.resume != null);
      NodeAssert.ok(initResult.agentCapabilities?.sessionCapabilities?.delete != null);
      NodeAssert.deepEqual(
        initResult.authMethods?.map((m) => m.id),
        ["chatgpt-browser-signin", "chatgpt-browser-fresh"],
      );

      const unauthSession = await client.call("session/new", { cwd: tmpRoot, mcpServers: [] });
      NodeAssert.equal((unauthSession.error as { code?: number } | undefined)?.code, -32000);

      writeSessionState(profileDir, { logged_in: true, email: "tester@example.com" });
      const newSess = await client.call("session/new", { cwd: tmpRoot, mcpServers: [] });
      const sessResult = newSess.result as {
        sessionId?: string;
        configOptions?: Array<{ id: string; currentValue: string }>;
        modes?: { currentModeId?: string };
      };
      NodeAssert.ok(typeof sessResult.sessionId === "string" && sessResult.sessionId.length > 0);
      NodeAssert.equal(sessResult.modes?.currentModeId, "auto");
      NodeAssert.equal(
        sessResult.configOptions?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6.2-sol",
      );

      const setModel = await client.call("session/set_config_option", {
        sessionId: sessResult.sessionId,
        configId: "model",
        value: "chatgpt-web/gpt-6-sol",
      });
      const setModelOpts = (
        setModel.result as { configOptions?: Array<{ id: string; currentValue: string }> }
      ).configOptions;
      NodeAssert.equal(
        setModelOpts?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6-sol",
      );

      const setEffort = await client.call("session/set_config_option", {
        sessionId: sessResult.sessionId,
        configId: "thought_level",
        value: "xhigh",
      });
      const setEffortOpts = (
        setEffort.result as { configOptions?: Array<{ id: string; currentValue: string }> }
      ).configOptions;
      NodeAssert.equal(setEffortOpts?.find((c) => c.id === "thought_level")?.currentValue, "xhigh");

      const legacyInstant = await client.call("session/set_config_option", {
        sessionId: sessResult.sessionId,
        configId: "model",
        value: "chatgpt-web/gpt-6.2-sol-instant",
      });
      const legacyInstantOpts = (
        legacyInstant.result as { configOptions?: Array<{ id: string; currentValue: string }> }
      ).configOptions;
      NodeAssert.equal(
        legacyInstantOpts?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6.2-instant",
      );

      await client.call("session/set_config_option", {
        sessionId: sessResult.sessionId,
        configId: "model",
        value: "chatgpt-web/gpt-6-sol",
      });

      // Restart ACP worker and verify session/load + session/resume restore persisted settings
      // AND gracefully bind unknown/legacy thread IDs without failing session open.
      await client.close();
      secondClient = spawnAcp();
      await secondClient.call("initialize", { protocolVersion: 1 });

      const loaded = await secondClient.call("session/load", {
        sessionId: sessResult.sessionId,
        cwd: tmpRoot,
        mcpServers: [],
      });
      const loadedResult = loaded.result as {
        configOptions?: Array<{ id: string; currentValue: string }>;
        modes?: { currentModeId?: string };
      };
      NodeAssert.equal(
        loadedResult.configOptions?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6-sol",
      );
      NodeAssert.equal(
        loadedResult.configOptions?.find((c) => c.id === "thought_level")?.currentValue,
        "xhigh",
      );
      NodeAssert.equal(loadedResult.modes?.currentModeId, "auto");

      const legacySessionId = "01a27fa4-37a5-7b00-9920-317f1f6e60f3";
      const legacyResumed = await secondClient.call("session/resume", {
        sessionId: legacySessionId,
        cwd: tmpRoot,
        mcpServers: [],
      });
      const legacyResult = legacyResumed.result as {
        configOptions?: Array<{ id: string; currentValue: string }>;
        modes?: { currentModeId?: string };
      };
      NodeAssert.equal(
        legacyResult.configOptions?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6.2-sol",
      );
      NodeAssert.equal(legacyResult.modes?.currentModeId, "auto");

      // Pre-upgrade persisted session without runtimePromptVersion stays backward-compatible.
      const preUpgradeId = "pre-upgrade-session-0001";
      const preUpgradeHash = NodeCrypto.createHash("sha256")
        .update(preUpgradeId)
        .digest("hex")
        .slice(0, 32);
      const preUpgradeFile = NodePath.join(profileDir, "sessions", `${preUpgradeHash}.json`);
      NodeFS.mkdirSync(NodePath.dirname(preUpgradeFile), { recursive: true });
      NodeFS.writeFileSync(
        preUpgradeFile,
        JSON.stringify({
          id: preUpgradeId,
          cwd: tmpRoot,
          model: "chatgpt-web/gpt-6-sol",
          thoughtLevel: "xhigh",
          mode: "auto",
          hasStartedConversation: true,
          conversationUrl: "https://chatgpt.com/c/11111111-2222-3333-4444-555555555555",
          updatedAt: "2026-12-17T00:00:00.000Z",
        }),
      );
      const preUpgradeLoaded = await secondClient.call("session/load", {
        sessionId: preUpgradeId,
        cwd: tmpRoot,
        mcpServers: [],
      });
      const preUpgradeResult = preUpgradeLoaded.result as {
        configOptions?: Array<{ id: string; currentValue: string }>;
        modes?: { currentModeId?: string };
      };
      NodeAssert.equal(
        preUpgradeResult.configOptions?.find((c) => c.id === "model")?.currentValue,
        "chatgpt-web/gpt-6-sol",
      );
      NodeAssert.equal(
        preUpgradeResult.configOptions?.find((c) => c.id === "thought_level")?.currentValue,
        "xhigh",
      );
      NodeAssert.equal(preUpgradeResult.modes?.currentModeId, "auto");
      const rePersistedPreUpgrade = JSON.parse(NodeFS.readFileSync(preUpgradeFile, "utf8")) as {
        hasStartedConversation?: boolean;
        conversationUrl?: string;
        runtimePromptVersion?: number;
      };
      NodeAssert.equal(rePersistedPreUpgrade.hasStartedConversation, true);
      NodeAssert.equal(
        rePersistedPreUpgrade.conversationUrl,
        "https://chatgpt.com/c/11111111-2222-3333-4444-555555555555",
      );
      NodeAssert.equal(rePersistedPreUpgrade.runtimePromptVersion, undefined);

      const del = await secondClient.call("session/delete", { sessionId: sessResult.sessionId });
      NodeAssert.deepEqual(del.result, {});

      const logout = await secondClient.call("auth/logout", {});
      NodeAssert.deepEqual(logout.result, {});
      NodeAssert.equal(
        hasAuthenticatedStorageState(profileDir, NodePath.join(tmpRoot, "missing")),
        false,
      );
    } finally {
      await client.close();
      if (secondClient) {
        await secondClient.close();
      }
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("chatgptWeb.streamDeltaAndBridge", () => {
  it("computes incremental deltas across appends and DOM markdown reflows", () => {
    NodeAssert.equal(computeStreamDelta("", "Hello"), "Hello");
    NodeAssert.equal(computeStreamDelta("Hello", "Hello world"), " world");
    NodeAssert.equal(
      computeStreamDelta(
        "The **T3 Code** bridge uses plain text to run local commands smoothly",
        "The T3 Code bridge uses plain text to run local commands smoothly and reliably.",
      ),
      " and reliably.",
    );
    NodeAssert.equal(
      computeStreamDelta("First paragraph finished.\n  ", "First paragraph finished.\nSecond"),
      "\nSecond",
    );
    NodeAssert.equal(
      computeStreamDelta(
        [
          "1. المجلدات الرئيسية",
          "google-ai",
          "assets",
          "runlogs",
          "eplus-android16-tools",
          "__pycache__",
        ].join("\n\n"),
        [
          "1. المجلدات الرئيسية",
          "google-ai 225 MB",
          "assets 137 MB",
          "runlogs 3.9 MB",
          "eplus-android16-tools 2.6 MB",
          "__pycache__ 0.24 MB",
          "## 2. الملفات الموجودة",
          "| calc.js | 1 KB |",
        ].join("\n\n"),
      ),
      " 0.24 MB\n\n## 2. الملفات الموجودة\n\n| calc.js | 1 KB |",
    );
    NodeAssert.equal(
      computeStreamDelta(
        "| File | Status |\n| --- | --- |\n| `calc.js` | ✅ Fixed",
        "| File | Status |\n| --- | --- |\n| `calc.js` | ✅ Fixed | Changed",
      ),
      " | Changed",
    );
    NodeAssert.equal(computeStreamDelta("Already emitted", "Already emitted"), "");
  });

  it("holds back active tables, unclosed code fences, and partial typing lines during streaming", () => {
    NodeAssert.equal(trimUnfinishedTailBlock("Still typing"), "");
    NodeAssert.equal(trimUnfinishedTailBlock("Intro done.\nSecond line typing"), "Intro done.\n");
    NodeAssert.equal(
      trimUnfinishedTailBlock("Intro done.\n\n| A | B |\n| --- | --- |\n| 1 | partial"),
      "Intro done.\n\n",
    );
    NodeAssert.equal(
      trimUnfinishedTailBlock("Intro done.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\nSummary"),
      "Intro done.\n\n| A | B |\n| --- | --- |\n| 1 | 2 |\n\n",
    );
    NodeAssert.equal(
      trimUnfinishedTailBlock("Done paragraph.\n\n```js\nexports.add = "),
      "Done paragraph.\n",
    );
  });

  it("strips <escape> wrappers around <t3_tool_call> during parse and streaming", () => {
    const raw =
      'Running now.\n<escape>\n<t3_tool_call>\n{"name": "bash", "arguments": {"command": "pwd"}}\n</t3_tool_call>\n</escape>';
    const parsed = parseAssistantTurnOutput(raw);
    NodeAssert.equal(parsed.visibleText, "Running now.");
    NodeAssert.equal(parsed.toolCalls.length, 1);
    NodeAssert.equal(parsed.toolCalls[0]?.name, "bash");
    NodeAssert.equal(extractStreamableProse("Wait...\n<escape><t3_tool"), "Wait...\n");
    NodeAssert.equal(extractStreamableProse(raw), "Running now.\n");
  });

  it("parses fenced t3_tool_call blocks, detects malformed fragments, and strips orphaned tags", () => {
    const raw = [
      "First step.",
      "```t3_tool_call",
      '{"name": "bash", "arguments": {"command": "echo ok"}}',
      "```",
      "Legacy step.",
      "<t3_tool_call>",
      '{"name": "read_file", "arguments": {"path": "x.ts"}}',
      "</t3_tool_call>",
    ].join("\n");
    const parsed = parseAssistantTurnOutput(raw);
    NodeAssert.equal(parsed.toolCalls.length, 2);
    NodeAssert.equal(parsed.malformedToolCallCount, 0);
    NodeAssert.equal(parsed.toolCalls[0]?.name, "bash");
    NodeAssert.equal(parsed.toolCalls[1]?.name, "read_file");
    NodeAssert.equal(parsed.visibleText, "First step.\n\nLegacy step.");

    const broken = parseAssistantTurnOutput(
      'Checking now.\n<t3_tool_call>\n{"name": "bash"\n</t3_tool_call>\n=== trailing </t3_tool_call>',
    );
    NodeAssert.equal(broken.toolCalls.length, 0);
    NodeAssert.ok(broken.malformedToolCallCount >= 2);
    NodeAssert.ok(!broken.visibleText.includes("</t3_tool_call>"));
    NodeAssert.ok(!broken.visibleText.includes("<t3_tool_call>"));

    // Streamable prose never leaks lone "<", partial "</", "<e", or partial "```t".
    NodeAssert.equal(extractStreamableProse("Wait...\n<"), "Wait...\n");
    NodeAssert.equal(extractStreamableProse("Wait...\n</"), "Wait...\n");
    NodeAssert.equal(extractStreamableProse("Wait...\n<es"), "Wait...\n");
    NodeAssert.equal(extractStreamableProse("Wait...\n```t3"), "Wait...\n");
    NodeAssert.equal(extractStreamableProse("Wait...\n```t3_tool_call\n{}"), "Wait...\n");
    NodeAssert.equal(
      extractStreamableProse("Wait...\n```t3_tool_call\n{}\n```\nNext"),
      "Wait...\n\nNext",
    );

    // Raw-wire delta streaming across <escape><t3_tool_call> split does not stall computeStreamDelta.
    const raw1 = "Done checking.\n\n<escape";
    const raw2 =
      'Done checking.\n\n<escape><t3_tool_call>\n{"name":"bash"}\n</t3_tool_call></escape>';
    const s1 = extractStreamableProse(raw1);
    const d2 = computeStreamDelta(raw1, raw2);
    const s2 = extractStreamableProse(raw1 + d2);
    NodeAssert.equal(s1, "Done checking.\n\n");
    NodeAssert.equal(s2, "Done checking.\n\n");
  });

  it("detects inability and disconnected-harness refusals accurately (English & Arabic)", () => {
    NodeAssert.equal(
      looksLikeInabilityRefusal(
        "The T3 Code tool harness described in your message is not connected to this chat. I cannot verify the file's contents.\nRun this in your local terminal:",
      ),
      true,
    );
    NodeAssert.equal(
      looksLikeInabilityRefusal("I cannot verify the contents without local shell access."),
      true,
    );
    NodeAssert.equal(
      looksLikeInabilityRefusal("لا أستطيع الوصول إلى ملفات جهازك أو تنفيذ أوامر محلية."),
      true,
    );
    NodeAssert.equal(
      looksLikeInabilityRefusal("للأسف ما عنديش إمكانية أربطه بالتطبيق مباشرة."),
      true,
    );
    NodeAssert.equal(looksLikeInabilityRefusal("Here are the contents of the file: PONG"), false);
  });

  it("explains the API-level wire-stream tool bridge and self-extensibility in the agent system envelope", () => {
    const envelope = buildAgentSystemEnvelope({
      cwd: "/tmp/demo",
      mcpServers: [],
      skills: [],
    });
    NodeAssert.match(envelope, /FULL AUTONOMOUS API-LEVEL AGENT/i);
    NodeAssert.match(envelope, /wire stream/i);
    NodeAssert.match(envelope, /```t3_tool_call/);
    NodeAssert.match(
      envelope,
      /design, write, install, register, test, and benchmark it yourself/i,
    );
    NodeAssert.match(envelope, /NO native OpenAI connectors, plugins, or JSON function schemas/i);
  });

  it("parses SSE wire stream chunks, hidden messages, thoughts, and tool calls without extra API fetches", () => {
    const parser = createChatGptWireParser();
    parser.reset(1);
    NodeAssert.equal(parser.markFetchStarted(1), true);
    NodeAssert.equal(parser.markFetchStarted(2), false);

    const ssePayload = [
      'data: {"conversation_id":"conv-123","message":{"id":"msg-hidden","author":{"role":"assistant"},"content":{"content_type":"text","parts":["Internal commentary"]},"metadata":{"is_visually_hidden_from_conversation":true},"recipient":"all"}}',
      "",
      'data: {"message":{"id":"msg-thought","author":{"role":"assistant"},"content":{"content_type":"thoughts","thoughts":[{"summary":"Inspecting git status"}]}}}',
      "",
      'data: {"p":"/message/content/thoughts/0/summary","o":"append","v":" now"}',
      "",
      'data: {"message":{"id":"msg-final","author":{"role":"assistant"},"channel":"final","recipient":"all","content":{"content_type":"text","parts":[""]},"status":"in_progress"}}',
      "",
      `data: ${JSON.stringify({ v: [{ p: "/message/content/parts/0", o: "append", v: "Checking now.\n<escape>\n<t3_tool_call>\n" }] })}`,
      "",
      `data: ${JSON.stringify({ v: '{"name": "bash", "arguments": {"command": "git status"}}\n' })}`,
      "",
      `data: ${JSON.stringify({ p: "/message/content/parts/0", o: "append", v: "</t3_tool_call>\n</escape>" })}`,
      "",
      'data: {"v":[{"p":"/message/status","o":"replace","v":"finished_successfully"},{"p":"/message/end_turn","o":"replace","v":true}]}',
      "",
      'data: {"type":"message_marker","marker":"last_token","event":"last","message_id":"msg-final"}',
      "",
      'data: {"type":"message_stream_complete"}',
      "",
      "data: [DONE]",
      "",
    ].join("\n");

    const mid = Math.floor(ssePayload.length / 2);
    parser.feedChunk(ssePayload.slice(0, mid), 1);
    parser.feedChunk(ssePayload.slice(mid), 1);
    parser.flush(1);

    const snap = parser.snapshot();
    NodeAssert.equal(snap.sawFetch, true);
    NodeAssert.equal(snap.streamDone, true);
    NodeAssert.equal(snap.finalComplete, true);
    NodeAssert.equal(snap.conversationId, "conv-123");
    NodeAssert.equal(snap.finalMsgId, "msg-final");
    NodeAssert.equal(snap.thoughtText, "Inspecting git status now");
    NodeAssert.ok(!snap.finalText.includes("Internal commentary"));

    const cleaned = snap.finalText.replace(/<\/?escape>/gi, "");
    NodeAssert.equal(hasToolCallMarkup(cleaned), true);
    NodeAssert.equal(hasDilMarkup(cleaned), false);
    NodeAssert.equal(hasDilMarkup("<card><text>hello</text></card>"), true);

    const parsed = parseAssistantTurnOutput(cleaned);
    NodeAssert.equal(parsed.visibleText, "Checking now.");
    NodeAssert.equal(parsed.toolCalls.length, 1);
    NodeAssert.equal(parsed.toolCalls[0]?.name, "bash");
    NodeAssert.deepEqual(parsed.toolCalls[0]?.arguments, { command: "git status" });

    // Also verify messages arriving inside batched patch arrays on commentary channel & DIL fallback.
    parser.reset(2);
    parser.markFetchStarted(2);
    parser.feedChunk(
      [
        `data: ${JSON.stringify({
          v: [
            {
              p: "",
              o: "add",
              v: {
                message: {
                  id: "msg-commentary",
                  author: { role: "assistant" },
                  channel: "commentary",
                  recipient: "all",
                  content: { content_type: "text", parts: ["Synced PR #807."] },
                  status: "finished_successfully",
                  end_turn: true,
                },
              },
            },
          ],
        })}`,
        "data: [DONE]",
        "",
      ].join("\n"),
      2,
    );
    parser.flush(2);
    const snap2 = parser.snapshot();
    NodeAssert.equal(snap2.finalMsgId, "msg-commentary");
    NodeAssert.equal(snap2.finalText, "Synced PR #807.");
    NodeAssert.equal(snap2.finalComplete, true);
    NodeAssert.equal(stripDilMarkupToMarkdown("<card><text>Done</text></card>"), "Done");

    // 3. Concurrent dual-stream isolation: feeding identical chunks into stream 1 and stream 2 must never double text.
    parser.reset(3);
    const s1 = parser.openStream(3);
    const s2 = parser.openStream(3);
    NodeAssert.equal(s1, 1);
    NodeAssert.equal(s2, 2);
    const dupInit =
      'data: {"message":{"id":"msg-dup","author":{"role":"assistant"},"channel":"final","recipient":"all","content":{"content_type":"text","parts":["Hello"]},"status":"in_progress"}}\n\n';
    const dupPatch = 'data: {"v":[{"p":"/message/content/parts/0","o":"append","v":" world"}]}\n\n';
    const dupDone =
      'data: {"v":[{"p":"/message/status","o":"replace","v":"finished_successfully"},{"p":"/message/end_turn","o":"replace","v":true}]}\n\ndata: [DONE]\n\n';
    parser.feedChunk(dupInit + dupPatch, 3, s1);
    parser.feedChunk(dupInit + dupPatch + dupDone, 3, s2);
    parser.feedChunk(dupDone, 3, s1);
    parser.flush(3, s1);
    parser.flush(3, s2);
    const snap3 = parser.snapshot();
    NodeAssert.equal(snap3.streamCount, 2);
    NodeAssert.equal(snap3.finalText, "Hello world");

    // 4. Paragen A/B isolation + metadata path isolation: thinking preamble & reasoning_recap & model_dil_v2 patches
    // must NOT hijack activeMsg or lastContentPatchPath.
    parser.reset(4);
    const sp = parser.openStream(4);
    parser.feedChunk(
      [
        `data: ${JSON.stringify({
          message: {
            id: "msg-a",
            author: { role: "assistant" },
            channel: "final",
            recipient: "all",
            content: { content_type: "text", parts: ["Checking "] },
            status: "in_progress",
            metadata: { paragen_ui_treatment: "mobile_full_width_v1" },
          },
        })}`,
        `data: ${JSON.stringify({
          v: [
            { p: "/message/content/parts/0", o: "append", v: "Articraft.\n" },
            {
              p: "/message/metadata/model_dil_v2/fallbackMarkdown",
              o: "append",
              v: "Checking Articraft.",
            },
          ],
        })}`,
        `data: ${JSON.stringify({ v: '```t3_tool_call\n{"name":"bash","arguments":{"command":"ls"}}\n```' })}`,
        `data: ${JSON.stringify({
          message: {
            id: "msg-preamble",
            author: { role: "assistant" },
            channel: "commentary",
            recipient: "all",
            content: { content_type: "text", parts: ["Thinking preamble..."] },
            metadata: { is_thinking_preamble_message: true },
          },
        })}`,
        `data: ${JSON.stringify({
          message: {
            id: "msg-recap",
            author: { role: "assistant" },
            content: { content_type: "reasoning_recap", content: "Worked for 5s" },
          },
        })}`,
        `data: ${JSON.stringify({
          message: {
            id: "msg-b",
            author: { role: "assistant" },
            channel: "final",
            recipient: "all",
            content: { content_type: "text", parts: ["Candidate B only prose."] },
            status: "finished_successfully",
            end_turn: true,
          },
        })}`,
        `data: ${JSON.stringify({
          v: [
            {
              p: "/messages/0/status",
              o: "replace",
              v: "finished_successfully",
            },
          ],
        })}`,
        "data: [DONE]",
        "",
      ].join("\n"),
      4,
      sp,
    );
    // Complete msg-a explicitly as well via message_marker last_token
    parser.feedChunk(
      'data: {"type":"message_marker","marker":"last_token","event":"last","message_id":"msg-a"}\n\n',
      4,
      sp,
    );
    parser.flush(4, sp);
    const snap4 = parser.snapshot();
    NodeAssert.equal(snap4.hasParagen, true);
    NodeAssert.equal(snap4.candidateCount, 2);
    NodeAssert.equal(snap4.finalMsgId, "msg-a");
    NodeAssert.ok(snap4.finalText.includes('{"name":"bash","arguments":{"command":"ls"}}'));
    NodeAssert.ok(!snap4.finalText.includes("Thinking preamble"));
  });
});

describe("chatgptWeb.toolExecutor", () => {
  it("executes full coding, file lifecycle, plan checklist, plugin search, and background task tools", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-exec-"));
    const updates: Array<Record<string, unknown>> = [];
    const executor = new ChatGptWebToolExecutor({
      sessionId: "sess-exec-1",
      cwd: tmpRoot,
      env: process.env,
      supportsClientFsRead: false,
      supportsClientFsWrite: false,
      supportsClientTerminal: false,
      mcpServers: [],
      rpcCall: async () => ({}),
      emitUpdate: (update) => {
        updates.push(update);
      },
    });

    try {
      const w1 = await executor.execute({
        id: "t1",
        name: "write_file",
        arguments: { path: "script.sh", content: "#!/bin/bash\n", executable: true },
      });
      NodeAssert.equal(w1.ok, true);

      const w2 = await executor.execute({
        id: "t2",
        name: "write_file",
        arguments: { path: "script.sh", content: "echo SECOND_LINE\n", append: true },
      });
      NodeAssert.equal(w2.ok, true);
      const scriptPath = NodePath.join(tmpRoot, "script.sh");
      NodeAssert.equal(NodeFS.readFileSync(scriptPath, "utf8"), "#!/bin/bash\necho SECOND_LINE\n");
      NodeAssert.ok(Boolean(NodeFS.statSync(scriptPath).mode & 0o111));

      const ed = await executor.execute({
        id: "t3",
        name: "edit_file",
        arguments: {
          path: "script.sh",
          edits: [{ target: "SECOND_LINE", replacement: "THIRD_LINE" }],
        },
      });
      NodeAssert.equal(ed.ok, true);
      NodeAssert.ok(NodeFS.readFileSync(scriptPath, "utf8").includes("THIRD_LINE"));

      const mv = await executor.execute({
        id: "t4",
        name: "move_file",
        arguments: { source: "script.sh", destination: "sub/moved.sh" },
      });
      NodeAssert.equal(mv.ok, true);
      NodeAssert.equal(NodeFS.existsSync(scriptPath), false);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(tmpRoot, "sub/moved.sh")), true);

      const ls = await executor.execute({
        id: "t5",
        name: "list_files",
        arguments: { path: ".", max_depth: 3 },
      });
      NodeAssert.equal(ls.ok, true);
      NodeAssert.ok(ls.outputText.includes("sub/moved.sh"));

      const plan = await executor.execute({
        id: "t6",
        name: "update_plan",
        arguments: {
          steps: [
            { title: "Inspect workspace", status: "done" },
            { title: "Run tests", status: "in_progress" },
            { title: "Summarize", status: "pending" },
          ],
        },
      });
      NodeAssert.equal(plan.ok, true);
      const planEvt = updates.find((u) => u.sessionUpdate === "plan") as
        | { entries?: Array<{ status: string; content: string }> }
        | undefined;
      NodeAssert.equal(planEvt?.entries?.[0]?.status, "completed");
      NodeAssert.equal(planEvt?.entries?.[1]?.status, "in_progress");

      const plug = await executor.execute({
        id: "t7",
        name: "search_plugins_skills",
        arguments: { query: "android" },
      });
      NodeAssert.equal(plug.ok, true);
      NodeAssert.ok(plug.outputText.includes("plugins"));

      const bgStart = await executor.execute({
        id: "t8",
        name: "run_command",
        arguments: {
          command: 'read line; echo "GOT:$line"; sleep 5',
          background: true,
        },
      });
      NodeAssert.equal(bgStart.ok, true);
      const bgInfo = JSON.parse(bgStart.outputText) as { task_id: string };

      const bgList = await executor.execute({
        id: "t9",
        name: "manage_task",
        arguments: { action: "list" },
      });
      NodeAssert.ok(bgList.outputText.includes(bgInfo.task_id));

      const bgSend = await executor.execute({
        id: "t10",
        name: "manage_task",
        arguments: {
          action: "send_input",
          task_id: bgInfo.task_id,
          input: "hello\n",
          wait_sec: 0.4,
        },
      });
      NodeAssert.equal(bgSend.ok, true);
      NodeAssert.ok(bgSend.outputText.includes("GOT:hello"));

      const bgStatus = await executor.execute({
        id: "t11",
        name: "manage_task",
        arguments: { action: "status", task_id: bgInfo.task_id },
      });
      NodeAssert.equal(bgStatus.ok, true);

      const bgKill = await executor.execute({
        id: "t12",
        name: "manage_task",
        arguments: { action: "kill", task_id: bgInfo.task_id },
      });
      NodeAssert.equal(bgKill.ok, true);

      const del = await executor.execute({
        id: "t13",
        name: "delete_file",
        arguments: { path: "sub/moved.sh" },
      });
      NodeAssert.equal(del.ok, true);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(tmpRoot, "sub/moved.sh")), false);
    } finally {
      executor.close();
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

interface FakeTextNode {
  readonly nodeType: 3;
  readonly textContent: string;
  readonly parentElement: FakeElement | null;
}

class FakeElement {
  readonly nodeType = 1;
  readonly tagName: string;
  readonly attributes = new Map<string, string>();
  readonly children: FakeElement[] = [];
  readonly childNodes: Array<FakeElement | FakeTextNode> = [];
  parentElement: FakeElement | null = null;

  constructor(tagName: string, attrs: Record<string, string> = {}) {
    this.tagName = tagName.toUpperCase();
    for (const [k, v] of Object.entries(attrs)) {
      this.attributes.set(k, v);
    }
  }

  get className(): string {
    return this.attributes.get("class") ?? "";
  }

  readonly classList = {
    contains: (token: string): boolean =>
      this.className.split(/\s+/).filter(Boolean).includes(token),
  };

  get textContent(): string {
    return this.childNodes.map((n) => n.textContent).join("");
  }

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(name);
  }

  appendText(text: string): this {
    this.childNodes.push({ nodeType: 3, textContent: text, parentElement: this });
    return this;
  }

  appendChild(child: FakeElement): FakeElement {
    child.parentElement = this;
    this.children.push(child);
    this.childNodes.push(child);
    return child;
  }

  contains(other: FakeElement | null): boolean {
    let cur = other;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  private matchesSimple(sel: string): boolean {
    let rest = sel.trim();
    if (!rest) return false;

    const tagMatch = /^[a-zA-Z0-9_-]+/.exec(rest);
    if (tagMatch) {
      if (this.tagName !== tagMatch[0].toUpperCase()) return false;
      rest = rest.slice(tagMatch[0].length);
    }

    while (rest.length > 0) {
      if (rest.startsWith(".")) {
        const clsMatch = /^\.([a-zA-Z0-9_!-]+)/.exec(rest);
        if (!clsMatch?.[1]) return false;
        if (!this.classList.contains(clsMatch[1])) return false;
        rest = rest.slice(clsMatch[0].length);
      } else if (rest.startsWith("[")) {
        const attrMatch = /^\[([a-zA-Z0-9_-]+)(?:([\^$*]?=)"([^"]*)"(?:\s+[iI])?)?\]/.exec(rest);
        if (!attrMatch?.[1]) return false;
        const val = this.attributes.get(attrMatch[1]);
        const op = attrMatch[2];
        const expected = attrMatch[3];
        if (op && expected !== undefined) {
          if (val === undefined) return false;
          if (op === "=" && val !== expected) return false;
          if (op === "^=" && !val.startsWith(expected)) return false;
          if (op === "$=" && !val.endsWith(expected)) return false;
          if (op === "*=" && !val.includes(expected)) return false;
        } else if (val === undefined) {
          return false;
        }
        rest = rest.slice(attrMatch[0].length);
      } else if (rest.startsWith(":has(") || rest.startsWith(":not(")) {
        const isHas = rest.startsWith(":has(");
        let depth = 0;
        let closeIdx = -1;
        for (let i = 4; i < rest.length; i += 1) {
          if (rest[i] === "(") depth += 1;
          else if (rest[i] === ")") {
            depth -= 1;
            if (depth === 0) {
              closeIdx = i;
              break;
            }
          }
        }
        if (closeIdx < 0) return false;
        const inner = rest.slice(5, closeIdx);
        rest = rest.slice(closeIdx + 1);
        if (isHas) {
          if (this.querySelectorAll(inner).length === 0) return false;
        } else if (this.matches(inner)) {
          return false;
        }
      } else {
        return false;
      }
    }
    return true;
  }

  private splitTopLevel(selector: string, sep: "," | " "): string[] {
    const out: string[] = [];
    let cur = "";
    let paren = 0;
    let bracket = 0;
    let quote: string | null = null;
    for (let i = 0; i < selector.length; i += 1) {
      const ch = selector[i]!;
      if (quote) {
        cur += ch;
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
        continue;
      }
      if (ch === "(") paren += 1;
      else if (ch === ")" && paren > 0) paren -= 1;
      else if (ch === "[") bracket += 1;
      else if (ch === "]" && bracket > 0) bracket -= 1;
      if (ch === sep && paren === 0 && bracket === 0) {
        if (cur.trim()) out.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
  }

  matches(selector: string): boolean {
    return this.splitTopLevel(selector, ",").some((part) => {
      const chain = this.splitTopLevel(part, " ");
      if (chain.length > 1) {
        const last = chain[chain.length - 1];
        if (!last || !this.matchesSimple(last)) return false;
        let cur: FakeElement | null = this.parentElement;
        for (let i = chain.length - 2; i >= 0; i -= 1) {
          const need = chain[i];
          if (!need) continue;
          while (cur && !cur.matchesSimple(need)) {
            cur = cur.parentElement;
          }
          if (!cur) return false;
          cur = cur.parentElement;
        }
        return true;
      }
      return this.matchesSimple(part);
    });
  }

  closest(selector: string): FakeElement | null {
    let cur: FakeElement | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const visit = (node: FakeElement) => {
      for (const ch of node.children) {
        if (ch.matches(selector)) out.push(ch);
        visit(ch);
      }
    };
    visit(this);
    return out;
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }

  compareDocumentPosition(other: FakeElement): number {
    let root: FakeElement = this;
    while (root.parentElement) root = root.parentElement;
    const order: FakeElement[] = [];
    const walk = (el: FakeElement) => {
      order.push(el);
      for (const ch of el.children) walk(ch);
    };
    walk(root);
    const a = order.indexOf(this);
    const b = order.indexOf(other);
    if (a < 0 || b < 0 || a === b) return 0;
    return a < b ? 4 : 2;
  }
}

function evalExtractorOnFakeDom(
  doc: FakeElement,
  prevCount: number,
  knownIds: ReadonlyArray<string> = [],
): {
  hasAssistantTurn: boolean;
  text: string;
  statusText: string;
  hasCompletionControl: boolean;
  isThinkingInProgress: boolean;
} {
  const script = buildExtractLatestAssistantStateScript(prevCount, knownIds);
  const getStyle = (el: FakeElement) => ({
    display: el.hasAttribute("data-hidden-style") ? "none" : "block",
    visibility: "visible",
    opacity: "1",
  });
  const fn = new Function("document", "getComputedStyle", `return ${script}`);
  return fn(doc, getStyle) as {
    hasAssistantTurn: boolean;
    text: string;
    statusText: string;
    hasCompletionControl: boolean;
    isThinkingInProgress: boolean;
  };
}

describe("chatgptWeb.fullHarnessParity", () => {
  it("prevents You said / Thinking leaks on grouped turns and serializes [data-code-block] t3_tool_call widgets", () => {
    // 1. Grouped turn while still thinking (allRoots = []): MUST NOT leak user prompt or "Thinking".
    const docThinking = new FakeElement("html");
    const groupedTurn = docThinking.appendChild(
      new FakeElement("section", { "data-turn-key": "turn-1", "data-message-id": "msg-think-1" }),
    );
    const userBlock = groupedTurn.appendChild(
      new FakeElement("article", { "data-turn": "user", "data-message-author-role": "user" }),
    );
    userBlock.appendChild(new FakeElement("h4", { class: "sr-only" })).appendText("You said:");
    userBlock.appendChild(new FakeElement("div")).appendText("Fix the bug in server.ts");

    const assistantShell = groupedTurn.appendChild(
      new FakeElement("article", {
        "data-turn": "assistant",
        "data-message-author-role": "assistant",
      }),
    );
    assistantShell
      .appendChild(new FakeElement("h6", { class: "sr-only" }))
      .appendText("ChatGPT said:");
    assistantShell
      .appendChild(new FakeElement("div", { "data-streaming-response-status": "thinking" }))
      .appendText("Thinking");

    const thinkingState = evalExtractorOnFakeDom(docThinking, 0, []);
    NodeAssert.equal(thinkingState.hasAssistantTurn, true);
    NodeAssert.equal(thinkingState.isThinkingInProgress, true);
    NodeAssert.equal(thinkingState.text, "");

    // 2. Completed assistant answer with [data-code-block="true"][data-language="t3_tool_call"] widget (no <pre>).
    const docCodeBlock = new FakeElement("html");
    const completedTurn = docCodeBlock.appendChild(
      new FakeElement("section", { "data-turn-key": "turn-2", "data-message-id": "msg-ans-2" }),
    );
    const msgWrap = completedTurn.appendChild(
      new FakeElement("div", { "data-conversation-role": "assistant" }),
    );
    const markdownRoot = msgWrap.appendChild(new FakeElement("div", { class: "markdown prose" }));
    markdownRoot.appendChild(new FakeElement("p")).appendText("Inspecting workspace now.");
    const widget = markdownRoot.appendChild(
      new FakeElement("div", {
        "data-code-block": "true",
        "data-language": "t3_tool_call",
      }),
    );
    widget
      .appendChild(new FakeElement("div", { "data-markdown-copy": "exclude" }))
      .appendText("t3_tool_call");
    widget
      .appendChild(
        new FakeElement("code", {
          "data-language": "t3_tool_call",
          class: "whitespace-pre! block",
        }),
      )
      .appendText('{"name":"bash","arguments":{"command":"echo hi"}}');
    completedTurn.appendChild(
      new FakeElement("button", { "data-testid": "copy-turn-action-button" }),
    );

    const completedState = evalExtractorOnFakeDom(docCodeBlock, 0, []);
    NodeAssert.equal(completedState.hasAssistantTurn, true);
    NodeAssert.equal(completedState.hasCompletionControl, true);
    NodeAssert.ok(
      completedState.text.includes(
        '```t3_tool_call\n{"name":"bash","arguments":{"command":"echo hi"}}\n```',
      ),
    );
    NodeAssert.equal(completedState.text.includes("You said:"), false);
    NodeAssert.equal(completedState.text.includes("t3_tool_call\nt3_tool_call"), false);
  });

  it("parses flattened DOM tool calls, strips transcript headers, unwraps T3 context, and withholds pending tool calls", () => {
    const parsed = parseAssistantTurnOutput(
      '#### You said:\nhello\n\nChatGPT said:\nRunning command now.\n\nt3_tool_call\n`{"name":"bash","arguments":{"command":"ls"}}`',
    );
    NodeAssert.equal(parsed.toolCalls.length, 1);
    NodeAssert.equal(parsed.toolCalls[0]?.name, "bash");
    NodeAssert.deepEqual(parsed.toolCalls[0]?.arguments, { command: "ls" });
    NodeAssert.ok(parsed.visibleText.includes("Running command now."));
    NodeAssert.equal(parsed.visibleText.includes("You said"), false);

    NodeAssert.equal(
      extractStreamableProse('Working...\n\nt3_tool_call\n{"name":"ba').trim(),
      "Working...",
    );
    NodeAssert.equal(extractStreamableProse("Working...\nt3_tool"), "Working...");
    NodeAssert.equal(extractStreamableProse("Wait...\n\nNext"), "Wait...\n\nNext");

    const extracted = extractT3PromptContext(
      "<t3_code_instructions>Rule A</t3_code_instructions>\n<t3_app_plugins>Plugin B</t3_app_plugins>\n<user_request>\nBuild feature X\n</user_request>",
    );
    NodeAssert.equal(extracted.userPrompt, "Build feature X");
    NodeAssert.ok(extracted.contextBlock.includes("Rule A"));
    NodeAssert.ok(extracted.contextBlock.includes("Plugin B"));

    const envelope = buildAgentSystemEnvelope({
      cwd: "/tmp/proj",
      mcpServers: [{ name: "t3-browser-use", transport: "stdio" }],
      skills: [],
      pluginCount: 2,
      skillCount: 5,
      t3CodeToolCount: 3,
      t3CodeToolNames: ["preview_open", "device_open", "html_render"],
      mode: "plan",
      supportsElicitation: true,
    });
    NodeAssert.ok(envelope.includes("ask_question"));
    NodeAssert.ok(envelope.includes("propose_plan"));
    NodeAssert.ok(envelope.includes("t3-browser-use"));
    NodeAssert.ok(envelope.includes("preview_open"));
    NodeAssert.ok(envelope.includes("ACTIVE MODE = PLAN"));
    NodeAssert.ok(envelope.includes("sudo"));
  });

  it("wire parser recovers async_source mapping payloads while skipping known message IDs and exposes tap v2", () => {
    const tapScript = buildConversationStreamTapScript();
    NodeAssert.ok(tapScript.includes("__t3ConvStream"));
    NodeAssert.ok(tapScript.includes("WebSocket"));
    NodeAssert.ok(tapScript.includes("ingestServerPayload"));

    const parser = createChatGptWireParser();
    parser.reset(1, ["old-msg-1"]);
    parser.openStream(1);

    const ingested = parser.ingestServerPayload?.(
      {
        conversation_id: "conv-async-1",
        current_node: "new-msg-2",
        mapping: {
          "old-msg-1": {
            id: "old-msg-1",
            message: {
              id: "old-msg-1",
              author: { role: "assistant" },
              recipient: "all",
              status: "finished_successfully",
              create_time: 100,
              content: { content_type: "text", parts: ["old text"] },
            },
          },
          "new-msg-2": {
            id: "new-msg-2",
            message: {
              id: "new-msg-2",
              author: { role: "assistant" },
              recipient: "all",
              status: "finished_successfully",
              create_time: 200,
              content: {
                content_type: "text",
                parts: ['```t3_tool_call\n{"name":"bash","arguments":{"command":"pwd"}}\n```'],
              },
            },
          },
        },
      },
      1,
    );
    NodeAssert.equal(ingested, true);
    const snap = parser.snapshot();
    NodeAssert.equal(snap.conversationId, "conv-async-1");
    NodeAssert.ok(snap.finalText.includes('"command":"pwd"'));
    NodeAssert.equal(snap.finalText.includes("old text"), false);

    // JSON patch / direct JSON response frame handling.
    parser.reset(2, ["old-msg-1"]);
    parser.openStream(2);
    parser.feedJson?.(
      {
        conversation_id: "conv-json-2",
        message: {
          id: "json-msg-1",
          author: { role: "assistant" },
          recipient: "all",
          status: "finished_successfully",
          content: { content_type: "text", parts: ["JSON frame answer"] },
        },
      },
      2,
    );
    const snap2 = parser.snapshot();
    NodeAssert.equal(snap2.conversationId, "conv-json-2");
    NodeAssert.equal(snap2.finalText, "JSON frame answer");
  });

  it("toolExecutor handles ask_question, propose_plan, deferred-proxy t3-code MCP tools, and param aliases", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-full-"));
    const recordedMcpCalls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    const server = NodeHttp.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const msg = raw
          ? (JSON.parse(raw) as { id?: number; method?: string; params?: Record<string, unknown> })
          : {};
        res.setHeader("content-type", "application/json");
        if (msg.method === "initialize") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id ?? 1,
              result: {
                protocolVersion: "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "t3-code", version: "1.0.0" },
              },
            }),
          );
          return;
        }
        if (msg.method === "notifications/initialized") {
          res.statusCode = 204;
          res.end();
          return;
        }
        if (msg.method === "tools/list") {
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id ?? 1,
              result: {
                tools: [
                  {
                    name: "tool_search",
                    description: "Search T3 tools",
                    inputSchema: { type: "object" },
                  },
                  {
                    name: "tool_call",
                    description: "Invoke T3 tool",
                    inputSchema: { type: "object" },
                  },
                ],
              },
            }),
          );
          return;
        }
        if (msg.method === "tools/call") {
          const params = msg.params ?? {};
          const toolName = typeof params.name === "string" ? params.name : "";
          const toolArgs = (params.arguments as Record<string, unknown> | undefined) ?? {};
          recordedMcpCalls.push({ name: toolName, arguments: toolArgs });
          if (toolName === "tool_search") {
            const mockTools = [
              {
                name: "preview_open",
                description: "Open preview",
                inputSchema: { type: "object" },
              },
              { name: "device_open", description: "Open device", inputSchema: { type: "object" } },
            ];
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id ?? 1,
                result: {
                  structuredContent: { tools: mockTools },
                  content: [{ type: "text", text: JSON.stringify({ tools: mockTools }) }],
                },
              }),
            );
            return;
          }
          if (toolName === "tool_call") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id ?? 1,
                result: {
                  content: [
                    {
                      type: "text",
                      text: JSON.stringify({ ok: true, forwarded: toolArgs.name }),
                    },
                  ],
                },
              }),
            );
            return;
          }
        }
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? 1, result: {} }));
      });
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const mcpUrl = `http://127.0.0.1:${port}/mcp`;

    const rpcCalls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const emittedUpdates: Array<Record<string, unknown>> = [];

    const executor = new ChatGptWebToolExecutor({
      sessionId: "sess-full-1",
      cwd: tmpRoot,
      env: { ...process.env, T3_ACP_MCP_ENDPOINT: mcpUrl },
      supportsClientFsRead: false,
      supportsClientFsWrite: false,
      supportsClientTerminal: false,
      supportsElicitationForm: true,
      mcpServers: [{ name: "t3-code", type: "http", url: mcpUrl }],
      rpcCall: async (method, params) => {
        rpcCalls.push({ method, params });
        if (method === "elicitation/create") {
          return { action: "accept", content: { q_1: "Option A" } };
        }
        return {};
      },
      emitUpdate: (update) => emittedUpdates.push(update),
    });

    try {
      // 1. Deferred-proxy T3 host tool discovery & forwarding.
      const discovered = await executor.listT3CodeToolNames();
      NodeAssert.ok(discovered.includes("preview_open"));
      NodeAssert.ok(discovered.includes("device_open"));

      const t3Call = await executor.execute({
        id: "t-preview",
        name: "t3_code_tool",
        arguments: { tool_name: "preview_open", arguments: { url: "http://localhost:3000" } },
      });
      NodeAssert.equal(t3Call.ok, true);
      NodeAssert.ok(
        recordedMcpCalls.some((c) => c.name === "tool_call" && c.arguments.name === "preview_open"),
      );

      // 2. ask_question -> elicitation/create with allowOther & parsed schema.
      const asked = await executor.execute({
        id: "t-ask",
        name: "ask_question",
        arguments: {
          questions: [{ id: "q1", question: "Pick database?", options: ["Postgres", "SQLite"] }],
        },
      });
      NodeAssert.equal(asked.ok, true);
      const elicitCall = rpcCalls.find((c) => c.method === "elicitation/create");
      NodeAssert.ok(elicitCall);
      NodeAssert.equal(elicitCall.params.mode, "form");
      NodeAssert.deepEqual(elicitCall.params._meta, { "cognition.ai/allowOther": true });
      NodeAssert.ok(asked.outputText.includes("Option A"));

      // 3. propose_plan -> plan_update markdown.
      const planned = await executor.execute({
        id: "t-plan",
        name: "propose_plan",
        arguments: { plan: "# Migration Plan\n1. Add schema\n2. Verify" },
      });
      NodeAssert.equal(planned.ok, true);
      const planUpdate = emittedUpdates.find((u) => u.sessionUpdate === "plan_update") as
        | { plan?: { type?: string; content?: string } }
        | undefined;
      NodeAssert.ok(planUpdate);
      NodeAssert.equal(planUpdate.plan?.type, "markdown");
      NodeAssert.ok(planUpdate.plan?.content?.includes("Migration Plan"));

      // 4. Parameter aliases (read offset/limit, edit old_str/new_str/replace_all, bash cmd, recursive delete_file).
      const subDir = NodePath.join(tmpRoot, "nested");
      NodeFS.mkdirSync(subDir, { recursive: true });
      NodeFS.writeFileSync(NodePath.join(subDir, "data.txt"), "L1\nfoo\nfoo\nL4\n");

      const readRes = await executor.execute({
        id: "t-read-alias",
        name: "read_file",
        arguments: { path: "nested/data.txt", offset: 2, limit: 2 },
      });
      NodeAssert.equal(readRes.ok, true);
      NodeAssert.ok(readRes.outputText.includes("2: foo"));
      NodeAssert.equal(readRes.outputText.includes("1: L1"), false);

      const editRes = await executor.execute({
        id: "t-edit-alias",
        name: "edit_file",
        arguments: { path: "nested/data.txt", old_str: "foo", new_str: "bar", replace_all: true },
      });
      NodeAssert.equal(editRes.ok, true);
      NodeAssert.equal(
        NodeFS.readFileSync(NodePath.join(subDir, "data.txt"), "utf8"),
        "L1\nbar\nbar\nL4\n",
      );

      const bashRes = await executor.execute({
        id: "t-bash-alias",
        name: "bash",
        arguments: { cmd: "printf ok-alias" },
      });
      NodeAssert.equal(bashRes.ok, true);
      NodeAssert.ok(bashRes.outputText.includes("ok-alias"));

      const delDirGuard = await executor.execute({
        id: "t-del-dir-guard",
        name: "delete_file",
        arguments: { path: "nested" },
      });
      NodeAssert.equal(delDirGuard.ok, false);
      NodeAssert.ok(delDirGuard.outputText.includes("recursive: true"));

      const delDirRes = await executor.execute({
        id: "t-del-dir",
        name: "delete_file",
        arguments: { path: "nested", recursive: true },
      });
      NodeAssert.equal(delDirRes.ok, true);
      NodeAssert.equal(NodeFS.existsSync(subDir), false);
    } finally {
      executor.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("acpServer advertises slash commands, handles /plan /status /auto /new locally, and preserves checkpoint on session/load", async () => {
    const tmpRoot = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-cw-cmd-"));
    const profileDir = NodePath.join(tmpRoot, "profile");
    writeSessionState(profileDir, { logged_in: true, email: "tester@example.com" });
    const serverBin = NodePath.resolve(
      NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
      "../../bin.ts",
    );

    const child = NodeChildProcess.spawn(process.execPath, [serverBin, "__chatgpt-web-acp"], {
      env: {
        ...process.env,
        HOME: tmpRoot,
        CHATGPT_WEB_PROFILE_DIR: profileDir,
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const rl = NodeReadline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    const pending = new Map<
      number,
      { resolve: (msg: Record<string, unknown>) => void; reject: (err: Error) => void }
    >();
    const notifications: Array<{ method?: string; params?: Record<string, unknown> }> = [];

    const commands = Promise.withResolvers<Array<{ name: string }>>();
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const msg = JSON.parse(trimmed) as {
        id?: number;
        method?: string;
        params?: Record<string, unknown>;
      };
      if (typeof msg.id === "number") {
        const entry = pending.get(msg.id);
        if (entry) {
          pending.delete(msg.id);
          entry.resolve(msg as Record<string, unknown>);
        }
      } else if (msg.method) {
        notifications.push(msg);
        const update = msg.params?.update as
          | { sessionUpdate?: string; availableCommands?: Array<{ name: string }> }
          | undefined;
        if (update?.sessionUpdate === "available_commands_update") {
          commands.resolve(update.availableCommands ?? []);
        }
      }
    });
    child.once("exit", (code) => {
      for (const entry of pending.values()) {
        entry.reject(new Error(`ACP child exited early (${code ?? "signal"})`));
      }
      pending.clear();
    });

    let nextId = 1;
    const call = (method: string, params: Record<string, unknown>) =>
      new Promise<Record<string, unknown>>((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
      });

    try {
      await call("initialize", { protocolVersion: 1 });
      const newSess = await call("session/new", { cwd: tmpRoot, mcpServers: [] });
      const sessionId = (newSess.result as { sessionId: string }).sessionId;

      const cmds = (await commands.promise).map((cmd) => cmd.name);
      for (const requiredCmd of ["grill-me", "plan", "auto", "new", "status"]) {
        NodeAssert.ok(cmds.includes(requiredCmd), `missing slash command ${requiredCmd}`);
      }

      const planResp = await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/plan" }],
      });
      NodeAssert.equal((planResp.result as { stopReason?: string }).stopReason, "end_turn");

      const statusResp = await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/status" }],
      });
      NodeAssert.equal((statusResp.result as { stopReason?: string }).stopReason, "end_turn");
      const statusText = notifications
        .filter(
          (n) =>
            (n.params?.update as { sessionUpdate?: string } | undefined)?.sessionUpdate ===
            "agent_message_chunk",
        )
        .map(
          (n) =>
            (n.params?.update as { content?: { text?: string } } | undefined)?.content?.text ?? "",
        )
        .join("");
      NodeAssert.ok(statusText.includes("plan"));

      const autoResp = await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/auto" }],
      });
      NodeAssert.equal((autoResp.result as { stopReason?: string }).stopReason, "end_turn");

      const newCmdResp = await call("session/prompt", {
        sessionId,
        prompt: [{ type: "text", text: "/new" }],
      });
      NodeAssert.equal((newCmdResp.result as { stopReason?: string }).stopReason, "end_turn");

      // Checkpoint preservation regression across session/load.
      const cpSessionId = "checkpoint-preserve-0001";
      const cpHash = NodeCrypto.createHash("sha256").update(cpSessionId).digest("hex").slice(0, 32);
      const cpFile = NodePath.join(profileDir, "sessions", `${cpHash}.json`);
      NodeFS.mkdirSync(NodePath.dirname(cpFile), { recursive: true });
      NodeFS.writeFileSync(
        cpFile,
        JSON.stringify({
          id: cpSessionId,
          cwd: tmpRoot,
          model: "chatgpt-web/gpt-6.2-sol",
          thoughtLevel: "high",
          mode: "auto",
          hasStartedConversation: true,
          conversationUrl: "https://chatgpt.com/c/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          updatedAt: "2026-12-18T14:00:00.000Z",
          checkpoint: {
            status: "in_progress",
            userGoal: "Finish API upgrade",
            lastRound: 2,
            recentTools: [{ name: "bash", summary: "ok" }],
            updatedAt: "2026-12-18T14:00:00.000Z",
          },
        }),
      );

      await call("session/load", { sessionId: cpSessionId, cwd: tmpRoot, mcpServers: [] });
      const reloadedDisk = JSON.parse(NodeFS.readFileSync(cpFile, "utf8")) as {
        checkpoint?: { status?: string; userGoal?: string; lastRound?: number };
      };
      NodeAssert.equal(reloadedDisk.checkpoint?.status, "in_progress");
      NodeAssert.equal(reloadedDisk.checkpoint?.userGoal, "Finish API upgrade");
      NodeAssert.equal(reloadedDisk.checkpoint?.lastRound, 2);
    } finally {
      rl.close();
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise<void>((resolve) => {
          child.once("exit", () => resolve());
        });
        child.stdin.end();
        await exited;
      }
      NodeFS.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("ignores empty [data-code-block] shells and strips trailing empty code fences during streaming", () => {
    // 1. Empty [data-code-block="true"] shell with placeholder header "Code" and empty <code> returns "".
    const docEmptyShell = new FakeElement("html");
    const turn = docEmptyShell.appendChild(
      new FakeElement("section", {
        "data-turn-key": "turn-empty-cb",
        "data-message-id": "msg-empty-cb",
      }),
    );
    const wrap = turn.appendChild(
      new FakeElement("div", { "data-conversation-role": "assistant" }),
    );
    const mdRoot = wrap.appendChild(new FakeElement("div", { class: "markdown prose" }));
    const widget = mdRoot.appendChild(
      new FakeElement("div", {
        "data-code-block": "true",
      }),
    );
    widget
      .appendChild(new FakeElement("div", { "data-markdown-copy": "exclude" }))
      .appendText("Code");
    widget.appendChild(new FakeElement("code", { class: "whitespace-pre! block" }));

    const emptyShellState = evalExtractorOnFakeDom(docEmptyShell, 0, []);
    NodeAssert.equal(emptyShellState.hasAssistantTurn, true);
    NodeAssert.equal(emptyShellState.text, "");

    // 2. trimUnfinishedTailBlock never strips only a closing fence or emits bare empty fences.
    NodeAssert.equal(trimUnfinishedTailBlock("```Code\n\n```"), "");
    NodeAssert.equal(trimUnfinishedTailBlock("```\n\n```"), "");
    const trimmedFenced = trimUnfinishedTailBlock("Intro\n\n```js\nconst x = 1;\n```");
    NodeAssert.equal((trimmedFenced.match(/```/g)?.length ?? 0) % 2, 0);
    NodeAssert.equal(trimmedFenced, "Intro\n");

    // 3. extractStreamableProse strips bare empty opening/closed fences during streaming.
    NodeAssert.equal(extractStreamableProse("```"), "");
    NodeAssert.equal(extractStreamableProse("```Code\n\n"), "");
    NodeAssert.equal(extractStreamableProse("```\n\n```"), "");
    NodeAssert.equal(extractStreamableProse("Hello\n\n```Code\n"), "Hello\n");
    NodeAssert.ok(
      extractStreamableProse("Hello\n\n```ts\nconst a = 1;\n```").includes("const a = 1;"),
    );

    // 4. isBareEmptyCodeFence classifies empty code shells accurately.
    NodeAssert.equal(isBareEmptyCodeFence("```"), true);
    NodeAssert.equal(isBareEmptyCodeFence("```Code\n\n```"), true);
    NodeAssert.equal(isBareEmptyCodeFence('```t3_tool_call\n{"name":"bash"}\n```'), false);
  });
});
