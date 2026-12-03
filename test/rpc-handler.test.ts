import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { describe, it } from "node:test";
import { createTgClient } from "../src/client.js";
import { AppError, ExitCode } from "../src/errors.js";
import {
  type TgRpcActivityEvent,
  attachToServer,
  createTgRpcHandler,
  handleNdjsonStream,
} from "../src/server.js";
import type { ITelegramService } from "../src/service.js";

function makeSocketPath(dir: string): string {
  const id = randomBytes(6).toString("hex");
  return process.platform === "win32" ? `\\\\.\\pipe\\tg-rpc-test-${id}` : join(dir, `${id}.sock`);
}

function createStubService(): ITelegramService {
  return {
    async ensureConnected() {},
    async disconnect() {},
    async status() {
      return {
        connected: true,
        user: { id: "7", username: "embedded", firstName: "Embedded", lastName: null },
      };
    },
    async listChats() {
      return {
        chats: [
          {
            id: "7",
            title: "Saved Messages",
            type: "user",
            username: "embedded",
            unreadCount: 0,
            pinned: false,
            archived: false,
            lastMessageId: 1,
            lastMessageDate: "2026-01-01T00:00:00.000Z",
            lastMessageText: "ok",
          },
        ],
        count: 1,
        totalMatched: 1,
      };
    },
    async read(params) {
      if (params.chat === "missing") {
        throw new AppError("NOT_FOUND", "Peer missing", ExitCode.NOT_FOUND);
      }
      return {
        chat: { id: "7", title: "Saved Messages", type: "user", username: "embedded" },
        messages: [],
        count: 0,
      };
    },
    async search(params) {
      return { query: params.query, scope: "global", messages: [], count: 0 };
    },
    async send(params) {
      return {
        chatId: "7",
        chatTitle: "Saved Messages",
        messageId: 12,
        date: "2026-01-01T00:00:00.000Z",
        text: params.text,
      };
    },
    async sendFile(params) {
      return {
        chatId: "7",
        chatTitle: "Saved Messages",
        messageId: 13,
        date: "2026-01-01T00:00:00.000Z",
        fileName: params.filePath,
        fileSize: 10,
        caption: params.caption ?? null,
      };
    },
    async download(params) {
      return {
        chatId: "7",
        messageId: params.messageId,
        path: join(params.cwd, "out.bin"),
        size: 10,
        mimeType: "application/octet-stream",
        mediaType: "document",
      };
    },
  };
}

describe("createTgRpcHandler", () => {
  it("dispatches RPC requests directly without net.Server, tracks activity, and blocks shutdown by default", async () => {
    const events: TgRpcActivityEvent[] = [];
    const dispatcher = createTgRpcHandler({
      service: createStubService(),
      getStatusMetadata: () => ({
        pid: 9001,
        startedAt: Date.now() - 5000,
        socketPath: "/custom/embedded.sock",
        sessionPath: "/custom/session",
      }),
      onActivity: (ev) => events.push(ev),
    });

    // Direct call without token (trusted embedded transport)
    const statusRes = await dispatcher.dispatch({ id: "1", method: "status", params: {} });
    assert.equal(statusRes.ok, true);
    if (statusRes.ok) {
      const result = statusRes.result as {
        pid: number;
        socketPath: string;
        user: { username: string };
      };
      assert.equal(result.pid, 9001);
      assert.equal(result.socketPath, "/custom/embedded.sock");
      assert.equal(result.user.username, "embedded");
    }

    // Error propagation
    const errRes = await dispatcher.dispatch({
      id: "2",
      method: "read",
      params: { chat: "missing" },
    });
    assert.equal(errRes.ok, false);
    if (!errRes.ok) {
      assert.equal(errRes.error.code, "NOT_FOUND");
      assert.equal(errRes.error.exitCode, ExitCode.NOT_FOUND);
    }

    // Shutdown disabled by default in embedded mode
    const shutdownRes = await dispatcher.dispatch({ id: "3", method: "shutdown", params: {} });
    assert.equal(shutdownRes.ok, false);
    if (!shutdownRes.ok) {
      assert.equal(shutdownRes.error.code, "DAEMON_ERROR");
      assert.equal(shutdownRes.error.exitCode, ExitCode.DAEMON);
    }

    assert.deepEqual(events, [
      { phase: "start", method: "status" },
      { phase: "end", method: "status", ok: true },
      { phase: "start", method: "read" },
      { phase: "end", method: "read", ok: false },
    ]);
  });

  it("enforces token auth and optional allowShutdown callback", async () => {
    let shutdownCalled = false;
    const dispatcher = createTgRpcHandler({
      service: createStubService(),
      token: "super-secret-token",
      allowShutdown: true,
      onShutdown: () => {
        shutdownCalled = true;
      },
    });

    const denied = await dispatcher.dispatch({
      id: "1",
      token: "wrong",
      method: "status",
      params: {},
    });
    assert.equal(denied.ok, false);
    if (!denied.ok) {
      assert.equal(denied.error.code, "UNAUTHORIZED_IPC");
      assert.equal(denied.error.exitCode, ExitCode.DAEMON);
    }

    const okShutdown = await dispatcher.dispatch({
      id: "2",
      token: "super-secret-token",
      method: "shutdown",
      params: {},
    });
    assert.equal(okShutdown.ok, true);
    await new Promise((r) => setImmediate(r));
    assert.equal(shutdownCalled, true);
  });

  it("serves NDJSON over an arbitrary Duplex stream via handleNdjsonStream", async () => {
    const dispatcher = createTgRpcHandler({ service: createStubService() });

    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const serverSide = new Duplex({
      read() {},
      write(chunk, encoding, cb) {
        serverToClient.write(chunk, encoding, cb);
      },
      final(cb) {
        serverToClient.end(cb);
      },
    });
    clientToServer.on("data", (chunk) => serverSide.push(chunk));
    clientToServer.on("end", () => serverSide.push(null));

    handleNdjsonStream(serverSide, dispatcher);

    const lines: string[] = [];
    const done = new Promise<void>((resolve) => {
      let buf = "";
      serverToClient.setEncoding("utf8");
      serverToClient.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx !== -1) {
          lines.push(buf.slice(0, idx));
          buf = buf.slice(idx + 1);
          if (lines.length === 2) resolve();
          idx = buf.indexOf("\n");
        }
      });
    });

    clientToServer.write(`${JSON.stringify({ id: "a", method: "list-chats", params: {} })}\n`);
    clientToServer.write("not-json\n");
    await done;

    const parsed = lines.map(
      (l) =>
        JSON.parse(l) as {
          id: string;
          ok: boolean;
          result?: { count: number };
          error?: { code: string };
        },
    );
    const okResp = parsed.find((r) => r.id === "a");
    const errResp = parsed.find((r) => r.id === "unknown");
    assert.ok(okResp);
    assert.equal(okResp.ok, true);
    assert.equal(okResp.result?.count, 1);
    assert.ok(errResp);
    assert.equal(errResp.ok, false);
    assert.equal(errResp.error?.code, "IPC_ERROR");
  });

  it("attaches cleanly to an existing net.Server and serves createTgClient without a state file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-attach-server-"));
    const socketPath = makeSocketPath(dir);
    const token = "embedded-host-token";
    const dispatcher = createTgRpcHandler({
      service: createStubService(),
      token,
      allowShutdown: false,
    });

    const server = createServer();
    const handle = attachToServer(server, dispatcher);

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });

      const client = createTgClient({ socketPath, token });
      const status = await client.status();
      assert.equal(status.connected, true);
      assert.equal(status.user?.username, "embedded");

      const sent = await client.send({ chat: "me", text: "from embedded client" });
      assert.equal(sent.messageId, 12);
      assert.equal(sent.text, "from embedded client");

      await assert.rejects(
        () => client.shutdown(),
        (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.DAEMON,
      );
    } finally {
      handle.detach();
      handle.closeConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});
