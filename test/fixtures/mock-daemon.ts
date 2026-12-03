import { writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { loadRuntimeConfig } from "../../src/config.js";
import { DaemonServer } from "../../src/daemon-server.js";
import { AppError, ExitCode } from "../../src/errors.js";
import type { ITelegramService } from "../../src/telegram-service.js";

const mockService: ITelegramService = {
  async ensureConnected() {},
  async disconnect() {},
  async status() {
    return {
      connected: true,
      user: {
        id: "424242",
        username: "mockuser",
        firstName: "Mock",
        lastName: "Account",
      },
    };
  },
  async listChats(params) {
    const all = [
      {
        id: "424242",
        title: "Saved Messages",
        type: "user" as const,
        username: "mockuser",
        unreadCount: 0,
        pinned: true,
        archived: false,
        lastMessageId: 10,
        lastMessageDate: "2026-01-01T10:00:00.000Z",
        lastMessageText: "note",
      },
      {
        id: "-1001234567890",
        title: "Release Alerts",
        type: "channel" as const,
        username: "release_alerts",
        unreadCount: 3,
        pinned: false,
        archived: false,
        lastMessageId: 42,
        lastMessageDate: "2026-01-01T11:00:00.000Z",
        lastMessageText: "v1.0 deployed",
      },
    ];
    const filtered = params.query
      ? all.filter((c) => c.title.toLowerCase().includes(params.query!.toLowerCase()))
      : all;
    return { chats: filtered, count: filtered.length, totalMatched: filtered.length };
  },
  async read(params) {
    if (params.chat === "does-not-exist") {
      throw new AppError("NOT_FOUND", "Peer not found", ExitCode.NOT_FOUND);
    }
    if (params.chat === "rate-limited") {
      throw new AppError("RATE_LIMITED", "Flood wait", ExitCode.RATE_LIMIT, {
        retryAfterSeconds: 12,
      });
    }
    return {
      chat: {
        id: params.chat === "me" ? "424242" : params.chat,
        title: params.chat === "me" ? "Saved Messages" : "Release Alerts",
        type: params.chat === "me" ? "user" : "channel",
        username: null,
      },
      messages: [
        {
          id: 42,
          date: "2026-01-01T11:00:00.000Z",
          edited: null,
          senderId: "424242",
          senderName: "Mock Account",
          senderUsername: "mockuser",
          out: true,
          text: "v1.0 deployed",
          replyToId: null,
          media: null,
          views: 10,
          forwards: 0,
        },
      ],
      count: 1,
    };
  },
  async search(params) {
    return {
      query: params.query,
      scope: params.chat ? "chat" : "global",
      ...(params.chat ? { chat: { id: params.chat, title: "Mock Chat" } } : {}),
      messages: [
        {
          id: 42,
          chatId: "-1001234567890",
          chatTitle: "Release Alerts",
          date: "2026-01-01T11:00:00.000Z",
          edited: null,
          senderId: "424242",
          senderName: "Mock Account",
          senderUsername: "mockuser",
          out: true,
          text: `matched: ${params.query}`,
          replyToId: null,
          media: null,
          views: null,
          forwards: null,
        },
      ],
      count: 1,
    };
  },
  async send(params) {
    return {
      chatId: "424242",
      chatTitle: "Saved Messages",
      messageId: 100,
      date: "2026-01-01T12:00:00.000Z",
      text: params.text,
    };
  },
  async sendFile(params) {
    return {
      chatId: "424242",
      chatTitle: "Saved Messages",
      messageId: 101,
      date: "2026-01-01T12:01:00.000Z",
      fileName: basename(params.filePath),
      fileSize: 16,
      caption: params.caption ?? null,
    };
  },
  async download(params) {
    const dest = join(params.outputPath ?? params.cwd, `downloaded_${params.messageId}.txt`);
    await writeFile(dest, "downloaded-content", "utf8");
    return {
      chatId: "424242",
      messageId: params.messageId,
      path: dest,
      size: 18,
      mimeType: "text/plain",
      mediaType: "document",
    };
  },
};

async function main() {
  const config = loadRuntimeConfig(process.env);
  const server = new DaemonServer({
    socketPath: config.paths.socketPath,
    stateFilePath: config.paths.stateFilePath,
    sessionPath: config.auth.sessionPath,
    idleTimeoutMs: config.idleTimeoutMs,
    service: mockService,
    onShutdown: () => {
      process.exit(0);
    },
  });
  await server.start();
}

void main();
