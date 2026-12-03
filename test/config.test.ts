import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_IDLE_TIMEOUT_MS,
  computeScopeId,
  expandHome,
  loadAuthConfig,
  loadRuntimeConfig,
  resolveDaemonPaths,
} from "../src/config.js";
import { AppError, ExitCode } from "../src/errors.js";

describe("config", () => {
  it("expands leading tilde paths", () => {
    assert.equal(expandHome("~", "/home/alice"), "/home/alice");
    assert.ok(expandHome("~/sessions/tg", "/home/alice").endsWith("tg"));
    assert.equal(expandHome("/abs/path", "/home/alice"), "/abs/path");
  });

  it("validates required TELEGRAM_API_ID and TELEGRAM_API_HASH", () => {
    assert.throws(
      () => loadAuthConfig({}),
      (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.USAGE,
    );
    assert.throws(
      () => loadAuthConfig({ TELEGRAM_API_ID: "not-a-num", TELEGRAM_API_HASH: "abc" }),
      (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.USAGE,
    );
    assert.throws(
      () => loadAuthConfig({ TELEGRAM_API_ID: "12345" }),
      (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.USAGE,
    );

    const auth = loadAuthConfig({
      TELEGRAM_API_ID: "12345",
      TELEGRAM_API_HASH: "deadbeef",
      TELEGRAM_SESSION_PATH: "/tmp/test-session",
      TELEGRAM_USE_WSS: "true",
      TELEGRAM_LOG_LEVEL: "warn",
    });
    assert.equal(auth.apiId, 12345);
    assert.equal(auth.apiHash, "deadbeef");
    assert.equal(auth.useWss, true);
    assert.equal(auth.logLevel, "warn");
  });

  it("computes isolated IPC socket paths per account and platform", () => {
    const scopeA = computeScopeId(100, "/tmp/session-a");
    const scopeB = computeScopeId(100, "/tmp/session-b");
    const scopeC = computeScopeId(200, "/tmp/session-a");
    assert.notEqual(scopeA, scopeB);
    assert.notEqual(scopeA, scopeC);
    assert.equal(scopeA.length, 16);

    const winPaths = resolveDaemonPaths(
      100,
      "/tmp/session-a",
      { LOCALAPPDATA: "C:\\AppData" },
      "win32",
    );
    assert.ok(winPaths.socketPath.startsWith("\\\\.\\pipe\\tg-cli-"));

    const linuxPaths = resolveDaemonPaths(
      100,
      "/tmp/session-a",
      { XDG_RUNTIME_DIR: "/run/user/1000" },
      "linux",
    );
    assert.ok(linuxPaths.socketPath.endsWith(".sock"));
    assert.ok(linuxPaths.socketPath.includes("tg-cli"));

    const custom = resolveDaemonPaths(
      100,
      "/tmp/session-a",
      { TG_SOCKET_PATH: "/tmp/custom.sock", TG_STATE_DIR: "/tmp/custom-state" },
      "linux",
    );
    assert.equal(custom.socketPath, "/tmp/custom.sock");
  });

  it("loads runtime timeouts with defaults and validates overrides", () => {
    const cfg = loadRuntimeConfig({
      TELEGRAM_API_ID: "42",
      TELEGRAM_API_HASH: "hashvalue",
    });
    assert.equal(cfg.idleTimeoutMs, DEFAULT_IDLE_TIMEOUT_MS);

    assert.throws(
      () =>
        loadRuntimeConfig({
          TELEGRAM_API_ID: "42",
          TELEGRAM_API_HASH: "hashvalue",
          TG_IDLE_TIMEOUT_MS: "5",
        }),
      (err: unknown) => err instanceof AppError && err.exitCode === ExitCode.USAGE,
    );
  });
});
