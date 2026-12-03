import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { AppError, ExitCode } from "../src/errors.js";
import {
  formatDownloadText,
  formatErrorOutput,
  formatHelp,
  formatListChatsText,
  formatReadText,
  formatSearchText,
  formatSendFileText,
  formatSendText,
  formatStatusText,
} from "../src/format.js";

describe("formatters", () => {
  it("formats status, chats, messages, search, send, send-file, and download outputs", () => {
    const statusText = formatStatusText({
      running: true,
      connected: true,
      pid: 1234,
      version: "0.1.0",
      uptimeMs: 65_000,
      idleTimeoutMs: 600_000,
      idleRemainingMs: 535_000,
      socketPath: "/tmp/tg.sock",
      sessionPath: "/tmp/session",
      user: { id: "1", username: "alice", firstName: "Alice", lastName: null },
    });
    assert.ok(statusText.includes("running (pid 1234)"));
    assert.ok(statusText.includes("@alice"));

    const chatsText = formatListChatsText({
      chats: [
        {
          id: "-1001",
          title: "Ops",
          type: "supergroup",
          username: "ops",
          unreadCount: 2,
          pinned: true,
          archived: false,
          lastMessageId: 5,
          lastMessageDate: "2026-01-01T00:00:00.000Z",
          lastMessageText: "alert",
        },
      ],
      count: 1,
      totalMatched: 1,
    });
    assert.ok(chatsText.includes("[2 unread]"));
    assert.ok(chatsText.includes("Ops"));

    const readText = formatReadText({
      chat: { id: "1", title: "Saved Messages", type: "user", username: "alice" },
      messages: [
        {
          id: 9,
          date: "2026-01-01T00:00:00.000Z",
          edited: null,
          senderId: "1",
          senderName: "Alice",
          senderUsername: "alice",
          out: true,
          text: "hello",
          replyToId: 8,
          media: {
            type: "document",
            fileName: "a.pdf",
            mimeType: "application/pdf",
            size: 2048,
            downloadable: true,
          },
          views: null,
          forwards: null,
        },
      ],
      count: 1,
    });
    assert.ok(readText.includes("(reply #8)"));
    assert.ok(readText.includes("[document, a.pdf, 2.0 KB]"));

    const searchText = formatSearchText({
      query: "hello",
      scope: "global",
      messages: [],
      count: 0,
    });
    assert.ok(searchText.includes("No matching messages."));

    assert.ok(
      formatSendText({
        chatId: "1",
        chatTitle: "Saved Messages",
        messageId: 10,
        date: "2026-01-01T00:00:00.000Z",
        text: "hi",
      }).includes("#10"),
    );

    assert.ok(
      formatSendFileText({
        chatId: "1",
        chatTitle: "Saved Messages",
        messageId: 11,
        date: "2026-01-01T00:00:00.000Z",
        fileName: "report.pdf",
        fileSize: 1024,
        caption: null,
      }).includes("report.pdf"),
    );

    assert.ok(
      formatDownloadText({
        chatId: "1",
        messageId: 11,
        path: "/tmp/report.pdf",
        size: 1024,
        mimeType: "application/pdf",
        mediaType: "document",
      }).includes("/tmp/report.pdf"),
    );
  });

  it("formats errors for text and JSON modes and provides help for every command", () => {
    const err = new AppError("NOT_FOUND", "Peer missing", ExitCode.NOT_FOUND);
    assert.equal(formatErrorOutput(err, false), "Error [NOT_FOUND]: Peer missing");
    const parsed = JSON.parse(formatErrorOutput(err, true));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error.exitCode, ExitCode.NOT_FOUND);

    assert.ok(formatHelp().includes("Exit Codes:"));
    for (const cmd of [
      "status",
      "list-chats",
      "read",
      "search",
      "send",
      "send-file",
      "download",
      "login",
      "daemon",
    ] as const) {
      assert.ok(formatHelp(cmd).includes(`tg ${cmd}`));
    }
  });
});
