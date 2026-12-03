import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { pathToFileURL } from "node:url";
import { ExitCode } from "../src/errors.js";
import { isProcessAlive } from "../src/ipc.js";

const CLI_ENTRY = resolve("src/cli.ts");
const MOCK_DAEMON = resolve("test/fixtures/mock-daemon.ts");
const TSX_IMPORT = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

function runCliProc(
  args: string[],
  env: NodeJS.ProcessEnv,
  options: { cwd?: string; stdin?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, ["--import", TSX_IMPORT, CLI_ENTRY, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...env },
      stdio: ["pipe", "pipe", "pipe"],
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
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin);
    }
    child.stdin.end();
  });
}

describe("CLI end-to-end with auto-starting background daemon", () => {
  it("auto-starts daemon, reuses warm daemon across all commands, handles errors, and stops cleanly", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-cli-e2e-"));
    const env: NodeJS.ProcessEnv = {
      TELEGRAM_API_ID: "123456",
      TELEGRAM_API_HASH: "abcdef1234567890abcdef1234567890",
      TELEGRAM_SESSION_PATH: join(dir, "session"),
      TG_STATE_DIR: join(dir, "state"),
      TG_DAEMON_SCRIPT: MOCK_DAEMON,
      TG_IDLE_TIMEOUT_MS: "30000",
    };

    try {
      // 1. Peek before start: daemon is not running and does not auto-start.
      const before = await runCliProc(["daemon", "status", "--json"], env);
      assert.equal(before.code, ExitCode.OK);
      const beforeJson = JSON.parse(before.stdout);
      assert.equal(beforeJson.running, false);

      // 2. Cold call auto-starts daemon.
      const cold = await runCliProc(["status", "--json"], env);
      assert.equal(cold.code, ExitCode.OK, cold.stderr);
      const coldJson = JSON.parse(cold.stdout);
      assert.equal(coldJson.running, true);
      assert.equal(coldJson.connected, true);
      assert.equal(coldJson.user.username, "mockuser");
      const daemonPid = coldJson.pid;
      assert.equal(typeof daemonPid, "number");

      // 3. Warm calls reuse the exact same daemon process!
      const statusWarm = await runCliProc(["status", "--json"], env);
      assert.equal(statusWarm.code, ExitCode.OK);
      assert.equal(JSON.parse(statusWarm.stdout).pid, daemonPid);

      const chats = await runCliProc(["list-chats", "--query", "Release", "--json"], env);
      assert.equal(chats.code, ExitCode.OK);
      const chatsJson = JSON.parse(chats.stdout);
      assert.equal(chatsJson.count, 1);
      assert.equal(chatsJson.chats[0].id, "-1001234567890");

      const readNeg = await runCliProc(["read", "-1001234567890", "--json"], env);
      assert.equal(readNeg.code, ExitCode.OK);
      assert.equal(JSON.parse(readNeg.stdout).chat.id, "-1001234567890");

      const search = await runCliProc(["search", "deploy", "--json"], env);
      assert.equal(search.code, ExitCode.OK);
      assert.equal(JSON.parse(search.stdout).messages[0].text, "matched: deploy");

      // 4. Send via stdin
      const sendStdin = await runCliProc(["send", "me", "-", "--json"], env, {
        stdin: "line1\nline2\n",
      });
      assert.equal(sendStdin.code, ExitCode.OK);
      assert.equal(JSON.parse(sendStdin.stdout).text, "line1\nline2");

      // 5. Send-file with relative path resolved from CLI cwd
      const uploadFile = join(dir, "note.txt");
      await writeFile(uploadFile, "hello attachment", "utf8");
      const sendFile = await runCliProc(
        ["send-file", "me", "note.txt", "--caption", "test cap", "--json"],
        env,
        { cwd: dir },
      );
      assert.equal(sendFile.code, ExitCode.OK);
      assert.equal(JSON.parse(sendFile.stdout).fileName, "note.txt");

      // 6. Download to output directory
      const dlDir = join(dir, "downloads");
      const { mkdir } = await import("node:fs/promises");
      await mkdir(dlDir, { recursive: true });
      const dl = await runCliProc(["download", "me", "42", "-o", dlDir, "--json"], env);
      assert.equal(dl.code, ExitCode.OK);
      const dlJson = JSON.parse(dl.stdout);
      assert.equal(await readFile(dlJson.path, "utf8"), "downloaded-content");

      // 7. Structured error codes and JSON error stderr
      const notFound = await runCliProc(["read", "does-not-exist", "--json"], env);
      assert.equal(notFound.code, ExitCode.NOT_FOUND);
      const nfErr = JSON.parse(notFound.stderr);
      assert.equal(nfErr.ok, false);
      assert.equal(nfErr.error.code, "NOT_FOUND");

      const rateLimited = await runCliProc(["read", "rate-limited", "--json"], env);
      assert.equal(rateLimited.code, ExitCode.RATE_LIMIT);
      assert.equal(JSON.parse(rateLimited.stderr).error.details.retryAfterSeconds, 12);

      const usage = await runCliProc(["download", "me", "bad-id", "--json"], env);
      assert.equal(usage.code, ExitCode.USAGE);

      // 8. Stop daemon cleanly
      const stop = await runCliProc(["daemon", "stop", "--json"], env);
      assert.equal(stop.code, ExitCode.OK);
      assert.equal(JSON.parse(stop.stdout).stopped, true);

      const afterStop = await runCliProc(["daemon", "status", "--json"], env);
      assert.equal(JSON.parse(afterStop.stdout).running, false);
    } finally {
      await runCliProc(["daemon", "stop"], env).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("auto-exits spawned background daemon after idle timeout", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-cli-e2e-idle-"));
    const env: NodeJS.ProcessEnv = {
      TELEGRAM_API_ID: "123456",
      TELEGRAM_API_HASH: "abcdef1234567890abcdef1234567890",
      TELEGRAM_SESSION_PATH: join(dir, "session"),
      TG_STATE_DIR: join(dir, "state"),
      TG_DAEMON_SCRIPT: MOCK_DAEMON,
      TG_IDLE_TIMEOUT_MS: "500",
    };

    try {
      const res = await runCliProc(["status", "--json"], env);
      assert.equal(res.code, ExitCode.OK, res.stderr);
      const started = JSON.parse(res.stdout) as { running: boolean; pid: number };
      assert.equal(started.running, true);

      // Poll PID liveness without sending IPC traffic (which would reset the idle timer).
      const deadline = Date.now() + 4000;
      while (Date.now() < deadline && isProcessAlive(started.pid)) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(isProcessAlive(started.pid), false);

      const after = await runCliProc(["daemon", "status", "--json"], env);
      assert.equal(after.code, ExitCode.OK);
      assert.equal(JSON.parse(after.stdout).running, false);
    } finally {
      await runCliProc(["daemon", "stop"], env).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("coalesces concurrent cold starts into a single daemon instance", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tg-cli-e2e-race-"));
    const env: NodeJS.ProcessEnv = {
      TELEGRAM_API_ID: "123456",
      TELEGRAM_API_HASH: "abcdef1234567890abcdef1234567890",
      TELEGRAM_SESSION_PATH: join(dir, "session"),
      TG_STATE_DIR: join(dir, "state"),
      TG_DAEMON_SCRIPT: MOCK_DAEMON,
      TG_IDLE_TIMEOUT_MS: "30000",
    };

    try {
      const results = await Promise.all([
        runCliProc(["status", "--json"], env),
        runCliProc(["status", "--json"], env),
        runCliProc(["status", "--json"], env),
      ]);

      for (const r of results) {
        assert.equal(r.code, ExitCode.OK, r.stderr);
      }

      const pids = new Set(results.map((r) => JSON.parse(r.stdout).pid));
      assert.equal(
        pids.size,
        1,
        `Expected all concurrent calls to share 1 daemon PID, got ${[...pids].join(", ")}`,
      );
    } finally {
      await runCliProc(["daemon", "stop"], env).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });
});
