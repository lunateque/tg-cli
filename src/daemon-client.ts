import { spawn } from "node:child_process";
import { open, readFile, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  type ClientConnectionTarget,
  type ClientTargetOptions,
  DEFAULT_REQUEST_TIMEOUT_MS,
  type RuntimeConfig,
  resolveClientTarget,
} from "./config.js";
import { AppError, ExitCode, sanitizeErrorMessage } from "./errors.js";
import {
  ensurePrivateDir,
  isNamedPipe,
  isProcessAlive,
  readStateFile,
  removeFileQuietly,
  sendIpcRequest,
} from "./ipc.js";
import type {
  DaemonStateFile,
  DownloadParams,
  DownloadResult,
  ListChatsParams,
  ListChatsResult,
  ReadParams,
  ReadResult,
  RpcMethod,
  RpcMethodMap,
  SearchParams,
  SearchResult,
  SendFileParams,
  SendFileResult,
  SendParams,
  SendResult,
  ShutdownResult,
  StatusParams,
  StatusResult,
} from "./protocol.js";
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

function formatExternalConnectionError(socketPath: string, err: unknown): never {
  if (err instanceof AppError && err.code === "IPC_ERROR") {
    const errno = typeof err.details?.errno === "string" ? ` (${err.details.errno})` : "";
    throw new AppError(
      "DAEMON_ERROR",
      `External daemon is not reachable at ${socketPath}${errno}. Start the external daemon or check --socket / TG_SOCKET_PATH.`,
      ExitCode.DAEMON,
      err.details,
    );
  }
  throw err;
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

export async function invokeTarget<M extends RpcMethod>(
  target: ClientConnectionTarget,
  method: M,
  params: RpcMethodMap[M]["params"],
): Promise<RpcMethodMap[M]["result"]> {
  if (target.mode === "external") {
    try {
      return await sendIpcRequest(
        target.socketPath,
        target.token,
        method,
        params,
        target.requestTimeoutMs,
      );
    } catch (err) {
      formatExternalConnectionError(target.socketPath, err);
    }
  }

  if (target.noAutostart) {
    const existing = await readStateFile(target.config.paths.stateFilePath);
    if (!existing || !isProcessAlive(existing.pid)) {
      throw new AppError(
        "DAEMON_ERROR",
        "Telegram daemon is not running (auto-start disabled via --no-autostart). Start it with `tg daemon start`.",
        ExitCode.DAEMON,
      );
    }
    try {
      return await sendIpcRequest(
        existing.socketPath,
        existing.token,
        method,
        params,
        target.config.requestTimeoutMs,
      );
    } catch (err) {
      if (err instanceof AppError && err.code === "IPC_ERROR") {
        throw new AppError(
          "DAEMON_ERROR",
          `Telegram daemon is not reachable (auto-start disabled via --no-autostart): ${err.message}`,
          ExitCode.DAEMON,
          err.details,
        );
      }
      throw err;
    }
  }

  return invokeDaemon(target.config, method, params);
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

export async function peekTargetStatus(target: ClientConnectionTarget): Promise<StatusResult> {
  if (target.mode === "external") {
    const notRunning: StatusResult = {
      running: false,
      connected: false,
      pid: null,
      version: VERSION,
      uptimeMs: null,
      idleTimeoutMs: 0,
      idleRemainingMs: null,
      socketPath: target.socketPath,
      sessionPath: "",
      user: null,
    };

    try {
      return await sendIpcRequest(
        target.socketPath,
        target.token,
        "status",
        { check: false },
        Math.min(target.requestTimeoutMs, 5000),
      );
    } catch (err) {
      if (err instanceof AppError && err.code === "UNAUTHORIZED_IPC") {
        throw err;
      }
      return notRunning;
    }
  }

  return peekDaemonStatus(target.config);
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

export async function stopTargetDaemon(
  target: ClientConnectionTarget,
): Promise<{ stopped: boolean; pid: number | null }> {
  if (target.mode === "external") {
    const res = await invokeTarget(target, "shutdown", {});
    return { stopped: res.stopped, pid: res.pid };
  }
  return stopDaemon(target.config);
}

export interface CreateTgClientOptions extends ClientTargetOptions {
  /** Direct external daemon socket/pipe path (shorthand for `socket`). */
  socketPath?: string;
  requestTimeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  target?: ClientConnectionTarget;
}

export interface TgClient {
  readonly target: ClientConnectionTarget;
  call<M extends RpcMethod>(
    method: M,
    params: RpcMethodMap[M]["params"],
  ): Promise<RpcMethodMap[M]["result"]>;
  status(params?: StatusParams): Promise<StatusResult>;
  listChats(params?: ListChatsParams): Promise<ListChatsResult>;
  read(params: ReadParams): Promise<ReadResult>;
  search(params: SearchParams): Promise<SearchResult>;
  send(params: SendParams): Promise<SendResult>;
  sendFile(params: SendFileParams): Promise<SendFileResult>;
  download(params: DownloadParams): Promise<DownloadResult>;
  shutdown(): Promise<ShutdownResult>;
}

export function createTgClient(options: CreateTgClientOptions = {}): TgClient {
  const target: ClientConnectionTarget =
    options.target ??
    (options.socketPath
      ? {
          mode: "external",
          socketPath: options.socketPath,
          token: options.token ?? "",
          requestTimeoutMs: options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
        }
      : resolveClientTarget(options.env ?? process.env, {
          socket: options.socket,
          token: options.token,
          noAutostart: options.noAutostart,
        }));

  const call = <M extends RpcMethod>(
    method: M,
    params: RpcMethodMap[M]["params"],
  ): Promise<RpcMethodMap[M]["result"]> => invokeTarget(target, method, params);

  return {
    target,
    call,
    status: (params = {}) => call("status", params),
    listChats: (params = {}) => call("list-chats", params),
    read: (params) => call("read", params),
    search: (params) => call("search", params),
    send: (params) => call("send", params),
    sendFile: (params) => call("send-file", params),
    download: (params) => call("download", params),
    shutdown: () => call("shutdown", {}),
  };
}
