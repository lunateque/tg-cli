import { createInterface } from "node:readline/promises";
import { TelegramClient } from "telegram";
import { LogLevel, Logger } from "telegram/extensions/Logger.js";
import { StringSession } from "telegram/sessions/index.js";
import { Api } from "telegram/tl/index.js";
import type { TelegramAuthConfig } from "./config.js";
import { AppError, ExitCode, normalizeError } from "./errors.js";
import type { UserSummary } from "./protocol.js";
import { readSessionFile, writeSessionFileAtomic } from "./session.js";
import { formatUserSummary } from "./telegram-service.js";

export interface LoginOptions {
  phone?: string;
  force?: boolean;
}

export interface LoginResult {
  sessionPath: string;
  reusedExisting: boolean;
  user: UserSummary | null;
}

async function promptLine(prompt: string): Promise<string> {
  const rl = createInterface({
    input: process.stdin,
    output: process.stderr,
  });
  try {
    const answer = await rl.question(prompt);
    return answer.trim();
  } finally {
    rl.close();
  }
}

async function promptSecret(prompt: string): Promise<string> {
  if (!process.stdin.isTTY) {
    return promptLine(prompt);
  }
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    const stderr = process.stderr;
    let value = "";
    stderr.write(prompt);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding("utf8");

    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener("data", onData);
    };

    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") {
          cleanup();
          stderr.write("\n");
          reject(new AppError("AUTH_FAILED", "Login cancelled by user.", ExitCode.AUTH));
          return;
        }
        if (ch === "\r" || ch === "\n") {
          cleanup();
          stderr.write("\n");
          resolve(value);
          return;
        }
        if (ch === "\u007f" || ch === "\b") {
          value = value.slice(0, -1);
        } else {
          value += ch;
        }
      }
    };

    stdin.on("data", onData);
  });
}

export async function runInteractiveLogin(
  auth: TelegramAuthConfig,
  options: LoginOptions = {},
): Promise<LoginResult> {
  // Check if an existing session is already valid unless --force is set.
  if (!options.force) {
    const existing = await readSessionFile(auth.sessionPath);
    if (existing) {
      const checkClient = new TelegramClient(
        new StringSession(existing),
        auth.apiId,
        auth.apiHash,
        {
          connectionRetries: 2,
          useWSS: auth.useWss,
          baseLogger: new Logger(LogLevel.NONE),
        },
      );
      try {
        await checkClient.connect();
        if (await checkClient.checkAuthorization()) {
          const me = await checkClient.getMe();
          return {
            sessionPath: auth.sessionPath,
            reusedExisting: true,
            user: me instanceof Api.User ? formatUserSummary(me) : null,
          };
        }
      } catch {
        // Existing session is invalid/expired; fall through to interactive login.
      } finally {
        await checkClient.disconnect().catch(() => {});
        await checkClient.destroy().catch(() => {});
      }
    }
  }

  const session = new StringSession("");
  const client = new TelegramClient(session, auth.apiId, auth.apiHash, {
    connectionRetries: 3,
    useWSS: auth.useWss,
    baseLogger: new Logger(LogLevel.NONE),
  });

  try {
    await client.start({
      phoneNumber: async () => {
        if (options.phone?.trim()) {
          return options.phone.trim();
        }
        const phone = await promptLine("Phone number (international format, e.g. +15551234567): ");
        if (!phone) {
          throw new AppError("AUTH_FAILED", "Phone number is required.", ExitCode.AUTH);
        }
        return phone;
      },
      phoneCode: async () => {
        const code = await promptLine("Verification code from Telegram: ");
        if (!code) {
          throw new AppError("AUTH_FAILED", "Verification code is required.", ExitCode.AUTH);
        }
        return code;
      },
      password: async (hint?: string) => {
        const envPassword = process.env.TELEGRAM_2FA_PASSWORD;
        if (envPassword) {
          return envPassword;
        }
        const label = hint ? `2FA password (hint: ${hint}): ` : "2FA password: ";
        return promptSecret(label);
      },
      onError: (err) => {
        const normalized = normalizeError(err);
        process.stderr.write(`Login warning: ${normalized.message}\n`);
      },
    });

    const savedString = session.save();
    await writeSessionFileAtomic(auth.sessionPath, savedString);
    const me = await client.getMe();

    return {
      sessionPath: auth.sessionPath,
      reusedExisting: false,
      user: me instanceof Api.User ? formatUserSummary(me) : null,
    };
  } catch (err) {
    throw normalizeError(err);
  } finally {
    await client.disconnect().catch(() => {});
    await client.destroy().catch(() => {});
  }
}
