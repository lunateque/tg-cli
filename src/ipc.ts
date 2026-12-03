import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { type Socket, createConnection } from "node:net";
import { dirname } from "node:path";
import type { Readable } from "node:stream";
import { AppError, ExitCode, fromSerializedError } from "./errors.js";
import {
  type DaemonStateFile,
  type IpcRequest,
  type IpcResponse,
  MAX_IPC_LINE_BYTES,
  type RpcMethod,
  type RpcMethodMap,
} from "./protocol.js";

export { MAX_IPC_LINE_BYTES };

export function isNamedPipe(socketPath: string): boolean {
  return socketPath.startsWith("\\\\.\\pipe\\") || socketPath.startsWith("//./pipe/");
}

export function generateAuthToken(): string {
  return randomBytes(32).toString("hex");
}

export function verifyAuthToken(provided: unknown, expected: string): boolean {
  if (typeof provided !== "string" || provided.length === 0) {
    return false;
  }
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) {
    return false;
  }
  return timingSafeEqual(a, b);
}

export async function ensurePrivateDir(dirPath: string): Promise<void> {
  await mkdir(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    try {
      await chmod(dirPath, 0o700);
    } catch {
      // Ignore chmod failures on filesystems that do not support POSIX permissions.
    }
  }
}

export async function writeStateFileAtomic(
  stateFilePath: string,
  state: DaemonStateFile,
): Promise<void> {
  await ensurePrivateDir(dirname(stateFilePath));
  const tmpPath = `${stateFilePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  await writeFile(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      await chmod(tmpPath, 0o600);
    } catch {
      // Ignore unsupported chmod.
    }
  }
  await rename(tmpPath, stateFilePath);
}

export async function readStateFile(stateFilePath: string): Promise<DaemonStateFile | null> {
  try {
    const raw = await readFile(stateFilePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<DaemonStateFile>;
    if (
      typeof parsed.pid !== "number" ||
      typeof parsed.socketPath !== "string" ||
      typeof parsed.token !== "string" ||
      typeof parsed.startedAt !== "number"
    ) {
      return null;
    }
    return {
      pid: parsed.pid,
      socketPath: parsed.socketPath,
      token: parsed.token,
      startedAt: parsed.startedAt,
      idleTimeoutMs: typeof parsed.idleTimeoutMs === "number" ? parsed.idleTimeoutMs : 0,
      version: typeof parsed.version === "string" ? parsed.version : "0.0.0",
    };
  } catch {
    return null;
  }
}

export async function removeFileQuietly(filePath: string): Promise<void> {
  try {
    await unlink(filePath);
  } catch {
    // Already removed or inaccessible.
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

export function readNdjsonLines(
  stream: Readable,
  onLine: (line: string) => void,
  onOverflow: () => void,
  maxLineBytes: number = MAX_IPC_LINE_BYTES,
): void {
  let buffer = "";
  stream.setEncoding("utf8");

  stream.on("data", (chunk: string) => {
    buffer += chunk;
    if (Buffer.byteLength(buffer, "utf8") > maxLineBytes) {
      buffer = "";
      onOverflow();
      return;
    }

    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      if (line.length > 0) {
        onLine(line);
      }
      newlineIndex = buffer.indexOf("\n");
    }
  });
}

export function sendIpcRequest<M extends RpcMethod>(
  socketPath: string,
  token: string,
  method: M,
  params: RpcMethodMap[M]["params"],
  timeoutMs: number,
): Promise<RpcMethodMap[M]["result"]> {
  return new Promise((resolve, reject) => {
    const id = randomBytes(8).toString("hex");
    const request: IpcRequest<M> = { id, token, method, params };
    let settled = false;
    let socket: Socket | null = null;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (socket && !socket.destroyed) {
        socket.destroy();
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() =>
        reject(
          new AppError(
            "IPC_ERROR",
            `Daemon request "${method}" timed out after ${timeoutMs}ms.`,
            ExitCode.DAEMON,
          ),
        ),
      );
    }, timeoutMs);

    socket = createConnection(socketPath);

    socket.once("connect", () => {
      socket?.write(`${JSON.stringify(request)}\n`, "utf8");
    });

    readNdjsonLines(
      socket,
      (line) => {
        let parsed: IpcResponse<RpcMethodMap[M]["result"]>;
        try {
          parsed = JSON.parse(line) as IpcResponse<RpcMethodMap[M]["result"]>;
        } catch {
          finish(() =>
            reject(
              new AppError("IPC_ERROR", "Received malformed JSON from daemon.", ExitCode.DAEMON),
            ),
          );
          return;
        }

        if (parsed.id !== id) {
          return;
        }

        if (parsed.ok) {
          finish(() => resolve(parsed.result));
        } else {
          finish(() => reject(fromSerializedError(parsed.error)));
        }
      },
      () => {
        finish(() =>
          reject(
            new AppError(
              "IPC_ERROR",
              "Daemon response exceeded maximum IPC size.",
              ExitCode.DAEMON,
            ),
          ),
        );
      },
    );

    socket.once("error", (err: NodeJS.ErrnoException) => {
      finish(() => {
        const appErr = new AppError(
          "IPC_ERROR",
          `IPC connection error (${err.code ?? "UNKNOWN"}): ${err.message}`,
          ExitCode.DAEMON,
          err.code ? { errno: err.code } : undefined,
        );
        reject(appErr);
      });
    });

    socket.once("close", () => {
      if (!settled) {
        finish(() =>
          reject(
            new AppError(
              "IPC_ERROR",
              "Daemon closed IPC connection before sending a response.",
              ExitCode.DAEMON,
            ),
          ),
        );
      }
    });
  });
}
