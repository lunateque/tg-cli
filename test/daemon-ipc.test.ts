import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { DaemonServer } from "../src/daemon-server.js";
import { AppError, ExitCode } from "../src/errors.js";
import { readStateFile, sendIpcRequest } from "../src/ipc.js";
import type { ITelegramService } from "../src/telegram-service.js";

function makeTestSocketPath(dir: string): string {
  const suffix = randomBytes(6).toString("hex");
  return process.platform === "win32"
    ? `\\\\.\\pipe\\tg-cli-test-${suffix}`
    : join(dir, `${suffix}.sock`);
}

function createMockService(overrides: Partial<ITelegramService> = {}): ITelegramService & {
  disconnectCalls: number;
} {
  const svc = {
    disconnectCalls: 0,
    async ensureConnected() {},
    async disconnect() {
      svc.disconnectCalls += 1;
    },
    async status() {
      return {
        connected: true,
        user: {
          id: "999",
          username: "testuser",
          firstName: "Test",
          lastName: "User",
        },
      };
    },
    async listChats() {
      return {
        chats: [
          {
            id: "999",
            title: "Saved Messages",
            type: "user" as const,
            username: "testuser",
            unreadCount: 0,
            pinned: false,
            archived: false,
            lastMessageId: 1,
            lastMessageDate: "2026-01-01T00:00:00.000Z",
            lastMessageText: "hello",
          },
        ],
        count: 1,
        totalMatched: 1,
      };
    },
    async read(params: { chat: string }) {
      if (params.chat === "missing") {
        throw new AppError("NOT_FOUND", "Chat not found", ExitCode.NOT_FOUND);
      }
      return {
        chat: { id: "999", title: "Saved Messages", type: "user" as const, username: "testuser" },
        messages: [],
        count: 0,
      };
    },
    async search(params: { query: string }) {
      return { query: params.query, scope: "global" as const, messages: [], count: 0 };
    },
    async send(params: { chat: string; text: string }) {
      return {
        chatId: "999",
        chatTitle: "Saved Messages",
        messageId: 101,
        date: "2026-01-01T00:00:00.000Z",
        text: params.text,
      };
    },
    async sendFile(params: { filePath: string; caption?: string }) {
      return {
        chatId: "999",
        chatTitle: "Saved Messages",
        messageId: 102,
        date: "2026-01-01T00:00:00.000Z",
        fileName: params.filePath,
        fileSize: 12,
        caption: params.caption ?? null,
      };
    },
    async download(params: { messageId: number; cwd: string }) {
      return {
        chatId: "999",
        messageId: params.messageId,
        path: join(params.cwd, "file.txt"),
        size: 12,
        mimeType: "text/plain",
        mediaType: "document",
      };
    },
    ...overrides,
  };
  return svc;
}

describe("DaemonServer IPC", () => {
  it("handles RPCs, enforces token auth, propagates errors, and shuts down cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-cli-ipc-test-"));
    const socketPath = makeTestSocketPath(dir);
    const stateFilePath = join(dir, "state.json");
    const service = createMockService();

    const daemon = new DaemonServer({
      socketPath,
      stateFilePath,
      sessionPath: join(dir, "session"),
      idleTimeoutMs: 60_000,
      service,
    });

    try {
      const state = await daemon.start();
      assert.equal(state.pid, process.pid);
      assert.deepEqual(await readStateFile(stateFilePath), state);

      // Valid request
      const status = await sendIpcRequest(socketPath, state.token, "status", {}, 5000);
      assert.equal(status.running, true);
      assert.equal(status.connected, true);
      assert.equal(status.user?.username, "testuser");

      // Invalid token rejected
      await assert.rejects(
        () => sendIpcRequest(socketPath, "wrong-token", "status", {}, 5000),
        (err: unknown) =>
          err instanceof AppError &&
          err.code === "UNAUTHORIZED_IPC" &&
          err.exitCode === ExitCode.DAEMON,
      );

      // Structured application error preserved
      await assert.rejects(
        () => sendIpcRequest(socketPath, state.token, "read", { chat: "missing" }, 5000),
        (err: unknown) =>
          err instanceof AppError &&
          err.code === "NOT_FOUND" &&
          err.exitCode === ExitCode.NOT_FOUND,
      );

      // Explicit shutdown RPC
      const stopped = await sendIpcRequest(socketPath, state.token, "shutdown", {}, 5000);
      assert.equal(stopped.stopped, true);

      // Wait for graceful shutdown cleanup to complete
      const stopDeadline = Date.now() + 2000;
      while ((daemon.isRunning || service.disconnectCalls === 0) && Date.now() < stopDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(daemon.isRunning, false);
      assert.equal(service.disconnectCalls, 1);
      assert.equal(await readStateFile(stateFilePath), null);
    } finally {
      await daemon.stop("manual");
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto-shuts down after idle timeout without cutting off active requests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-cli-idle-test-"));
    const socketPath = makeTestSocketPath(dir);
    const stateFilePath = join(dir, "state.json");
    let shutdownReason: string | null = null;

    const service = createMockService({
      async send(params) {
        // Deliberately longer than idleTimeoutMs (500ms) to verify idle timer pauses during RPC.
        await new Promise((r) => setTimeout(r, 750));
        return {
          chatId: "999",
          chatTitle: "Saved Messages",
          messageId: 77,
          date: "2026-01-01T00:00:00.000Z",
          text: params.text,
        };
      },
    });

    const daemon = new DaemonServer({
      socketPath,
      stateFilePath,
      sessionPath: join(dir, "session"),
      idleTimeoutMs: 500,
      service,
      onShutdown: (reason) => {
        shutdownReason = reason;
      },
    });

    try {
      const state = await daemon.start();

      // Long in-flight call must succeed even though duration > idleTimeoutMs.
      const sent = await sendIpcRequest(
        socketPath,
        state.token,
        "send",
        { chat: "me", text: "slow message" },
        5000,
      );
      assert.equal(sent.messageId, 77);
      assert.equal(daemon.isRunning, true);

      // Now stay idle past 500ms and verify auto-shutdown completes.
      const idleDeadline = Date.now() + 3000;
      while (shutdownReason === null && Date.now() < idleDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(daemon.isRunning, false);
      assert.equal(shutdownReason, "idle");
      assert.equal(service.disconnectCalls, 1);
      await assert.rejects(() => stat(stateFilePath));
    } finally {
      await daemon.stop("manual");
      await rm(dir, { recursive: true, force: true });
    }
  });
});
