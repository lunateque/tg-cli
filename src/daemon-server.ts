import { chmod } from "node:fs/promises";
import { type Server, createServer } from "node:net";
import { dirname } from "node:path";
import { AppError, ExitCode } from "./errors.js";
import {
  ensurePrivateDir,
  generateAuthToken,
  isNamedPipe,
  removeFileQuietly,
  writeStateFileAtomic,
} from "./ipc.js";
import type { DaemonStateFile } from "./protocol.js";
import {
  type AttachedServerHandle,
  type TgRpcDispatcher,
  attachToServer,
  createTgRpcHandler,
} from "./rpc-handler.js";
import type { ITelegramService } from "./telegram-service.js";
import { VERSION } from "./version.js";

export interface DaemonServerOptions {
  socketPath: string;
  stateFilePath: string;
  sessionPath: string;
  idleTimeoutMs: number;
  service: ITelegramService;
  token?: string;
  allowShutdown?: boolean;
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
  private readonly dispatcher: TgRpcDispatcher;

  private server: Server | null = null;
  private attached: AttachedServerHandle | null = null;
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

    this.dispatcher = createTgRpcHandler({
      service: this.service,
      token: this.token,
      allowShutdown: options.allowShutdown ?? true,
      onShutdown: () => this.stop("rpc"),
      getStatusMetadata: () => {
        const now = Date.now();
        return {
          pid: process.pid,
          startedAt: this.startedAt,
          idleTimeoutMs: this.idleTimeoutMs,
          idleRemainingMs: Math.max(0, this.idleTimeoutMs - (now - this.lastActivityAt)),
          socketPath: this.socketPath,
          sessionPath: this.sessionPath,
          version: VERSION,
        };
      },
      onActivity: (event) => {
        if (event.phase === "start") {
          this.activeRequests += 1;
          this.lastActivityAt = Date.now();
          this.clearIdleTimer();
        } else {
          this.activeRequests = Math.max(0, this.activeRequests - 1);
          this.lastActivityAt = Date.now();
          this.armIdleTimer();
        }
      },
    });
  }

  get authToken(): string {
    return this.token;
  }

  get isRunning(): boolean {
    return this.server !== null && !this.stopping;
  }

  get rpcHandler(): TgRpcDispatcher {
    return this.dispatcher;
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

    const server = createServer();
    const attached = attachToServer(server, this.dispatcher);

    try {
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
    } catch (err) {
      attached.detach();
      throw err;
    }

    if (!isNamedPipe(this.socketPath) && process.platform !== "win32") {
      try {
        await chmod(this.socketPath, 0o600);
      } catch {
        // Ignore chmod errors on unsupported filesystems.
      }
    }

    this.server = server;
    this.attached = attached;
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
    this.lastActivityAt = Date.now();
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
      if (this.attached) {
        this.attached.detach();
        this.attached.closeConnections();
        this.attached = null;
      }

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
}
