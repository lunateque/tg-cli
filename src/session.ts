import { randomBytes } from "node:crypto";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { AppError, ExitCode } from "./errors.js";
import { ensurePrivateDir } from "./ipc.js";

const SESSION_STRING_RE = /^[A-Za-z0-9+/=_-]+$/;
const MIN_SESSION_LENGTH = 64;

export function isValidSessionString(value: string): boolean {
  const trimmed = value.trim();
  return trimmed.length >= MIN_SESSION_LENGTH && SESSION_STRING_RE.test(trimmed);
}

export async function readSessionFile(sessionPath: string): Promise<string | null> {
  try {
    const raw = await readFile(sessionPath, "utf8");
    const trimmed = raw.trim();
    if (!trimmed) {
      return null;
    }
    if (!isValidSessionString(trimmed)) {
      throw new AppError(
        "AUTH_REQUIRED",
        "Session file format is invalid. Run `tg login --force` to create a new session.",
        ExitCode.AUTH,
      );
    }
    return trimmed;
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT") {
      return null;
    }
    throw new AppError(
      "AUTH_REQUIRED",
      `Failed to read session file: ${(err as Error).message}`,
      ExitCode.AUTH,
    );
  }
}

export async function writeSessionFileAtomic(
  sessionPath: string,
  sessionString: string,
): Promise<void> {
  const trimmed = sessionString.trim();
  if (!isValidSessionString(trimmed)) {
    throw new AppError(
      "AUTH_FAILED",
      "Generated Telegram session string was empty or invalid.",
      ExitCode.AUTH,
    );
  }

  await ensurePrivateDir(dirname(sessionPath));
  const tmpPath = `${sessionPath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await writeFile(tmpPath, trimmed, { encoding: "utf8", mode: 0o600 });
  if (process.platform !== "win32") {
    try {
      await chmod(tmpPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems.
    }
  }
  await rename(tmpPath, sessionPath);
}
