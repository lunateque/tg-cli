import { chmod } from "node:fs/promises";
import { type Server, type Socket, createServer } from "node:net";
import { dirname } from "node:path";
import { AppError, ExitCode, normalizeError } from "./errors.js";
import {
  ensurePrivateDir,
  generateAuthToken,
  isNamedPipe,
  readNdjsonLines,
  removeFileQuietly,
  verifyAuthToken,
  writeStateFileAtomic,
} from "./ipc.js";
import type {
  DaemonStateFile,
  IpcRequest,
  IpcResponse,
  RpcMethod,
  RpcMethodMap,
  StatusResult,
} from "./protocol.js";
import type { ITelegramService } from "./telegram-service.js";
import { VERSION } from "./version.js";

export interface DaemonServerOptions {
  socketPath: string;
  stateFilePath: string;
  sessionPath: string;
  idleTimeoutMs: number;
  service: ITelegramService;
  token?: string;
  onShutdown?: (reason: "idle" | "rpc" | "signal" | "manual") => void;
}

export class DaemonServer {
  private readonly socketPath: string;
  private readonly stateFilePath: string;
  private readonly sessionPath: string;
  private readonly idleTimeoutMs: number;
  private readonly service: ITelegramService;
  private readonly token: string;
  private readonly onShutdown?: (reason: "idle" | "rpc" | "signal" | "manual") => void;

  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private startedAt = 0;
  private lastActivityAt = 0;
  private activeRequests = 0;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;

  constructor(options: DaemonServerOptions) {
    this.socketPath = options.socketPath;
    this.stateFilePath = options.stateFilePath;
    this.sessionPath = options.sessionPath;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.service = options.service;
    this.token = options.token ?? generateAuthToken();
    this.onShutdown = options.onShutdown;
  }

  get authToken(): string {
    return this.token;
  }

  get isRunning(): boolean {
    return this.server !== null && !this.stopping;
  }

  async start(): Promise<DaemonStateFile> {
    if (this.server) {
      throw new AppError("DAEMON_ERROR", "Daemon server is already running.", ExitCode.DAEMON);
    }

    await ensurePrivateDir(dirname(this.stateFilePath));
    if (!isNamedPipe(this.socketPath)) {
      await ensurePrivateDir(dirname(this.socketPath));
      await removeFileQuietly(this.socketPath);
    }

    const server = createServer((socket) => {
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this.socketPath);
    });

    if (!isNamedPipe(this.socketPath) && process.platform !== "win32") {
      try {
        await chmod(this.socketPath, 0o600);
      } catch {
        // Ignore chmod errors on unsupported filesystems.
      }
    }

    this.server = server;
    this.startedAt = Date.now();
    this.lastActivityAt = this.startedAt;

    const state: DaemonStateFile = {
      pid: process.pid,
      socketPath: this.socketPath,
      token: this.token,
      startedAt: this.startedAt,
      idleTimeoutMs: this.idleTimeoutMs,
      version: VERSION,
    };

    await writeStateFileAtomic(this.stateFilePath, state);
    this.armIdleTimer();
    return state;
  }

  async stop(reason: "idle" | "rpc" | "signal" | "manual" = "manual"): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    this.stopping = true;
    this.clearIdleTimer();

    this.stopPromise = (async () => {
      for (const socket of this.sockets) {
        socket.destroy();
      }
      this.sockets.clear();

      if (this.server) {
        const srv = this.server;
        this.server = null;
        await new Promise<void>((resolve) => {
          srv.close(() => resolve());
        });
      }

      await this.service.disconnect().catch(() => {});
      await removeFileQuietly(this.stateFilePath);
      if (!isNamedPipe(this.socketPath)) {
        await removeFileQuietly(this.socketPath);
      }
      this.onShutdown?.(reason);
    })();

    return this.stopPromise;
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private armIdleTimer(): void {
    this.clearIdleTimer();
    if (this.stopping || this.activeRequests > 0) {
      return;
    }
    const elapsed = Date.now() - this.lastActivityAt;
    const remaining = Math.max(0, this.idleTimeoutMs - elapsed);
    this.idleTimer = setTimeout(() => {
      if (this.activeRequests === 0 && !this.stopping) {
        void this.stop("idle");
      } else {
        this.armIdleTimer();
      }
    }, remaining);
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.on("close", () => {
      this.sockets.delete(socket);
    });
    socket.on("error", () => {
      this.sockets.delete(socket);
    });

    readNdjsonLines(
      socket,
      (line) => {
        void this.handleLine(socket, line);
      },
      () => {
        const err = new AppError(
          "IPC_ERROR",
          "Request exceeded maximum IPC message size.",
          ExitCode.DAEMON,
        );
        this.writeResponse(socket, { id: "unknown", ok: false, error: err.toJSON() });
        socket.end();
      },
    );
  }

  private writeResponse(socket: Socket, response: IpcResponse, afterWrite?: () => void): void {
    if (socket.destroyed || !socket.writable) {
      afterWrite?.();
      return;
    }
    socket.write(`${JSON.stringify(response)}\n`, "utf8", () => {
      afterWrite?.();
    });
  }

  private async handleLine(socket: Socket, line: string): Promise<void> {
    let parsed: Partial<IpcRequest>;
    try {
      parsed = JSON.parse(line) as Partial<IpcRequest>;
    } catch {
      const err = new AppError("IPC_ERROR", "Malformed JSON IPC request.", ExitCode.DAEMON);
      this.writeResponse(socket, { id: "unknown", ok: false, error: err.toJSON() });
      return;
    }

    const requestId = typeof parsed.id === "string" ? parsed.id : "unknown";

    if (!verifyAuthToken(parsed.token, this.token)) {
      const err = new AppError(
        "UNAUTHORIZED_IPC",
        "Invalid daemon IPC auth token.",
        ExitCode.DAEMON,
      );
      this.writeResponse(socket, { id: requestId, ok: false, error: err.toJSON() });
      socket.end();
      return;
    }

    if (typeof parsed.method !== "string") {
      const err = new AppError("USAGE_ERROR", "Missing RPC method.", ExitCode.USAGE);
      this.writeResponse(socket, { id: requestId, ok: false, error: err.toJSON() });
      return;
    }

    const method = parsed.method as RpcMethod;
    const params = (parsed.params ?? {}) as Record<string, unknown>;

    if (method === "shutdown") {
      const response: IpcResponse<RpcMethodMap["shutdown"]["result"]> = {
        id: requestId,
        ok: true,
        result: { stopped: true, pid: process.pid },
      };
      this.writeResponse(socket, response, () => {
        socket.end();
        setImmediate(() => {
          void this.stop("rpc");
        });
      });
      return;
    }

    this.activeRequests += 1;
    this.lastActivityAt = Date.now();
    this.clearIdleTimer();

    try {
      const result = await this.dispatch(method, params);
      this.writeResponse(socket, { id: requestId, ok: true, result });
    } catch (err) {
      const normalized = normalizeError(err);
      this.writeResponse(socket, { id: requestId, ok: false, error: normalized.toJSON() });
    } finally {
      this.activeRequests = Math.max(0, this.activeRequests - 1);
      this.lastActivityAt = Date.now();
      this.armIdleTimer();
    }
  }

  private async dispatch(method: RpcMethod, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case "status": {
        const statusParams = params as RpcMethodMap["status"]["params"];
        const tgStatus = await this.service.status(statusParams);
        const now = Date.now();
        const result: StatusResult = {
          running: true,
          connected: tgStatus.connected,
          pid: process.pid,
          version: VERSION,
          uptimeMs: now - this.startedAt,
          idleTimeoutMs: this.idleTimeoutMs,
          idleRemainingMs: Math.max(0, this.idleTimeoutMs - (now - this.lastActivityAt)),
          socketPath: this.socketPath,
          sessionPath: this.sessionPath,
          user: tgStatus.user,
        };
        return result;
      }
      case "list-chats":
        return this.service.listChats(params as unknown as RpcMethodMap["list-chats"]["params"]);
      case "read":
        return this.service.read(params as unknown as RpcMethodMap["read"]["params"]);
      case "search":
        return this.service.search(params as unknown as RpcMethodMap["search"]["params"]);
      case "send":
        return this.service.send(params as unknown as RpcMethodMap["send"]["params"]);
      case "send-file":
        return this.service.sendFile(params as unknown as RpcMethodMap["send-file"]["params"]);
      case "download":
        return this.service.download(params as unknown as RpcMethodMap["download"]["params"]);
      default:
        throw new AppError("USAGE_ERROR", `Unknown RPC method: ${String(method)}`, ExitCode.USAGE);
    }
  }
}
