#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type GlobalConnectionFlags, parseCliArgs } from "./args.js";
import { loadAuthConfig, loadRuntimeConfig, resolveClientTarget } from "./config.js";
import { invokeTarget, peekTargetStatus, stopDaemon, stopTargetDaemon } from "./daemon-client.js";
import { AppError, ExitCode, normalizeError } from "./errors.js";
import {
  formatDownloadText,
  formatErrorOutput,
  formatHelp,
  formatListChatsText,
  formatLoginText,
  formatReadText,
  formatSearchText,
  formatSendFileText,
  formatSendText,
  formatStatusText,
} from "./format.js";
import { VERSION } from "./version.js";

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function writeOut(text: string): void {
  process.stdout.write(`${text}\n`);
}

function writeJson(data: unknown): void {
  process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
}

function getTarget(conn: GlobalConnectionFlags) {
  return resolveClientTarget(process.env, {
    socket: conn.socket,
    token: conn.token,
    noAutostart: conn.noAutostart,
  });
}

export async function runCli(argv: string[]): Promise<number> {
  let wantJson = argv.includes("--json");

  try {
    const cmd = parseCliArgs(argv);
    wantJson = cmd.json;

    switch (cmd.kind) {
      case "help": {
        if (cmd.json) {
          writeJson({ version: VERSION, help: formatHelp(cmd.command) });
        } else {
          writeOut(formatHelp(cmd.command));
        }
        return ExitCode.OK;
      }

      case "version": {
        if (cmd.json) {
          writeJson({ version: VERSION });
        } else {
          writeOut(VERSION);
        }
        return ExitCode.OK;
      }

      case "login": {
        const auth = loadAuthConfig(process.env);
        const runtimeConfig = loadRuntimeConfig(process.env);
        const { runInteractiveLogin } = await import("./login.js");
        const result = await runInteractiveLogin(auth, {
          phone: cmd.phone,
          force: cmd.force,
        });
        if (!result.reusedExisting) {
          // Restart managed daemon cleanly on next invocation so it picks up the new session file.
          await stopDaemon(runtimeConfig).catch(() => {});
        }
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatLoginText(result));
        }
        return ExitCode.OK;
      }

      case "daemon": {
        const target = getTarget(cmd);
        if (cmd.action === "status") {
          const result = await peekTargetStatus(target);
          if (cmd.json) {
            writeJson(result);
          } else {
            writeOut(formatStatusText(result));
          }
          return ExitCode.OK;
        }
        if (cmd.action === "stop") {
          const result = await stopTargetDaemon(target);
          if (cmd.json) {
            writeJson(result);
          } else {
            writeOut(
              result.stopped ? `Stopped daemon (pid ${result.pid}).` : "Daemon is not running.",
            );
          }
          return ExitCode.OK;
        }
        // daemon start
        if (target.mode === "external") {
          throw new AppError(
            "USAGE_ERROR",
            "Cannot start an external daemon from tg CLI. Start the external daemon directly.",
            ExitCode.USAGE,
          );
        }
        if (target.noAutostart) {
          throw new AppError(
            "USAGE_ERROR",
            "Cannot combine `tg daemon start` with `--no-autostart`.",
            ExitCode.USAGE,
          );
        }
        const result = await invokeTarget(target, "status", { check: false });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatStatusText(result));
        }
        return ExitCode.OK;
      }

      case "status": {
        const target = getTarget(cmd);
        const result = cmd.noStart
          ? await peekTargetStatus(target)
          : await invokeTarget(target, "status", { check: cmd.check });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatStatusText(result));
        }
        return ExitCode.OK;
      }

      case "list-chats": {
        const target = getTarget(cmd);
        const result = await invokeTarget(target, "list-chats", {
          limit: cmd.limit,
          offset: cmd.offset,
          type: cmd.type,
          query: cmd.query,
          archived: cmd.archived,
          unread: cmd.unread,
        });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatListChatsText(result));
        }
        return ExitCode.OK;
      }

      case "read": {
        const target = getTarget(cmd);
        const result = await invokeTarget(target, "read", {
          chat: cmd.chat,
          limit: cmd.limit,
          before: cmd.before,
          after: cmd.after,
          ids: cmd.ids,
          reverse: cmd.reverse,
          markRead: cmd.markRead,
        });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatReadText(result));
        }
        return ExitCode.OK;
      }

      case "search": {
        const target = getTarget(cmd);
        const result = await invokeTarget(target, "search", {
          query: cmd.query,
          chat: cmd.chat,
          limit: cmd.limit,
          from: cmd.from,
          before: cmd.before,
          filter: cmd.filter,
        });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatSearchText(result));
        }
        return ExitCode.OK;
      }

      case "send": {
        const target = getTarget(cmd);
        let text = cmd.text ?? "";
        if (cmd.stdin) {
          text = (await readStdinText()).replace(/\r?\n$/, "");
        }
        if (!text.trim()) {
          throw new AppError("USAGE_ERROR", "Message text cannot be empty.", ExitCode.USAGE);
        }
        const result = await invokeTarget(target, "send", {
          chat: cmd.chat,
          text,
          replyTo: cmd.replyTo,
          parseMode: cmd.parseMode,
          silent: cmd.silent,
          noPreview: cmd.noPreview,
        });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatSendText(result));
        }
        return ExitCode.OK;
      }

      case "send-file": {
        const target = getTarget(cmd);
        const absFilePath = resolve(process.cwd(), cmd.filePath);
        const result = await invokeTarget(target, "send-file", {
          chat: cmd.chat,
          filePath: absFilePath,
          caption: cmd.caption,
          replyTo: cmd.replyTo,
          parseMode: cmd.parseMode,
          forceDocument: cmd.forceDocument,
          voice: cmd.voice,
          silent: cmd.silent,
        });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatSendFileText(result));
        }
        return ExitCode.OK;
      }

      case "download": {
        const target = getTarget(cmd);
        const result = await invokeTarget(target, "download", {
          chat: cmd.chat,
          messageId: cmd.messageId,
          outputPath: cmd.outputPath,
          cwd: process.cwd(),
          overwrite: cmd.overwrite,
        });
        if (cmd.json) {
          writeJson(result);
        } else {
          writeOut(formatDownloadText(result));
        }
        return ExitCode.OK;
      }
    }
  } catch (err) {
    const appErr = normalizeError(err);
    process.stderr.write(`${formatErrorOutput(appErr, wantJson)}\n`);
    return appErr.exitCode;
  }
}

// Run when executed directly as CLI binary (handles symlinks from npm global bin).
const isDirectExec = (() => {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    const realEntry = realpathSync(entry);
    const realSelf = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? realEntry.toLowerCase() === realSelf.toLowerCase()
      : realEntry === realSelf;
  } catch {
    const normalizedEntry = resolve(entry);
    const normalizedSelf = resolve(fileURLToPath(import.meta.url));
    return process.platform === "win32"
      ? normalizedEntry.toLowerCase() === normalizedSelf.toLowerCase()
      : normalizedEntry === normalizedSelf;
  }
})();

if (isDirectExec) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
