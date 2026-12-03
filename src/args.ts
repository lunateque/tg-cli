import { AppError, ExitCode } from "./errors.js";
import type { ChatTypeFilter, ParseMode, SearchMediaFilter } from "./protocol.js";

export type CommandName =
  | "status"
  | "list-chats"
  | "read"
  | "search"
  | "send"
  | "send-file"
  | "download"
  | "login"
  | "daemon";

export interface GlobalConnectionFlags {
  socket?: string;
  token?: string;
  noAutostart?: boolean;
}

export type ParsedCommand = (
  | { kind: "help"; command?: CommandName; json: boolean }
  | { kind: "version"; json: boolean }
  | { kind: "status"; json: boolean; check: boolean; noStart: boolean }
  | {
      kind: "list-chats";
      json: boolean;
      limit: number;
      offset: number;
      type: ChatTypeFilter;
      query?: string;
      archived: boolean;
      unread: boolean;
    }
  | {
      kind: "read";
      json: boolean;
      chat: string;
      limit: number;
      before?: number;
      after?: number;
      ids?: number[];
      reverse: boolean;
      markRead: boolean;
    }
  | {
      kind: "search";
      json: boolean;
      query: string;
      chat?: string;
      limit: number;
      from?: string;
      before?: number;
      filter?: SearchMediaFilter;
    }
  | {
      kind: "send";
      json: boolean;
      chat: string;
      text?: string;
      stdin: boolean;
      replyTo?: number;
      parseMode: ParseMode;
      silent: boolean;
      noPreview: boolean;
    }
  | {
      kind: "send-file";
      json: boolean;
      chat: string;
      filePath: string;
      caption?: string;
      replyTo?: number;
      parseMode: ParseMode;
      forceDocument: boolean;
      voice: boolean;
      silent: boolean;
    }
  | {
      kind: "download";
      json: boolean;
      chat: string;
      messageId: number;
      outputPath?: string;
      overwrite: boolean;
    }
  | {
      kind: "login";
      json: boolean;
      phone?: string;
      force: boolean;
    }
  | {
      kind: "daemon";
      json: boolean;
      action: "start" | "stop" | "status";
    }
) &
  GlobalConnectionFlags;

const COMMAND_ALIASES: Record<string, CommandName> = {
  status: "status",
  "list-chats": "list-chats",
  chats: "list-chats",
  ls: "list-chats",
  read: "read",
  search: "search",
  send: "send",
  "send-file": "send-file",
  download: "download",
  dl: "download",
  login: "login",
  daemon: "daemon",
};

const VALID_CHAT_TYPES = new Set<ChatTypeFilter>(["all", "user", "bot", "group", "channel"]);
const VALID_PARSE_MODES = new Set<ParseMode>(["text", "md", "html"]);
const VALID_FILTERS = new Set<SearchMediaFilter>([
  "photo",
  "video",
  "document",
  "audio",
  "voice",
  "url",
  "gif",
]);

function isNegativeNumber(token: string): boolean {
  return /^-\d+$/.test(token);
}

interface FlagSpec {
  type: "boolean" | "string";
  alias?: string;
}

interface RawParsed {
  flags: Record<string, string | boolean>;
  positionals: string[];
}

function parseTokens(tokens: string[], specs: Record<string, FlagSpec>): RawParsed {
  const aliasToName = new Map<string, string>();
  for (const [name, spec] of Object.entries(specs)) {
    if (spec.alias) {
      aliasToName.set(spec.alias, name);
    }
  }

  const flags: Record<string, string | boolean> = {};
  const positionals: string[] = [];
  let afterDoubleDash = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }

    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }

    // Treat negative numeric peer IDs (e.g. -1001234567890) and "-" (stdin) as positionals!
    if (token === "-" || isNegativeNumber(token) || !token.startsWith("-")) {
      positionals.push(token);
      continue;
    }

    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      const flagName = eqIdx === -1 ? token.slice(2) : token.slice(2, eqIdx);
      const spec = specs[flagName];
      if (!spec) {
        throw new AppError("USAGE_ERROR", `Unknown option: --${flagName}`, ExitCode.USAGE);
      }
      if (spec.type === "boolean") {
        if (eqIdx !== -1) {
          const val = token.slice(eqIdx + 1).toLowerCase();
          if (val !== "true" && val !== "false") {
            throw new AppError(
              "USAGE_ERROR",
              `Invalid boolean value for --${flagName}: ${val}`,
              ExitCode.USAGE,
            );
          }
          flags[flagName] = val === "true";
        } else {
          flags[flagName] = true;
        }
      } else {
        let value: string | undefined;
        if (eqIdx !== -1) {
          value = token.slice(eqIdx + 1);
        } else {
          i += 1;
          value = tokens[i];
        }
        if (value === undefined) {
          throw new AppError(
            "USAGE_ERROR",
            `Option --${flagName} requires a value.`,
            ExitCode.USAGE,
          );
        }
        flags[flagName] = value;
      }
      continue;
    }

    // Short flag like -n 10 or -h
    const shortKey = token.slice(1);
    const canonical = aliasToName.get(shortKey);
    if (!canonical) {
      throw new AppError("USAGE_ERROR", `Unknown option: -${shortKey}`, ExitCode.USAGE);
    }
    const spec = specs[canonical]!;
    if (spec.type === "boolean") {
      flags[canonical] = true;
    } else {
      i += 1;
      const value = tokens[i];
      if (value === undefined) {
        throw new AppError("USAGE_ERROR", `Option -${shortKey} requires a value.`, ExitCode.USAGE);
      }
      flags[canonical] = value;
    }
  }

  return { flags, positionals };
}

function parseIntFlag(
  raw: string | boolean | undefined,
  name: string,
  min: number,
  max?: number,
): number | undefined {
  if (raw === undefined || typeof raw === "boolean") {
    return undefined;
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || (max !== undefined && n > max)) {
    const range = max !== undefined ? `between ${min} and ${max}` : `>= ${min}`;
    throw new AppError(
      "USAGE_ERROR",
      `Option --${name} must be an integer ${range}.`,
      ExitCode.USAGE,
    );
  }
  return n;
}

function parseIdList(raw: string | boolean | undefined): number[] | undefined {
  if (raw === undefined || typeof raw === "boolean") {
    return undefined;
  }
  const parts = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) {
    throw new AppError(
      "USAGE_ERROR",
      "Option --id requires at least one message ID.",
      ExitCode.USAGE,
    );
  }
  const ids: number[] = [];
  for (const part of parts) {
    const n = Number(part);
    if (!Number.isInteger(n) || n <= 0) {
      throw new AppError("USAGE_ERROR", `Invalid message ID in --id: "${part}".`, ExitCode.USAGE);
    }
    ids.push(n);
  }
  return ids;
}

function parseParseMode(raw: string | boolean | undefined): ParseMode {
  if (raw === undefined || typeof raw === "boolean") {
    return "text";
  }
  const normalized = raw.toLowerCase() === "markdown" ? "md" : raw.toLowerCase();
  if (!VALID_PARSE_MODES.has(normalized as ParseMode)) {
    throw new AppError(
      "USAGE_ERROR",
      `Invalid --parse-mode "${raw}". Allowed: text, md, html.`,
      ExitCode.USAGE,
    );
  }
  return normalized as ParseMode;
}

const COMMON_FLAGS: Record<string, FlagSpec> = {
  json: { type: "boolean" },
  help: { type: "boolean", alias: "h" },
  version: { type: "boolean", alias: "v" },
  socket: { type: "string" },
  token: { type: "string" },
  "no-autostart": { type: "boolean" },
};

function mergeConnectionFlags(
  globalConn: GlobalConnectionFlags,
  flags: Record<string, string | boolean>,
): GlobalConnectionFlags {
  const socket = typeof flags.socket === "string" ? flags.socket : globalConn.socket;
  const token = typeof flags.token === "string" ? flags.token : globalConn.token;
  const noAutostart = Boolean(flags["no-autostart"]) || Boolean(globalConn.noAutostart);
  return {
    ...(socket !== undefined ? { socket } : {}),
    ...(token !== undefined ? { token } : {}),
    ...(noAutostart ? { noAutostart: true } : {}),
  };
}

export function parseCliArgs(argv: string[]): ParsedCommand {
  if (argv.length === 0) {
    return { kind: "help", json: false };
  }

  // Extract global flags before the subcommand so `tg --json --socket ... list-chats` works seamlessly.
  let jsonGlobal = false;
  let helpRequested = false;
  let versionRequested = false;
  const globalConn: GlobalConnectionFlags = {};
  let commandIndex = -1;

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") break;
    if (token === "--json") {
      jsonGlobal = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      helpRequested = true;
      continue;
    }
    if (token === "--version" || token === "-v") {
      versionRequested = true;
      continue;
    }
    if (token === "--no-autostart") {
      globalConn.noAutostart = true;
      continue;
    }
    if (token === "--socket" || token.startsWith("--socket=")) {
      const value = token.startsWith("--socket=") ? token.slice("--socket=".length) : argv[++i];
      if (value === undefined) {
        throw new AppError("USAGE_ERROR", "Option --socket requires a value.", ExitCode.USAGE);
      }
      globalConn.socket = value;
      continue;
    }
    if (token === "--token" || token.startsWith("--token=")) {
      const value = token.startsWith("--token=") ? token.slice("--token=".length) : argv[++i];
      if (value === undefined) {
        throw new AppError("USAGE_ERROR", "Option --token requires a value.", ExitCode.USAGE);
      }
      globalConn.token = value;
      continue;
    }
    if (!token.startsWith("-")) {
      commandIndex = i;
      break;
    }
    throw new AppError("USAGE_ERROR", `Unknown global option: ${token}`, ExitCode.USAGE);
  }

  if (commandIndex === -1) {
    if (versionRequested) {
      return { kind: "version", json: jsonGlobal };
    }
    return { kind: "help", json: jsonGlobal };
  }

  const rawCmd = argv[commandIndex]!;
  if (rawCmd === "help") {
    const target = argv[commandIndex + 1];
    const mapped = target ? COMMAND_ALIASES[target] : undefined;
    if (target && !mapped) {
      throw new AppError("USAGE_ERROR", `Unknown command: ${target}`, ExitCode.USAGE);
    }
    return { kind: "help", command: mapped, json: jsonGlobal };
  }

  const command = COMMAND_ALIASES[rawCmd];
  if (!command) {
    throw new AppError(
      "USAGE_ERROR",
      `Unknown command: "${rawCmd}". Run \`tg --help\` to see available commands.`,
      ExitCode.USAGE,
    );
  }

  const rest = argv.slice(commandIndex + 1);
  if (helpRequested || rest.includes("--help") || rest.includes("-h")) {
    const json = jsonGlobal || rest.includes("--json");
    return { kind: "help", command, json };
  }

  switch (command) {
    case "status": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        check: { type: "boolean" },
        ping: { type: "boolean" },
        "no-start": { type: "boolean" },
      });
      if (positionals.length > 0) {
        throw new AppError("USAGE_ERROR", `Unexpected argument: ${positionals[0]}`, ExitCode.USAGE);
      }
      return {
        kind: "status",
        json: jsonGlobal || Boolean(flags.json),
        check: Boolean(flags.check || flags.ping),
        noStart: Boolean(flags["no-start"]),
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "list-chats": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        limit: { type: "string", alias: "n" },
        offset: { type: "string" },
        type: { type: "string", alias: "t" },
        query: { type: "string", alias: "q" },
        archived: { type: "boolean" },
        unread: { type: "boolean" },
      });
      if (positionals.length > 0) {
        throw new AppError("USAGE_ERROR", `Unexpected argument: ${positionals[0]}`, ExitCode.USAGE);
      }
      const rawType = typeof flags.type === "string" ? flags.type.toLowerCase() : "all";
      if (!VALID_CHAT_TYPES.has(rawType as ChatTypeFilter)) {
        throw new AppError(
          "USAGE_ERROR",
          `Invalid --type "${rawType}". Allowed: all, user, bot, group, channel.`,
          ExitCode.USAGE,
        );
      }
      return {
        kind: "list-chats",
        json: jsonGlobal || Boolean(flags.json),
        limit: parseIntFlag(flags.limit, "limit", 1, 500) ?? 30,
        offset: parseIntFlag(flags.offset, "offset", 0) ?? 0,
        type: rawType as ChatTypeFilter,
        query: typeof flags.query === "string" ? flags.query : undefined,
        archived: Boolean(flags.archived),
        unread: Boolean(flags.unread),
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "read": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        limit: { type: "string", alias: "n" },
        before: { type: "string" },
        "offset-id": { type: "string" },
        after: { type: "string" },
        "min-id": { type: "string" },
        id: { type: "string" },
        reverse: { type: "boolean" },
        "mark-read": { type: "boolean" },
      });
      const chat = positionals[0];
      if (!chat) {
        throw new AppError(
          "USAGE_ERROR",
          "Missing required <chat> argument. Usage: tg read <chat> [options]",
          ExitCode.USAGE,
        );
      }
      if (positionals.length > 1) {
        throw new AppError("USAGE_ERROR", `Unexpected argument: ${positionals[1]}`, ExitCode.USAGE);
      }
      const before =
        parseIntFlag(flags.before, "before", 1) ?? parseIntFlag(flags["offset-id"], "offset-id", 1);
      const after =
        parseIntFlag(flags.after, "after", 0) ?? parseIntFlag(flags["min-id"], "min-id", 0);
      return {
        kind: "read",
        json: jsonGlobal || Boolean(flags.json),
        chat,
        limit: parseIntFlag(flags.limit, "limit", 1, 200) ?? 20,
        before,
        after,
        ids: parseIdList(flags.id),
        reverse: Boolean(flags.reverse),
        markRead: Boolean(flags["mark-read"]),
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "search": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        chat: { type: "string", alias: "c" },
        limit: { type: "string", alias: "n" },
        from: { type: "string" },
        before: { type: "string" },
        filter: { type: "string" },
      });
      const filterRaw = typeof flags.filter === "string" ? flags.filter.toLowerCase() : undefined;
      if (filterRaw && !VALID_FILTERS.has(filterRaw as SearchMediaFilter)) {
        throw new AppError(
          "USAGE_ERROR",
          `Invalid --filter "${filterRaw}". Allowed: photo, video, document, audio, voice, url, gif.`,
          ExitCode.USAGE,
        );
      }
      const query = positionals.join(" ").trim();
      if (!query && !filterRaw) {
        throw new AppError(
          "USAGE_ERROR",
          "Missing <query> argument (or pass --filter). Usage: tg search <query> [--chat <chat>]",
          ExitCode.USAGE,
        );
      }
      return {
        kind: "search",
        json: jsonGlobal || Boolean(flags.json),
        query,
        chat: typeof flags.chat === "string" ? flags.chat : undefined,
        limit: parseIntFlag(flags.limit, "limit", 1, 100) ?? 20,
        from: typeof flags.from === "string" ? flags.from : undefined,
        before: parseIntFlag(flags.before, "before", 1),
        filter: filterRaw as SearchMediaFilter | undefined,
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "send": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        stdin: { type: "boolean" },
        "reply-to": { type: "string" },
        "parse-mode": { type: "string" },
        silent: { type: "boolean" },
        "no-preview": { type: "boolean" },
      });
      const chat = positionals[0];
      if (!chat) {
        throw new AppError(
          "USAGE_ERROR",
          "Missing required <chat> argument. Usage: tg send <chat> <text> [options]",
          ExitCode.USAGE,
        );
      }
      const restText = positionals.slice(1).join(" ");
      const useStdin = Boolean(flags.stdin) || restText === "-";
      if (!useStdin && !restText) {
        throw new AppError(
          "USAGE_ERROR",
          "Missing message <text> (or pass --stdin / `-`). Usage: tg send <chat> <text>",
          ExitCode.USAGE,
        );
      }
      return {
        kind: "send",
        json: jsonGlobal || Boolean(flags.json),
        chat,
        text: useStdin ? undefined : restText,
        stdin: useStdin,
        replyTo: parseIntFlag(flags["reply-to"], "reply-to", 1),
        parseMode: parseParseMode(flags["parse-mode"]),
        silent: Boolean(flags.silent),
        noPreview: Boolean(flags["no-preview"]),
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "send-file": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        caption: { type: "string", alias: "c" },
        "reply-to": { type: "string" },
        "parse-mode": { type: "string" },
        document: { type: "boolean" },
        "force-document": { type: "boolean" },
        voice: { type: "boolean" },
        silent: { type: "boolean" },
      });
      const chat = positionals[0];
      const filePath = positionals[1];
      if (!chat || !filePath) {
        throw new AppError(
          "USAGE_ERROR",
          "Missing required arguments. Usage: tg send-file <chat> <file> [options]",
          ExitCode.USAGE,
        );
      }
      if (positionals.length > 2) {
        throw new AppError("USAGE_ERROR", `Unexpected argument: ${positionals[2]}`, ExitCode.USAGE);
      }
      return {
        kind: "send-file",
        json: jsonGlobal || Boolean(flags.json),
        chat,
        filePath,
        caption: typeof flags.caption === "string" ? flags.caption : undefined,
        replyTo: parseIntFlag(flags["reply-to"], "reply-to", 1),
        parseMode: parseParseMode(flags["parse-mode"]),
        forceDocument: Boolean(flags.document || flags["force-document"]),
        voice: Boolean(flags.voice),
        silent: Boolean(flags.silent),
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "download": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        out: { type: "string", alias: "o" },
        overwrite: { type: "boolean" },
      });
      const chat = positionals[0];
      const rawMsgId = positionals[1];
      if (!chat || !rawMsgId) {
        throw new AppError(
          "USAGE_ERROR",
          "Missing required arguments. Usage: tg download <chat> <message-id> [--out <path>]",
          ExitCode.USAGE,
        );
      }
      if (positionals.length > 2) {
        throw new AppError("USAGE_ERROR", `Unexpected argument: ${positionals[2]}`, ExitCode.USAGE);
      }
      const messageId = Number(rawMsgId);
      if (!Number.isInteger(messageId) || messageId <= 0) {
        throw new AppError(
          "USAGE_ERROR",
          `Invalid <message-id>: "${rawMsgId}". Must be a positive integer.`,
          ExitCode.USAGE,
        );
      }
      return {
        kind: "download",
        json: jsonGlobal || Boolean(flags.json),
        chat,
        messageId,
        outputPath: typeof flags.out === "string" ? flags.out : undefined,
        overwrite: Boolean(flags.overwrite),
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "login": {
      const { flags, positionals } = parseTokens(rest, {
        ...COMMON_FLAGS,
        phone: { type: "string" },
        force: { type: "boolean" },
      });
      if (positionals.length > 0) {
        throw new AppError("USAGE_ERROR", `Unexpected argument: ${positionals[0]}`, ExitCode.USAGE);
      }
      return {
        kind: "login",
        json: jsonGlobal || Boolean(flags.json),
        phone: typeof flags.phone === "string" ? flags.phone : undefined,
        force: Boolean(flags.force),
        ...mergeConnectionFlags(globalConn, flags),
      };
    }

    case "daemon": {
      const { flags, positionals } = parseTokens(rest, COMMON_FLAGS);
      const action = positionals[0];
      if (action !== "start" && action !== "stop" && action !== "status") {
        throw new AppError("USAGE_ERROR", "Usage: tg daemon <start|stop|status>", ExitCode.USAGE);
      }
      if (positionals.length > 1) {
        throw new AppError("USAGE_ERROR", `Unexpected argument: ${positionals[1]}`, ExitCode.USAGE);
      }
      return {
        kind: "daemon",
        json: jsonGlobal || Boolean(flags.json),
        action,
        ...mergeConnectionFlags(globalConn, flags),
      };
    }
  }
}
