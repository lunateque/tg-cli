import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { parseCliArgs } from "../src/args.js";
import { AppError, ExitCode, resolveClientTarget } from "../src/client.js";
import { attachToServer, createTgRpcHandler } from "../src/server.js";
import type { ITelegramService } from "../src/service.js";

const CLI_ENTRY = resolve("src/cli.ts");
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

function makeSocketPath(dir: string): string {
  const id = randomBytes(6).toString("hex");
  return process.platform === "win32" ? `\\\\.\\pipe\\tg-ext-test-${id}` : join(dir, `${id}.sock`);
}

function runCliProc(
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI_ENTRY, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
    });
    child.stderr.on("data", (d) => {
      stderr += d;
    });
    child.on("error", reject);
    child.on("close", (code) => {
      resolvePromise({ code: code ?? -1, stdout, stderr });
    });
  });
}

function createExternalService(): ITelegramService {
  return {
    async ensureConnected() {},
    async disconnect() {},
    async status() {
      return {
        connected: true,
        user: { id: "888", username: "external_host", firstName: "External", lastName: "Host" },
      };
    },
    async listChats() {
      return {
        chats: [
          {
            id: "888",
            title: "Saved Messages",
            type: "user",
            username: "external_host",
            unreadCount: 0,
            pinned: false,
            archived: false,
            lastMessageId: 5,
            lastMessageDate: "2026-01-01T00:00:00.000Z",
            lastMessageText: "hello",
          },
        ],
        count: 1,
        totalMatched: 1,
      };
    },
    async read() {
      return {
        chat: { id: "888", title: "Saved Messages", type: "user", username: "external_host" },
        messages: [],
        count: 0,
      };
    },
    async search(params) {
      return { query: params.query, scope: "global", messages: [], count: 0 };
    },
    async send(params) {
      return {
        chatId: "888",
        chatTitle: "Saved Messages",
        messageId: 55,
        date: "2026-01-01T00:00:00.000Z",
        text: params.text,
      };
    },
    async sendFile(params) {
      return {
        chatId: "888",
        chatTitle: "Saved Messages",
        messageId: 56,
        date: "2026-01-01T00:00:00.000Z",
        fileName: params.filePath,
        fileSize: 1,
        caption: params.caption ?? null,
      };
    },
    async download(params) {
      return {
        chatId: "888",
        messageId: params.messageId,
        path: join(params.cwd, "f.bin"),
        size: 1,
        mimeType: null,
        mediaType: "document",
      };
    },
  };
}

describe("external daemon & attach-only mode", () => {
  it("parses --socket, --token, and --no-autostart before or after subcommands", () => {
    const before = parseCliArgs([
      "--socket",
      "/tmp/ext.sock",
      "--token=tok123",
      "--no-autostart",
      "list-chats",
      "--json",
    ]);
    assert.equal(before.kind, "list-chats");
    assert.equal(before.socket, "/tmp/ext.sock");
    assert.equal(before.token, "tok123");
    assert.equal(before.noAutostart, true);
    assert.equal(before.json, true);

    const after = parseCliArgs([
      "status",
      "--socket=/tmp/ext2.sock",
      "--token",
      "tok456",
      "--no-autostart",
    ]);
    assert.equal(after.kind, "status");
    assert.equal(after.socket, "/tmp/ext2.sock");
    assert.equal(after.token, "tok456");
    assert.equal(after.noAutostart, true);
  });

  it("resolves external vs managed client targets without requiring Telegram API env in external mode", () => {
    const extEnv = resolveClientTarget({
      TG_SOCKET_PATH: "/tmp/app.sock",
      TG_DAEMON_TOKEN: "secret",
    });
    assert.equal(extEnv.mode, "external");
    if (extEnv.mode === "external") {
      assert.equal(extEnv.socketPath, "/tmp/app.sock");
      assert.equal(extEnv.token, "secret");
    }

    const extTokenless = resolveClientTarget({
      TG_EXTERNAL_DAEMON: "1",
      TG_SOCKET_PATH: "/tmp/open.sock",
    });
    assert.equal(extTokenless.mode, "external");
    if (extTokenless.mode === "external") {
      assert.equal(extTokenless.token, "");
    }

    assert.throws(
      () => resolveClientTarget({ TG_EXTERNAL_DAEMON: "true" }),
      (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.USAGE,
    );

    const managedNoAuto = resolveClientTarget(
      { TELEGRAM_API_ID: "123", TELEGRAM_API_HASH: "abc" },
      { noAutostart: true },
    );
    assert.equal(managedNoAuto.mode, "managed");
    if (managedNoAuto.mode === "managed") {
      assert.equal(managedNoAuto.noAutostart, true);
    }
  });

  it("connects CLI directly to an external embedded server without state file, credentials, or autospawn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-ext-e2e-"));
    const socketPath = makeSocketPath(dir);
    const token = "ext-token-value";
    const stateDir = join(dir, "should-not-exist");

    const dispatcher = createTgRpcHandler({
      service: createExternalService(),
      token,
      allowShutdown: false,
      getStatusMetadata: () => ({ pid: process.pid, socketPath }),
    });
    const server = createServer();
    const attached = attachToServer(server, dispatcher);

    // Strip Telegram credentials to prove external mode never needs them.
    const strippedKeys = new Set([
      "TELEGRAM_API_ID",
      "TELEGRAM_API_HASH",
      "TELEGRAM_SESSION_PATH",
      "TG_SOCKET_PATH",
      "TG_DAEMON_TOKEN",
      "TG_EXTERNAL_DAEMON",
    ]);
    const cleanBaseEnv: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !strippedKeys.has(key))),
      TG_STATE_DIR: stateDir,
    };

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });

      // 1. Env-based external attach (TG_SOCKET_PATH + TG_DAEMON_TOKEN)
      const res1 = await runCliProc(["list-chats", "--json"], {
        ...cleanBaseEnv,
        TG_SOCKET_PATH: socketPath,
        TG_DAEMON_TOKEN: token,
      });
      assert.equal(res1.code, ExitCode.OK, res1.stderr);
      assert.equal(JSON.parse(res1.stdout).chats[0].username, "external_host");

      // 2. CLI flag attach (--socket + --token)
      const res2 = await runCliProc(
        ["--socket", socketPath, "--token", token, "send", "me", "hi external", "--json"],
        cleanBaseEnv,
      );
      assert.equal(res2.code, ExitCode.OK, res2.stderr);
      assert.equal(JSON.parse(res2.stdout).messageId, 55);

      // 3. Bad token fails cleanly with ExitCode.DAEMON (no autospawn)
      const badTok = await runCliProc(
        ["--socket", socketPath, "--token", "wrong-token", "status", "--json"],
        cleanBaseEnv,
      );
      assert.equal(badTok.code, ExitCode.DAEMON);
      assert.equal(JSON.parse(badTok.stderr).error.code, "UNAUTHORIZED_IPC");

      // 4. `tg daemon stop` respects allowShutdown: false
      const stopDenied = await runCliProc(["daemon", "stop", "--json"], {
        ...cleanBaseEnv,
        TG_SOCKET_PATH: socketPath,
        TG_DAEMON_TOKEN: token,
      });
      assert.equal(stopDenied.code, ExitCode.DAEMON);
      assert.equal(JSON.parse(stopDenied.stderr).error.code, "DAEMON_ERROR");

      // 5. `tg daemon start` rejected cleanly in external mode
      const startDenied = await runCliProc(["daemon", "start", "--json"], {
        ...cleanBaseEnv,
        TG_SOCKET_PATH: socketPath,
        TG_DAEMON_TOKEN: token,
      });
      assert.equal(startDenied.code, ExitCode.USAGE);

      // 6. Unreachable external socket fails cleanly without spawning a daemon or creating stateDir
      const deadSocket = makeSocketPath(dir);
      const dead = await runCliProc(["status", "--json"], {
        ...cleanBaseEnv,
        TG_SOCKET_PATH: deadSocket,
        TG_DAEMON_TOKEN: token,
      });
      assert.equal(dead.code, ExitCode.DAEMON);
      assert.equal(JSON.parse(dead.stderr).error.code, "DAEMON_ERROR");

      // 7. `tg daemon status` on unreachable external socket reports running: false (exit 0)
      const deadPeek = await runCliProc(["daemon", "status", "--json"], {
        ...cleanBaseEnv,
        TG_SOCKET_PATH: deadSocket,
        TG_DAEMON_TOKEN: token,
      });
      assert.equal(deadPeek.code, ExitCode.OK);
      assert.equal(JSON.parse(deadPeek.stdout).running, false);

      // 8. Managed mode with --no-autostart fails without spawning
      const noAuto = await runCliProc(["--no-autostart", "status", "--json"], {
        ...cleanBaseEnv,
        TELEGRAM_API_ID: "123456",
        TELEGRAM_API_HASH: "0123456789abcdef0123456789abcdef",
        TELEGRAM_SESSION_PATH: join(dir, "session"),
      });
      assert.equal(noAuto.code, ExitCode.DAEMON);
      assert.equal(JSON.parse(noAuto.stderr).error.code, "DAEMON_ERROR");

      // Verify no managed daemon state dir was created during any attach-only call!
      await assert.rejects(() => stat(stateDir));
    } finally {
      attached.detach();
      attached.closeConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("supports tokenless external daemon with TG_EXTERNAL_DAEMON=1", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-ext-notoken-"));
    const socketPath = makeSocketPath(dir);
    const dispatcher = createTgRpcHandler({
      service: createExternalService(),
      allowShutdown: false,
    });
    const server = createServer();
    const attached = attachToServer(server, dispatcher);

    const strippedKeys = new Set([
      "TELEGRAM_API_ID",
      "TELEGRAM_API_HASH",
      "TELEGRAM_SESSION_PATH",
      "TG_DAEMON_TOKEN",
    ]);
    const cleanEnv: NodeJS.ProcessEnv = {
      ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !strippedKeys.has(key))),
      TG_EXTERNAL_DAEMON: "1",
      TG_SOCKET_PATH: socketPath,
    };

    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socketPath, resolve);
      });

      const res = await runCliProc(["status", "--json"], cleanEnv);
      assert.equal(res.code, ExitCode.OK, res.stderr);
      assert.equal(JSON.parse(res.stdout).user.username, "external_host");
    } finally {
      attached.detach();
      attached.closeConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("subpath isolation (zero GramJS in thin entrypoints)", () => {
  async function collectRuntimeSpecifiers(entryTsFile: string): Promise<Set<string>> {
    const visited = new Set<string>();
    const externalSpecifiers = new Set<string>();

    async function walk(filePath: string): Promise<void> {
      const normalized = resolve(filePath);
      if (visited.has(normalized)) return;
      visited.add(normalized);

      const source = await readFile(normalized, "utf8");
      // Match static value imports/exports (ignore `import type` and `export type`).
      const importRe = /^\s*(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+["']([^"']+)["']/gm;
      for (const match of source.matchAll(importRe)) {
        const spec = match[1];
        if (!spec) continue;
        if (spec.startsWith(".")) {
          const targetTs = resolve(dirname(normalized), spec.replace(/\.js$/, ".ts"));
          await walk(targetTs);
        } else {
          externalSpecifiers.add(spec);
        }
      }
    }

    await walk(entryTsFile);
    return externalSpecifiers;
  }

  it("ensures tg-cli/client, tg-cli/server, and tg-cli/protocol have zero GramJS imports", async () => {
    for (const entry of ["src/client.ts", "src/server.ts", "src/protocol.ts", "src/cli.ts"]) {
      const deps = await collectRuntimeSpecifiers(resolve(entry));
      for (const dep of deps) {
        assert.ok(
          dep !== "telegram" && !dep.startsWith("telegram/") && dep !== "big-integer",
          `Unexpected heavy runtime dependency "${dep}" reachable from ${entry}`,
        );
      }
    }
  });

  it("resolves built subpath exports cleanly in a fresh Node process without loading GramJS", async () => {
    const distClient = resolve("dist/client.js");
    try {
      await stat(distClient);
    } catch {
      return; // Skip only if dist/ has not been built yet.
    }

    const script = `
      const client = await import("tg-cli/client");
      const server = await import("tg-cli/server");
      const protocol = await import("tg-cli/protocol");
      const ok =
        typeof client.createTgClient === "function" &&
        typeof client.invokeDaemon === "function" &&
        typeof client.sendIpcRequest === "function" &&
        typeof server.DaemonServer === "function" &&
        typeof server.createTgRpcHandler === "function" &&
        typeof server.handleNdjsonStream === "function" &&
        typeof server.attachToServer === "function" &&
        protocol.PROTOCOL_VERSION === 1 &&
        Array.isArray(protocol.RPC_METHODS);
      if (!ok) process.exit(2);
      process.stdout.write("OK");
    `;

    const result = await new Promise<{ code: number; stdout: string; stderr: string }>(
      (resolvePromise, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        child.stdout.on("data", (d) => {
          stdout += d;
        });
        child.stderr.on("data", (d) => {
          stderr += d;
        });
        child.on("error", reject);
        child.on("close", (code) => resolvePromise({ code: code ?? -1, stdout, stderr }));
      },
    );

    assert.equal(result.code, 0, result.stderr);
    assert.equal(result.stdout, "OK");
    // Ensure GramJS (which triggers Node localStorage ExperimentalWarning or loads telegram) was not pulled in.
    assert.equal(result.stderr.includes("localStorage"), false, result.stderr);
  });
});
