import { spawn } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { RuntimeConfig } from "./config.js";
import { AppError, ExitCode, sanitizeErrorMessage } from "./errors.js";
import {
  ensurePrivateDir,
  isNamedPipe,
  isProcessAlive,
  readStateFile,
  removeFileQuietly,
  sendIpcRequest,
} from "./ipc.js";
import type { DaemonStateFile, RpcMethod, RpcMethodMap, StatusResult } from "./protocol.js";
import { VERSION } from "./version.js";

const POLL_INTERVAL_MS = 25;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isDaemonConnectionFailure(err: unknown): boolean {
  if (!(err instanceof AppError)) {
    return false;
  }
  return err.code === "IPC_ERROR" || err.code === "UNAUTHORIZED_IPC";
}

async function readLastLogLine(logFilePath: string): Promise<string | null> {
  try {
    const content = await readFile(logFilePath, "utf8");
    const lines = content
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    const last = lines.at(-1);
    return last ? sanitizeErrorMessage(last) : null;
  } catch {
    return null;
  }
}

function resolveTsxImportUrl(): string {
  try {
    const req = createRequire(import.meta.url);
    return pathToFileURL(req.resolve("tsx")).href;
  } catch {
    return "tsx";
  }
}

function resolveDaemonCommand(): { command: string; args: string[] } {
  const override = process.env.TG_DAEMON_SCRIPT?.trim();
  if (override) {
    if (override.endsWith(".ts")) {
      return { command: process.execPath, args: ["--import", resolveTsxImportUrl(), override] };
    }
    return { command: process.execPath, args: [override] };
  }

  const selfPath = fileURLToPath(import.meta.url);
  if (selfPath.endsWith(".ts")) {
    const daemonTs = fileURLToPath(new URL("./daemon.ts", import.meta.url));
    return { command: process.execPath, args: ["--import", resolveTsxImportUrl(), daemonTs] };
  }

  const daemonJs = fileURLToPath(new URL("./daemon.js", import.meta.url));
  return { command: process.execPath, args: [daemonJs] };
}

async function acquireSpawnLock(lockFilePath: string, staleAfterMs: number): Promise<boolean> {
  await ensurePrivateDir(lockFilePath.replace(/[\\/][^\\/]+$/, ""));
  try {
    const handle = await open(lockFilePath, "wx", 0o600);
    await handle.writeFile(`${process.pid}\n`, "utf8");
    await handle.close();
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EEXIST") {
      throw err;
    }

    // Check if the lock is stale (process dead or older than staleAfterMs).
    try {
      const s = await stat(lockFilePath);
      const rawPid = (await readFile(lockFilePath, "utf8")).trim();
      const holderPid = Number(rawPid);
      const holderDead = Number.isInteger(holderPid) && holderPid > 0 && !isProcessAlive(holderPid);
      const tooOld = Date.now() - s.mtimeMs > staleAfterMs;
      if (holderDead || tooOld) {
        await removeFileQuietly(lockFilePath);
        return acquireSpawnLock(lockFilePath, staleAfterMs);
      }
    } catch {
      // Lock disappeared while inspecting; caller will retry.
    }
    return false;
  }
}

async function waitForDaemonReady(
  config: RuntimeConfig,
  previousStartedAt: number,
  spawnedPid?: number,
): Promise<DaemonStateFile> {
  const deadline = Date.now() + config.connectTimeoutMs;

  while (Date.now() < deadline) {
    const state = await readStateFile(config.paths.stateFilePath);
    if (
      state &&
      state.startedAt > previousStartedAt &&
      isProcessAlive(state.pid) &&
      (spawnedPid === undefined || state.pid === spawnedPid || state.startedAt > previousStartedAt)
    ) {
      return state;
    }

    if (spawnedPid !== undefined && !isProcessAlive(spawnedPid)) {
      // Check one final time in case another daemon won the race.
      const raced = await readStateFile(config.paths.stateFilePath);
      if (raced && isProcessAlive(raced.pid)) {
        return raced;
      }
      const lastLog = await readLastLogLine(config.paths.logFilePath);
      throw new AppError(
        "DAEMON_ERROR",
        lastLog
          ? `Telegram daemon exited prematurely: ${lastLog}`
          : "Telegram daemon exited prematurely during startup.",
        ExitCode.DAEMON,
      );
    }

    await sleep(POLL_INTERVAL_MS);
  }

  const lastLog = await readLastLogLine(config.paths.logFilePath);
  throw new AppError(
    "DAEMON_ERROR",
    lastLog
      ? `Timed out waiting for daemon after ${config.connectTimeoutMs}ms: ${lastLog}`
      : `Timed out waiting for daemon to start after ${config.connectTimeoutMs}ms.`,
    ExitCode.DAEMON,
  );
}

export async function ensureDaemonRunning(config: RuntimeConfig): Promise<DaemonStateFile> {
  const existing = await readStateFile(config.paths.stateFilePath);
  if (existing && isProcessAlive(existing.pid)) {
    return existing;
  }

  const deadline = Date.now() + config.connectTimeoutMs;
  while (Date.now() < deadline) {
    const locked = await acquireSpawnLock(config.paths.lockFilePath, config.connectTimeoutMs);
    if (!locked) {
      await sleep(POLL_INTERVAL_MS);
      const ready = await readStateFile(config.paths.stateFilePath);
      if (ready && isProcessAlive(ready.pid)) {
        return ready;
      }
      continue;
    }

    try {
      // Re-check inside lock in case another caller just finished spawning.
      const recheck = await readStateFile(config.paths.stateFilePath);
      if (recheck && isProcessAlive(recheck.pid)) {
        return recheck;
      }

      const previousStartedAt = recheck?.startedAt ?? 0;

      // Clean up dead state/socket before spawning.
      await removeFileQuietly(config.paths.stateFilePath);
      if (!isNamedPipe(config.paths.socketPath)) {
        await removeFileQuietly(config.paths.socketPath);
      }

      const { command, args } = resolveDaemonCommand();
      const child = spawn(command, args, {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();

      return await waitForDaemonReady(config, previousStartedAt, child.pid);
    } finally {
      await removeFileQuietly(config.paths.lockFilePath);
    }
  }

  throw new AppError(
    "DAEMON_ERROR",
    `Timed out acquiring daemon startup lock after ${config.connectTimeoutMs}ms.`,
    ExitCode.DAEMON,
  );
}

export async function invokeDaemon<M extends RpcMethod>(
  config: RuntimeConfig,
  method: M,
  params: RpcMethodMap[M]["params"],
): Promise<RpcMethodMap[M]["result"]> {
  // Fast path: reuse existing daemon immediately.
  const existing = await readStateFile(config.paths.stateFilePath);
  if (existing && isProcessAlive(existing.pid)) {
    try {
      return await sendIpcRequest(
        existing.socketPath,
        existing.token,
        method,
        params,
        config.requestTimeoutMs,
      );
    } catch (err) {
      if (!isDaemonConnectionFailure(err)) {
        throw err;
      }
      // Existing daemon died or became unreachable; clean up stale state and auto-start below.
      if (!isProcessAlive(existing.pid)) {
        await removeFileQuietly(config.paths.stateFilePath);
      }
    }
  }

  // Cold path: auto-start daemon and invoke.
  const started = await ensureDaemonRunning(config);
  return sendIpcRequest(started.socketPath, started.token, method, params, config.requestTimeoutMs);
}

export async function peekDaemonStatus(config: RuntimeConfig): Promise<StatusResult> {
  const notRunning: StatusResult = {
    running: false,
    connected: false,
    pid: null,
    version: VERSION,
    uptimeMs: null,
    idleTimeoutMs: config.idleTimeoutMs,
    idleRemainingMs: null,
    socketPath: config.paths.socketPath,
    sessionPath: config.auth.sessionPath,
    user: null,
  };

  const state = await readStateFile(config.paths.stateFilePath);
  if (!state || !isProcessAlive(state.pid)) {
    return notRunning;
  }

  try {
    return await sendIpcRequest(state.socketPath, state.token, "status", { check: false }, 5000);
  } catch {
    return notRunning;
  }
}

export async function stopDaemon(
  config: RuntimeConfig,
): Promise<{ stopped: boolean; pid: number | null }> {
  const state = await readStateFile(config.paths.stateFilePath);
  if (!state) {
    return { stopped: false, pid: null };
  }

  if (!isProcessAlive(state.pid)) {
    await removeFileQuietly(config.paths.stateFilePath);
    if (!isNamedPipe(state.socketPath)) {
      await removeFileQuietly(state.socketPath);
    }
    return { stopped: false, pid: null };
  }

  try {
    await sendIpcRequest(state.socketPath, state.token, "shutdown", {}, 5000);
  } catch {
    // Fall back to SIGTERM if IPC is unresponsive.
    try {
      process.kill(state.pid, "SIGTERM");
    } catch {
      // Already exited.
    }
  }

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isProcessAlive(state.pid)) {
    await sleep(25);
  }

  if (!isProcessAlive(state.pid)) {
    await removeFileQuietly(config.paths.stateFilePath);
    if (!isNamedPipe(state.socketPath)) {
      await removeFileQuietly(state.socketPath);
    }
  }

  return { stopped: true, pid: state.pid };
}
