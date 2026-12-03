import type { CommandName } from "./args.js";
import type { AppError } from "./errors.js";
import type { LoginResult } from "./login.js";
import type {
  DownloadResult,
  ListChatsResult,
  MessageSummary,
  ReadResult,
  SearchResult,
  SendFileResult,
  SendResult,
  StatusResult,
} from "./protocol.js";
import { VERSION } from "./version.js";

function formatDuration(ms: number | null): string {
  if (ms === null) return "-";
  const secs = Math.floor(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const remSecs = secs % 60;
  if (mins < 60) return `${mins}m ${remSecs}s`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

function formatBytes(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function formatShortDate(iso: string | null): string {
  if (!iso) return "-";
  return iso.replace("T", " ").replace(/\.\d{3}Z$/, "Z");
}

function formatUserLabel(user: StatusResult["user"]): string {
  if (!user) return "unknown";
  const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
  const handle = user.username ? `@${user.username}` : "";
  return [name, handle, `(id: ${user.id})`].filter(Boolean).join(" ");
}

function formatMessageLine(msg: MessageSummary, showChat = false): string {
  const parts: string[] = [];
  parts.push(`#${msg.id}`);
  parts.push(`[${formatShortDate(msg.date)}]`);
  if (showChat && (msg.chatTitle || msg.chatId)) {
    const label = msg.chatTitle ? `${msg.chatTitle} (${msg.chatId ?? "?"})` : String(msg.chatId);
    parts.push(`{${label}}`);
  }
  const sender =
    msg.senderName ??
    (msg.senderUsername ? `@${msg.senderUsername}` : msg.out ? "me" : (msg.senderId ?? "unknown"));
  parts.push(`${sender}:`);
  if (msg.replyToId) {
    parts.push(`(reply #${msg.replyToId})`);
  }

  const body: string[] = [];
  if (msg.media) {
    const meta = [msg.media.type, msg.media.fileName, formatBytes(msg.media.size)]
      .filter(Boolean)
      .join(", ");
    body.push(`[${meta}]`);
  }
  if (msg.text) {
    body.push(msg.text.replace(/\r?\n/g, " \\n "));
  }
  parts.push(body.join(" ") || "(empty)");
  return parts.join(" ");
}

export function formatStatusText(result: StatusResult): string {
  const lines = [
    `Daemon:    ${result.running ? `running (pid ${result.pid})` : "stopped"}`,
    `Connected: ${result.connected ? "yes" : "no"}`,
    `Account:   ${result.user ? formatUserLabel(result.user) : "-"}`,
    `Uptime:    ${formatDuration(result.uptimeMs)}`,
    `Idle TTL:  ${formatDuration(result.idleTimeoutMs)}${
      result.idleRemainingMs !== null
        ? ` (${formatDuration(result.idleRemainingMs)} remaining)`
        : ""
    }`,
    `IPC:       ${result.socketPath}`,
    `Version:   ${result.version}`,
  ];
  return lines.join("\n");
}

export function formatListChatsText(result: ListChatsResult): string {
  if (result.chats.length === 0) {
    return "No chats matched.";
  }
  const lines = result.chats.map((chat) => {
    const unread = chat.unreadCount > 0 ? ` [${chat.unreadCount} unread]` : "";
    const handle = chat.username ? ` @${chat.username}` : "";
    const pin = chat.pinned ? " *" : "";
    const preview = chat.lastMessageText ? ` — ${chat.lastMessageText}` : "";
    return `${chat.id.padEnd(15)} ${chat.type.padEnd(10)} ${chat.title}${handle}${pin}${unread}${preview}`;
  });
  lines.push(`\nShowing ${result.count} of ${result.totalMatched} matched chat(s).`);
  return lines.join("\n");
}

export function formatReadText(result: ReadResult): string {
  const header = `Chat: ${result.chat.title} (${result.chat.id}, ${result.chat.type}) — ${result.count} message(s)`;
  if (result.messages.length === 0) {
    return `${header}\nNo messages found.`;
  }
  return [header, ...result.messages.map((m) => formatMessageLine(m, false))].join("\n");
}

export function formatSearchText(result: SearchResult): string {
  const scope = result.chat ? `${result.chat.title} (${result.chat.id})` : "all chats";
  const header = `Search "${result.query}" in ${scope} — ${result.count} match(es)`;
  if (result.messages.length === 0) {
    return `${header}\nNo matching messages.`;
  }
  return [
    header,
    ...result.messages.map((m) => formatMessageLine(m, result.scope === "global")),
  ].join("\n");
}

export function formatSendText(result: SendResult): string {
  return `Sent message #${result.messageId} to ${result.chatTitle} (${result.chatId}) at ${formatShortDate(result.date)}.`;
}

export function formatSendFileText(result: SendFileResult): string {
  return `Sent file "${result.fileName}" (${formatBytes(result.fileSize)}) as message #${result.messageId} to ${result.chatTitle} (${result.chatId}).`;
}

export function formatDownloadText(result: DownloadResult): string {
  return `Downloaded ${result.mediaType} (${formatBytes(result.size)}) from message #${result.messageId} to ${result.path}`;
}

export function formatLoginText(result: LoginResult): string {
  const status = result.reusedExisting
    ? "Existing Telegram session is already valid."
    : `Saved new Telegram session to ${result.sessionPath}.`;
  return `${status}\nAccount: ${formatUserLabel(result.user)}`;
}

export function formatErrorOutput(err: AppError, json: boolean): string {
  if (json) {
    return JSON.stringify({ ok: false, error: err.toJSON() }, null, 2);
  }
  return `Error [${err.code}]: ${err.message}`;
}

export function formatHelp(command?: CommandName): string {
  if (!command) {
    return `tg v${VERSION} — Minimal Telegram userbot CLI backed by a persistent local MTProto daemon

Usage:
  tg [global options] <command> [command options]

Commands:
  status        Show daemon & Telegram connection status (auto-starts daemon)
  list-chats    List Telegram chats/dialogs (aliases: chats, ls)
  read          Read messages from a chat
  search        Search messages globally or within a chat
  send          Send a text message to a chat
  send-file     Send a file or media to a chat
  download      Download media from a message (alias: dl)
  login         Create or verify a Telegram session interactively
  daemon        Manage the local daemon (start | stop | status)

Global Options:
  --json              Output machine-readable JSON (errors as JSON on stderr)
  --socket <path>     Connect directly to an external daemon socket/pipe (no auto-start)
  --token <token>     IPC auth token for external daemon (falls back to TG_DAEMON_TOKEN)
  --no-autostart      Attach to an already running daemon without auto-spawning
  -h, --help          Show help for tg or a specific command
  -v, --version       Show version

Environment Variables:
  TELEGRAM_API_ID         Telegram API ID (required for managed daemon & login)
  TELEGRAM_API_HASH       Telegram API hash (required for managed daemon & login)
  TELEGRAM_SESSION_PATH   Path to GramJS StringSession file (default: ~/.tg/session)
  TG_SOCKET_PATH          IPC socket/pipe path override (required in external daemon mode)
  TG_DAEMON_TOKEN         IPC auth token for external daemon (enables attach-only mode)
  TG_EXTERNAL_DAEMON      Set to "1" or "true" to attach to an external daemon without auto-start
  TG_IDLE_TIMEOUT_MS      Daemon idle auto-shutdown timeout in ms (default: 600000)
  TG_CONNECT_TIMEOUT_MS   Daemon startup wait timeout in ms (default: 20000)
  TG_REQUEST_TIMEOUT_MS   IPC request timeout in ms (default: 120000)
  TELEGRAM_USE_WSS        Set to "true" to connect over port 443 WSS

Exit Codes:
  0  Success
  1  General / Telegram API error
  2  Usage / invalid arguments / missing configuration
  3  Authentication required or failed (run \`tg login\`)
  4  Not found (chat, message, media, or file) / target exists
  5  Telegram rate limit (FLOOD_WAIT)
  6  Daemon / IPC communication error

Run \`tg <command> --help\` for detailed command options.`;
  }

  switch (command) {
    case "status":
      return `Usage: tg status [options]

Show daemon state, MTProto connection state, and logged-in account info.

Options:
  --check, --ping  Verify live account status via Telegram API (getMe)
  --no-start       Check status without auto-starting the daemon
  --json           Output JSON`;

    case "list-chats":
      return `Usage: tg list-chats [options]

List Telegram dialogs (chats, groups, channels, bots).

Options:
  -n, --limit <n>     Maximum number of chats to return (default: 30, max: 500)
  --offset <n>        Skip the first <n> matched chats (default: 0)
  -t, --type <type>   Filter by type: all | user | bot | group | channel
  -q, --query <text>  Filter chats by title, username, or ID substring
  --unread            Only show chats with unread messages
  --archived          List archived chats instead of main folder
  --json              Output JSON`;

    case "read":
      return `Usage: tg read <chat> [options]

Read messages from a chat. <chat> can be "me", @username, numeric ID (e.g. -1001234567890), or exact title.

Options:
  -n, --limit <n>     Number of messages to fetch (default: 20, max: 200)
  --before <msgId>    Fetch messages older than <msgId> (alias: --offset-id)
  --after <msgId>     Fetch messages newer than <msgId> (alias: --min-id)
  --id <id[,id...]>   Fetch specific message ID(s)
  --reverse           Return messages oldest-first
  --mark-read         Mark fetched chat messages as read (off by default)
  --json              Output JSON`;

    case "search":
      return `Usage: tg search <query> [options]

Search messages globally across all chats or inside a specific chat.

Options:
  -c, --chat <chat>   Restrict search to a single chat
  -n, --limit <n>     Maximum number of matches (default: 20, max: 100)
  --from <user>       Filter by sender (when searching inside a chat)
  --before <msgId>    Fetch matches older than <msgId>
  --filter <kind>     Media filter: photo | video | document | audio | voice | url | gif
  --json              Output JSON`;

    case "send":
      return `Usage: tg send <chat> <text> [options]

Send a text message to a chat. Pass "-" or --stdin to read message text from stdin.

Options:
  --stdin                 Read message text from stdin
  --reply-to <msgId>      Reply to a specific message ID
  --parse-mode <mode>     Formatting mode: text (default) | md | html
  --silent                Send without notification sound
  --no-preview            Disable link previews
  --json                  Output JSON`;

    case "send-file":
      return `Usage: tg send-file <chat> <file> [options]

Upload and send a local file or media to a chat.

Options:
  -c, --caption <text>    Optional caption
  --reply-to <msgId>      Reply to a specific message ID
  --parse-mode <mode>     Caption formatting: text (default) | md | html
  --document              Send as uncompressed document (alias: --force-document)
  --voice                 Send audio file as a voice note
  --silent                Send without notification sound
  --json                  Output JSON`;

    case "download":
      return `Usage: tg download <chat> <message-id> [options]

Download media attached to a specific message.

Options:
  -o, --out <path>    Destination file path or directory (default: current directory)
  --overwrite         Overwrite destination file if it already exists
  --json              Output JSON`;

    case "login":
      return `Usage: tg login [options]

Interactively sign in with phone number, verification code, and optional 2FA password,
saving a GramJS StringSession to TELEGRAM_SESSION_PATH (default: ~/.tg/session).

Options:
  --phone <number>    Phone number in international format (skips phone prompt)
  --force             Overwrite an existing valid session
  --json              Output JSON`;

    case "daemon":
      return `Usage: tg daemon <start|stop|status> [options]

Manage the persistent local MTProto daemon.

Actions:
  start   Start the daemon if not already running and connect to Telegram
  stop    Gracefully stop the running daemon
  status  Inspect daemon status without auto-starting it`;
  }
}
