export const ExitCode = {
  OK: 0,
  ERROR: 1,
  USAGE: 2,
  AUTH: 3,
  NOT_FOUND: 4,
  RATE_LIMIT: 5,
  DAEMON: 6,
} as const;

export type ExitCodeValue = (typeof ExitCode)[keyof typeof ExitCode];

export type ErrorCode =
  | "USAGE_ERROR"
  | "CONFIG_ERROR"
  | "AUTH_REQUIRED"
  | "AUTH_FAILED"
  | "NOT_FOUND"
  | "AMBIGUOUS_PEER"
  | "NO_MEDIA"
  | "FILE_EXISTS"
  | "RATE_LIMITED"
  | "DAEMON_ERROR"
  | "IPC_ERROR"
  | "UNAUTHORIZED_IPC"
  | "TELEGRAM_ERROR"
  | "INTERNAL_ERROR";

export interface SerializedError {
  code: ErrorCode;
  exitCode: ExitCodeValue;
  message: string;
  details?: Record<string, unknown>;
}

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: ExitCodeValue;
  readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    exitCode: ExitCodeValue = defaultExitCode(code),
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AppError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }

  toJSON(): SerializedError {
    return {
      code: this.code,
      exitCode: this.exitCode,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export function defaultExitCode(code: ErrorCode): ExitCodeValue {
  switch (code) {
    case "USAGE_ERROR":
    case "CONFIG_ERROR":
      return ExitCode.USAGE;
    case "AUTH_REQUIRED":
    case "AUTH_FAILED":
      return ExitCode.AUTH;
    case "NOT_FOUND":
    case "AMBIGUOUS_PEER":
    case "NO_MEDIA":
    case "FILE_EXISTS":
      return ExitCode.NOT_FOUND;
    case "RATE_LIMITED":
      return ExitCode.RATE_LIMIT;
    case "DAEMON_ERROR":
    case "IPC_ERROR":
    case "UNAUTHORIZED_IPC":
      return ExitCode.DAEMON;
    case "TELEGRAM_ERROR":
    case "INTERNAL_ERROR":
      return ExitCode.ERROR;
  }
}

export function fromSerializedError(err: SerializedError): AppError {
  return new AppError(err.code, err.message, err.exitCode, err.details);
}

/**
 * Redacts potential secrets (tokens, hex hashes, long base64 session strings) from error text.
 */
export function sanitizeErrorMessage(message: string): string {
  return message
    .replace(/\b1[A-Za-z0-9+/=]{120,}\b/g, "[REDACTED_SESSION]")
    .replace(/\b[0-9a-f]{32,64}\b/gi, (match) =>
      match.length === 32 || match.length === 64 ? "[REDACTED]" : match,
    );
}

/**
 * Maps arbitrary errors (including GramJS RPCError / FloodWaitError) to a structured AppError.
 */
export function normalizeError(err: unknown): AppError {
  if (err instanceof AppError) {
    return err;
  }

  const rawMessage = err instanceof Error ? err.message : String(err);
  const message = sanitizeErrorMessage(rawMessage);
  const record = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : {};
  const errorMessage = typeof record.errorMessage === "string" ? record.errorMessage : "";
  const seconds = typeof record.seconds === "number" ? record.seconds : undefined;

  // GramJS FloodWaitError
  if (
    seconds !== undefined ||
    /FLOOD_WAIT_(\d+)/i.test(message) ||
    /FLOOD_WAIT/i.test(errorMessage)
  ) {
    const match = /FLOOD_WAIT_(\d+)/i.exec(message) ?? /FLOOD_WAIT_(\d+)/i.exec(errorMessage);
    const retryAfterSeconds = seconds ?? (match?.[1] ? Number(match[1]) : undefined);
    return new AppError(
      "RATE_LIMITED",
      retryAfterSeconds !== undefined
        ? `Telegram rate limit exceeded (FLOOD_WAIT). Retry after ${retryAfterSeconds}s.`
        : `Telegram rate limit exceeded: ${message}`,
      ExitCode.RATE_LIMIT,
      retryAfterSeconds !== undefined ? { retryAfterSeconds } : undefined,
    );
  }

  // Auth / session errors
  if (
    /AUTH_KEY_UNREGISTERED|SESSION_REVOKED|SESSION_EXPIRED|USER_DEACTIVATED|AUTH_KEY_INVALID|UNAUTHORIZED/i.test(
      `${errorMessage} ${message}`,
    )
  ) {
    return new AppError(
      "AUTH_REQUIRED",
      "Telegram session is missing, expired, or unauthorized. Run `tg login` to authenticate.",
      ExitCode.AUTH,
    );
  }

  // Peer / entity / message not found
  if (
    /Could not find the input entity|USERNAME_NOT_OCCUPIED|USERNAME_INVALID|PEER_ID_INVALID|CHANNEL_INVALID|CHAT_ID_INVALID|MSG_ID_INVALID|MESSAGE_ID_INVALID/i.test(
      `${errorMessage} ${message}`,
    )
  ) {
    return new AppError("NOT_FOUND", message, ExitCode.NOT_FOUND);
  }

  if (errorMessage) {
    return new AppError("TELEGRAM_ERROR", message, ExitCode.ERROR, {
      rpcError: errorMessage,
    });
  }

  return new AppError("INTERNAL_ERROR", message || "Unknown error", ExitCode.ERROR);
}
