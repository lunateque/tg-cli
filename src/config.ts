import { createHash } from "node:crypto";
import { homedir, tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { AppError, ExitCode } from "./errors.js";

export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
export const DEFAULT_CONNECT_TIMEOUT_MS = 20_000;
export const DEFAULT_REQUEST_TIMEOUT_MS = 120_000;

export interface TelegramAuthConfig {
  apiId: number;
  apiHash: string;
  sessionPath: string;
  useWss: boolean;
  logLevel: "none" | "error" | "warn" | "info" | "debug";
}

export interface DaemonRuntimePaths {
  scopeId: string;
  stateDir: string;
  socketPath: string;
  stateFilePath: string;
  lockFilePath: string;
  logFilePath: string;
}

export interface RuntimeConfig {
  auth: TelegramAuthConfig;
  paths: DaemonRuntimePaths;
  idleTimeoutMs: number;
  connectTimeoutMs: number;
  requestTimeoutMs: number;
}

export interface ClientTargetOptions {
  socket?: string;
  token?: string;
  noAutostart?: boolean;
}

export type ClientConnectionTarget =
  | {
      mode: "external";
      socketPath: string;
      token: string;
      requestTimeoutMs: number;
    }
  | {
      mode: "managed";
      config: RuntimeConfig;
      noAutostart: boolean;
    };

export function expandHome(filePath: string, home: string = homedir()): string {
  if (filePath === "~") {
    return home;
  }
  if (filePath.startsWith("~/") || filePath.startsWith("~\\")) {
    return join(home, filePath.slice(2));
  }
  return filePath;
}

export function resolveSessionPath(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.TELEGRAM_SESSION_PATH?.trim();
  if (raw) {
    return resolve(expandHome(raw));
  }
  return resolve(join(homedir(), ".tg", "session"));
}

export function parsePositiveInt(
  raw: string | undefined,
  fallback: number,
  name: string,
  min = 1,
): number {
  if (raw === undefined || raw.trim() === "") {
    return fallback;
  }
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) {
    throw new AppError(
      "CONFIG_ERROR",
      `Environment variable ${name} must be an integer >= ${min}.`,
      ExitCode.USAGE,
    );
  }
  return value;
}

export function loadAuthConfig(env: NodeJS.ProcessEnv = process.env): TelegramAuthConfig {
  const rawApiId = env.TELEGRAM_API_ID?.trim();
  const apiHash = env.TELEGRAM_API_HASH?.trim();

  if (!rawApiId) {
    throw new AppError(
      "CONFIG_ERROR",
      "Missing TELEGRAM_API_ID environment variable. Get API credentials at https://my.telegram.org.",
      ExitCode.USAGE,
    );
  }

  const apiId = Number(rawApiId);
  if (!Number.isInteger(apiId) || apiId <= 0) {
    throw new AppError(
      "CONFIG_ERROR",
      "Invalid TELEGRAM_API_ID environment variable: must be a positive integer.",
      ExitCode.USAGE,
    );
  }

  if (!apiHash) {
    throw new AppError(
      "CONFIG_ERROR",
      "Missing TELEGRAM_API_HASH environment variable. Get API credentials at https://my.telegram.org.",
      ExitCode.USAGE,
    );
  }

  const rawLogLevel = (env.TELEGRAM_LOG_LEVEL ?? "none").toLowerCase();
  const validLevels = new Set(["none", "error", "warn", "info", "debug"]);
  const logLevel = validLevels.has(rawLogLevel)
    ? (rawLogLevel as TelegramAuthConfig["logLevel"])
    : "none";

  return {
    apiId,
    apiHash,
    sessionPath: resolveSessionPath(env),
    useWss: env.TELEGRAM_USE_WSS === "true" || env.TELEGRAM_USE_WSS === "1",
    logLevel,
  };
}

export function resolveStateDir(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.TG_STATE_DIR?.trim();
  if (override) {
    return resolve(expandHome(override));
  }

  if (platform === "win32") {
    const base = env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    return join(base, "tg-cli", "run");
  }

  const xdgRuntime = env.XDG_RUNTIME_DIR?.trim();
  if (xdgRuntime) {
    return join(xdgRuntime, "tg-cli");
  }

  const uid = safeUid();
  return join(tmpdir(), `tg-cli-${uid}`);
}

function safeUsername(): string {
  try {
    return userInfo().username || "user";
  } catch {
    return "user";
  }
}

function safeUid(): string {
  try {
    const info = userInfo();
    return info.uid >= 0 ? String(info.uid) : info.username || "user";
  } catch {
    return "user";
  }
}

export function computeScopeId(apiId: number, sessionPath: string): string {
  const normalizedPath = process.platform === "win32" ? sessionPath.toLowerCase() : sessionPath;
  return createHash("sha256")
    .update(`${safeUsername()}:${apiId}:${normalizedPath}`)
    .digest("hex")
    .slice(0, 16);
}

export function resolveDaemonPaths(
  apiId: number,
  sessionPath: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): DaemonRuntimePaths {
  const scopeId = computeScopeId(apiId, sessionPath);
  const stateDir = resolveStateDir(env, platform);
  const explicitSocket = env.TG_SOCKET_PATH?.trim();

  let socketPath: string;
  if (explicitSocket) {
    socketPath = explicitSocket;
  } else if (platform === "win32") {
    socketPath = `\\\\.\\pipe\\tg-cli-${scopeId}`;
  } else {
    // Keep Unix socket path short (< 104 bytes on macOS / 108 on Linux)
    socketPath = join(stateDir, `${scopeId}.sock`);
  }

  return {
    scopeId,
    stateDir,
    socketPath,
    stateFilePath: join(stateDir, `${scopeId}.state.json`),
    lockFilePath: join(stateDir, `${scopeId}.lock`),
    logFilePath: join(stateDir, `${scopeId}.daemon.log`),
  };
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const auth = loadAuthConfig(env);
  const paths = resolveDaemonPaths(auth.apiId, auth.sessionPath, env);
  const idleTimeoutMs = parsePositiveInt(
    env.TG_IDLE_TIMEOUT_MS,
    DEFAULT_IDLE_TIMEOUT_MS,
    "TG_IDLE_TIMEOUT_MS",
    100,
  );
  const connectTimeoutMs = parsePositiveInt(
    env.TG_CONNECT_TIMEOUT_MS,
    DEFAULT_CONNECT_TIMEOUT_MS,
    "TG_CONNECT_TIMEOUT_MS",
    500,
  );
  const requestTimeoutMs = parsePositiveInt(
    env.TG_REQUEST_TIMEOUT_MS,
    DEFAULT_REQUEST_TIMEOUT_MS,
    "TG_REQUEST_TIMEOUT_MS",
    1000,
  );

  return {
    auth,
    paths,
    idleTimeoutMs,
    connectTimeoutMs,
    requestTimeoutMs,
  };
}

export function resolveClientTarget(
  env: NodeJS.ProcessEnv = process.env,
  options: ClientTargetOptions = {},
): ClientConnectionTarget {
  const explicitSocket = options.socket?.trim();
  const explicitToken = options.token?.trim();
  const envToken = env.TG_DAEMON_TOKEN?.trim();
  const externalFlag = env.TG_EXTERNAL_DAEMON === "1" || env.TG_EXTERNAL_DAEMON === "true";

  const isExternal = Boolean(explicitSocket || explicitToken || envToken || externalFlag);
  if (isExternal) {
    const socketPath = explicitSocket || env.TG_SOCKET_PATH?.trim();
    if (!socketPath) {
      throw new AppError(
        "CONFIG_ERROR",
        "External daemon mode requires --socket or TG_SOCKET_PATH.",
        ExitCode.USAGE,
      );
    }
    const requestTimeoutMs = parsePositiveInt(
      env.TG_REQUEST_TIMEOUT_MS,
      DEFAULT_REQUEST_TIMEOUT_MS,
      "TG_REQUEST_TIMEOUT_MS",
      1000,
    );
    return {
      mode: "external",
      socketPath,
      token: explicitToken ?? envToken ?? "",
      requestTimeoutMs,
    };
  }

  return {
    mode: "managed",
    config: loadRuntimeConfig(env),
    noAutostart: Boolean(options.noAutostart),
  };
}
