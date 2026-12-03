import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseCliArgs } from "../src/args.js";
import { AppError, ExitCode } from "../src/errors.js";

describe("parseCliArgs", () => {
  it("returns help on empty argv or --help", () => {
    assert.deepEqual(parseCliArgs([]), { kind: "help", json: false });
    assert.deepEqual(parseCliArgs(["--help"]), { kind: "help", json: false });
    assert.deepEqual(parseCliArgs(["-h"]), { kind: "help", json: false });
    assert.deepEqual(parseCliArgs(["read", "--help"]), {
      kind: "help",
      command: "read",
      json: false,
    });
    assert.deepEqual(parseCliArgs(["help", "send-file"]), {
      kind: "help",
      command: "send-file",
      json: false,
    });
  });

  it("parses --version with optional --json", () => {
    assert.deepEqual(parseCliArgs(["--version"]), { kind: "version", json: false });
    assert.deepEqual(parseCliArgs(["-v", "--json"]), { kind: "version", json: true });
    assert.deepEqual(parseCliArgs(["--json", "--version"]), { kind: "version", json: true });
  });

  it("supports --json before or after subcommand", () => {
    const a = parseCliArgs(["--json", "status", "--check"]);
    assert.deepEqual(a, { kind: "status", json: true, check: true, noStart: false });

    const b = parseCliArgs(["status", "--no-start", "--json"]);
    assert.deepEqual(b, { kind: "status", json: true, check: false, noStart: true });
  });

  it("parses list-chats options and aliases", () => {
    const parsed = parseCliArgs([
      "chats",
      "-n",
      "15",
      "--offset=5",
      "-t",
      "group",
      "-q",
      "ops",
      "--unread",
      "--archived",
      "--json",
    ]);
    assert.deepEqual(parsed, {
      kind: "list-chats",
      json: true,
      limit: 15,
      offset: 5,
      type: "group",
      query: "ops",
      archived: true,
      unread: true,
    });
  });

  it("treats negative numeric Telegram chat IDs as positional arguments", () => {
    const readCmd = parseCliArgs(["read", "-1001234567890", "-n", "10", "--reverse"]);
    assert.deepEqual(readCmd, {
      kind: "read",
      json: false,
      chat: "-1001234567890",
      limit: 10,
      before: undefined,
      after: undefined,
      ids: undefined,
      reverse: true,
      markRead: false,
    });

    const sendCmd = parseCliArgs(["send", "-1009876543210", "hello", "world", "--silent"]);
    assert.deepEqual(sendCmd, {
      kind: "send",
      json: false,
      chat: "-1009876543210",
      text: "hello world",
      stdin: false,
      replyTo: undefined,
      parseMode: "text",
      silent: true,
      noPreview: false,
    });

    const dlCmd = parseCliArgs(["dl", "-100111222333", "42", "-o", "./downloads", "--overwrite"]);
    assert.deepEqual(dlCmd, {
      kind: "download",
      json: false,
      chat: "-100111222333",
      messageId: 42,
      outputPath: "./downloads",
      overwrite: true,
    });
  });

  it("supports -- separator for text starting with dash and stdin sentinel '-'", () => {
    const dashed = parseCliArgs(["send", "me", "--", "- bullet point"]);
    assert.equal(dashed.kind, "send");
    assert.equal(dashed.text, "- bullet point");

    const fromStdin = parseCliArgs(["send", "me", "-"]);
    assert.equal(fromStdin.kind, "send");
    assert.equal(fromStdin.stdin, true);
    assert.equal(fromStdin.text, undefined);
  });

  it("parses search with global or chat scope and media filter", () => {
    const globalSearch = parseCliArgs(["search", "invoice", "2026", "--limit", "5"]);
    assert.deepEqual(globalSearch, {
      kind: "search",
      json: false,
      query: "invoice 2026",
      chat: undefined,
      limit: 5,
      from: undefined,
      before: undefined,
      filter: undefined,
    });

    const filterOnly = parseCliArgs(["search", "--chat", "me", "--filter", "document"]);
    assert.equal(filterOnly.kind, "search");
    assert.equal(filterOnly.chat, "me");
    assert.equal(filterOnly.filter, "document");
    assert.equal(filterOnly.query, "");
  });

  it("parses send-file and read --id comma list", () => {
    const sf = parseCliArgs([
      "send-file",
      "me",
      "./report.pdf",
      "-c",
      "Monthly report",
      "--document",
      "--parse-mode",
      "md",
      "--reply-to",
      "99",
    ]);
    assert.deepEqual(sf, {
      kind: "send-file",
      json: false,
      chat: "me",
      filePath: "./report.pdf",
      caption: "Monthly report",
      replyTo: 99,
      parseMode: "md",
      forceDocument: true,
      voice: false,
      silent: false,
    });

    const rd = parseCliArgs(["read", "me", "--id", "10,20,30"]);
    assert.equal(rd.kind, "read");
    assert.deepEqual(rd.ids, [10, 20, 30]);
  });

  it("throws USAGE_ERROR with exit code 2 on invalid inputs", () => {
    const badCases: string[][] = [
      ["unknown-cmd"],
      ["read"],
      ["read", "me", "--limit", "0"],
      ["read", "me", "--limit", "999"],
      ["read", "me", "--id", "abc"],
      ["list-chats", "--type", "invalid"],
      ["search"],
      ["search", "hi", "--filter", "invalid"],
      ["send", "me"],
      ["send", "me", "hi", "--parse-mode", "rst"],
      ["send-file", "me"],
      ["download", "me", "not-a-number"],
      ["daemon", "restart"],
      ["status", "--unknown-flag"],
    ];

    for (const argv of badCases) {
      assert.throws(
        () => parseCliArgs(argv),
        (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.USAGE,
        `Expected USAGE_ERROR for argv: ${JSON.stringify(argv)}`,
      );
    }
  });
});
