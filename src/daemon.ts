import { appendFile } from "node:fs/promises";
import { dirname } from "node:path";
import { loadRuntimeConfig } from "./config.js";
import { DaemonServer } from "./daemon-server.js";
import { sanitizeErrorMessage } from "./errors.js";
import { ensurePrivateDir } from "./ipc.js";
import { GramJsTelegramService } from "./telegram-service.js";

async function appendDaemonLog(logFilePath: string, message: string): Promise<void> {
  try {
    await ensurePrivateDir(dirname(logFilePath));
    const line = `[${new Date().toISOString()}] [pid=${process.pid}] ${sanitizeErrorMessage(message)}\n`;
    await appendFile(logFilePath, line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Logging is best-effort and must never crash the daemon.
  }
}

async function main(): Promise<void> {
  const config = loadRuntimeConfig(process.env);
  const service = new GramJsTelegramService(config.auth);

  const server = new DaemonServer({
    socketPath: config.paths.socketPath,
    stateFilePath: config.paths.stateFilePath,
    sessionPath: config.auth.sessionPath,
    idleTimeoutMs: config.idleTimeoutMs,
    service,
    onShutdown: (reason) => {
      void appendDaemonLog(config.paths.logFilePath, `Daemon stopped (reason=${reason}).`).finally(
        () => {
          process.exit(0);
        },
      );
    },
  });

  const handleSignal = (signal: string) => {
    void appendDaemonLog(config.paths.logFilePath, `Received ${signal}, shutting down...`);
    void server.stop("signal");
  };

  process.on("SIGINT", () => handleSignal("SIGINT"));
  process.on("SIGTERM", () => handleSignal("SIGTERM"));
  process.on("uncaughtException", (err) => {
    void appendDaemonLog(config.paths.logFilePath, `Uncaught exception: ${err.message}`).finally(
      () => {
        void server.stop("signal").finally(() => process.exit(1));
      },
    );
  });
  process.on("unhandledRejection", (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    void appendDaemonLog(config.paths.logFilePath, `Unhandled rejection: ${msg}`);
  });

  try {
    await server.start();
    await appendDaemonLog(
      config.paths.logFilePath,
      `Daemon listening on ${config.paths.socketPath} (idleTimeoutMs=${config.idleTimeoutMs}).`,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    const msg = err instanceof Error ? err.message : String(err);
    await appendDaemonLog(
      config.paths.logFilePath,
      `Failed to start daemon (${code ?? "ERR"}): ${msg}`,
    );
    process.exit(code === "EADDRINUSE" ? 0 : 1);
  }
}

void main();
