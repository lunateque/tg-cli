import type { Server, Socket } from "node:net";
import type { Duplex } from "node:stream";
import { AppError, ExitCode, normalizeError } from "./errors.js";
import { readNdjsonLines, verifyAuthToken } from "./ipc.js";
import {
  type IpcRequest,
  type IpcResponse,
  MAX_IPC_LINE_BYTES,
  type RpcMethod,
  type RpcMethodMap,
  type StatusResult,
} from "./protocol.js";
import type { ITelegramService } from "./telegram-service.js";
import { VERSION } from "./version.js";

export interface TgRpcStatusMetadata {
  pid?: number | null;
  startedAt?: number;
  idleTimeoutMs?: number;
  idleRemainingMs?: number | null;
  socketPath?: string;
  sessionPath?: string;
  version?: string;
}

export interface TgRpcActivityEvent {
  phase: "start" | "end";
  method: RpcMethod;
  ok?: boolean;
}

export interface TgRpcHandlerOptions {
  service: ITelegramService;
  /**
   * Optional shared auth token. When provided, every request must include a matching `token` field.
   * When omitted, token checks are skipped (for trusted or pre-authenticated host transports).
   */
  token?: string;
  /**
   * Allow remote `shutdown` RPC calls. Defaults to `false` so embedding in a host daemon
   * does not expose remote shutdown unless explicitly opted in.
   */
  allowShutdown?: boolean;
  /** Invoked after a `shutdown` RPC response has been prepared/flushed. */
  onShutdown?: () => void | Promise<void>;
  /** Dynamic metadata provider used to populate `status` responses. */
  getStatusMetadata?: () => TgRpcStatusMetadata;
  /** Optional lifecycle hook fired before and after every non-shutdown RPC execution. */
  onActivity?: (event: TgRpcActivityEvent) => void;
}

export interface RpcDispatchOutcome {
  response: IpcResponse;
  closeConnection?: boolean;
  afterWrite?: () => void;
}

export interface TgRpcDispatcher {
  /** Directly dispatch a parsed RPC request object (ideal for HTTP/WS/in-process hosts). */
  dispatch(request: Partial<IpcRequest>): Promise<IpcResponse>;
  /** Low-level dispatch returning stream hints (`closeConnection`, `afterWrite`). */
  handleRequest(request: Partial<IpcRequest>): Promise<RpcDispatchOutcome>;
  /** Parse and dispatch a single NDJSON line. */
  handleLine(line: string): Promise<RpcDispatchOutcome>;
}

export interface NdjsonStreamOptions {
  maxLineBytes?: number;
  onClose?: () => void;
}

export interface AttachedServerHandle {
  detach(): void;
  closeConnections(): void;
  activeConnections(): number;
}

async function executeRpcMethod(
  service: ITelegramService,
  method: RpcMethod,
  params: Record<string, unknown>,
  getStatusMetadata?: () => TgRpcStatusMetadata,
): Promise<unknown> {
  switch (method) {
    case "status": {
      const statusParams = params as RpcMethodMap["status"]["params"];
      const tgStatus = await service.status(statusParams);
      const meta = getStatusMetadata?.() ?? {};
      const now = Date.now();
      const startedAt = meta.startedAt;
      const result: StatusResult = {
        running: true,
        connected: tgStatus.connected,
        pid: meta.pid !== undefined ? meta.pid : process.pid,
        version: meta.version ?? VERSION,
        uptimeMs:
          typeof startedAt === "number" && startedAt > 0 ? Math.max(0, now - startedAt) : null,
        idleTimeoutMs: meta.idleTimeoutMs ?? 0,
        idleRemainingMs: meta.idleRemainingMs ?? null,
        socketPath: meta.socketPath ?? "",
        sessionPath: meta.sessionPath ?? "",
        user: tgStatus.user,
      };
      return result;
    }
    case "list-chats":
      return service.listChats(params as unknown as RpcMethodMap["list-chats"]["params"]);
    case "read":
      return service.read(params as unknown as RpcMethodMap["read"]["params"]);
    case "search":
      return service.search(params as unknown as RpcMethodMap["search"]["params"]);
    case "send":
      return service.send(params as unknown as RpcMethodMap["send"]["params"]);
    case "send-file":
      return service.sendFile(params as unknown as RpcMethodMap["send-file"]["params"]);
    case "download":
      return service.download(params as unknown as RpcMethodMap["download"]["params"]);
    default:
      throw new AppError("USAGE_ERROR", `Unknown RPC method: ${String(method)}`, ExitCode.USAGE);
  }
}

export function createTgRpcHandler(options: TgRpcHandlerOptions): TgRpcDispatcher {
  const {
    service,
    token,
    allowShutdown = false,
    onShutdown,
    getStatusMetadata,
    onActivity,
  } = options;

  async function handleRequest(request: Partial<IpcRequest>): Promise<RpcDispatchOutcome> {
    if (!request || typeof request !== "object") {
      const err = new AppError("IPC_ERROR", "IPC request must be a JSON object.", ExitCode.DAEMON);
      return { response: { id: "unknown", ok: false, error: err.toJSON() } };
    }

    const requestId =
      typeof request.id === "string" && request.id.length > 0 ? request.id : "unknown";

    if (token !== undefined && token.length > 0 && !verifyAuthToken(request.token, token)) {
      const err = new AppError(
        "UNAUTHORIZED_IPC",
        "Invalid daemon IPC auth token.",
        ExitCode.DAEMON,
      );
      return {
        response: { id: requestId, ok: false, error: err.toJSON() },
        closeConnection: true,
      };
    }

    if (typeof request.method !== "string" || request.method.length === 0) {
      const err = new AppError("USAGE_ERROR", "Missing RPC method.", ExitCode.USAGE);
      return { response: { id: requestId, ok: false, error: err.toJSON() } };
    }

    const method = request.method as RpcMethod;
    const rawParams = request.params;
    const params =
      rawParams !== null && typeof rawParams === "object"
        ? (rawParams as Record<string, unknown>)
        : {};

    if (method === "shutdown") {
      if (!allowShutdown) {
        const err = new AppError(
          "DAEMON_ERROR",
          "Remote shutdown is disabled on this daemon.",
          ExitCode.DAEMON,
        );
        return { response: { id: requestId, ok: false, error: err.toJSON() } };
      }

      const pid = getStatusMetadata?.().pid ?? process.pid;
      const response: IpcResponse<RpcMethodMap["shutdown"]["result"]> = {
        id: requestId,
        ok: true,
        result: { stopped: true, pid: typeof pid === "number" ? pid : process.pid },
      };
      return {
        response,
        closeConnection: true,
        afterWrite: onShutdown
          ? () => {
              setImmediate(() => {
                void onShutdown();
              });
            }
          : undefined,
      };
    }

    onActivity?.({ phase: "start", method });
    let succeeded = false;
    try {
      const result = await executeRpcMethod(service, method, params, getStatusMetadata);
      succeeded = true;
      return { response: { id: requestId, ok: true, result } };
    } catch (err) {
      const normalized = normalizeError(err);
      return { response: { id: requestId, ok: false, error: normalized.toJSON() } };
    } finally {
      onActivity?.({ phase: "end", method, ok: succeeded });
    }
  }

  async function handleLine(line: string): Promise<RpcDispatchOutcome> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      const err = new AppError("IPC_ERROR", "Malformed JSON IPC request.", ExitCode.DAEMON);
      return { response: { id: "unknown", ok: false, error: err.toJSON() } };
    }
    return handleRequest(parsed as Partial<IpcRequest>);
  }

  async function dispatch(request: Partial<IpcRequest>): Promise<IpcResponse> {
    const outcome = await handleRequest(request);
    outcome.afterWrite?.();
    return outcome.response;
  }

  return {
    dispatch,
    handleRequest,
    handleLine,
  };
}

function writeStreamResponse(stream: Duplex, response: IpcResponse, afterWrite?: () => void): void {
  if (stream.destroyed || !stream.writable) {
    afterWrite?.();
    return;
  }
  stream.write(`${JSON.stringify(response)}\n`, "utf8", () => {
    afterWrite?.();
  });
}

export function handleNdjsonStream(
  stream: Duplex,
  handler: TgRpcDispatcher,
  options: NdjsonStreamOptions = {},
): void {
  const maxLineBytes = options.maxLineBytes ?? MAX_IPC_LINE_BYTES;

  if (options.onClose) {
    let closed = false;
    const notifyClose = () => {
      if (closed) return;
      closed = true;
      options.onClose?.();
    };
    stream.once("close", notifyClose);
    stream.once("error", notifyClose);
  }

  readNdjsonLines(
    stream,
    (line) => {
      void handler.handleLine(line).then((outcome) => {
        writeStreamResponse(stream, outcome.response, () => {
          if (outcome.closeConnection && !stream.destroyed) {
            stream.end();
          }
          outcome.afterWrite?.();
        });
      });
    },
    () => {
      const err = new AppError(
        "IPC_ERROR",
        "Request exceeded maximum IPC message size.",
        ExitCode.DAEMON,
      );
      writeStreamResponse(stream, { id: "unknown", ok: false, error: err.toJSON() }, () => {
        if (!stream.destroyed) {
          stream.end();
        }
      });
    },
    maxLineBytes,
  );
}

export function attachToServer(
  server: Server,
  handler: TgRpcDispatcher,
  options: NdjsonStreamOptions = {},
): AttachedServerHandle {
  const sockets = new Set<Socket>();

  const onConnection = (socket: Socket) => {
    sockets.add(socket);
    const cleanup = () => {
      sockets.delete(socket);
    };
    socket.once("close", cleanup);
    socket.once("error", cleanup);

    handleNdjsonStream(socket, handler, {
      maxLineBytes: options.maxLineBytes,
      onClose: () => {
        cleanup();
        options.onClose?.();
      },
    });
  };

  server.on("connection", onConnection);

  return {
    detach() {
      server.removeListener("connection", onConnection);
    },
    closeConnections() {
      for (const socket of sockets) {
        socket.destroy();
      }
      sockets.clear();
    },
    activeConnections() {
      return sockets.size;
    },
  };
}
