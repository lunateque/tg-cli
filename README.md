# tg-cli

Minimal Telegram userbot CLI backed by a persistent local MTProto daemon (GramJS).

Designed as a fast, low-overhead replacement for large Telegram MCP servers (180+ tools in context): `tg` exposes only the 8 commands used in real workflows while keeping a single warm MTProto connection alive in the background.

## Architecture

```text
  +----------------------+      Local IPC (NDJSON + 256-bit token)      +---------------------------+
  |   tg (thin CLI)      | -------------------------------------------> |   tg daemon (background)  |
  |  Zero GramJS imports |  Windows: \\.\pipe\tg-cli-<scope>            |  1 MTProto TCP connection |
  |  Fast startup (~50ms)|  POSIX:   $XDG_RUNTIME_DIR/tg-cli/<id>.sock  |  Session & entity cache   |
  +----------------------+                                              |  Auto-exits after idle    |
                                                                        +-------------+-------------+
                                                                                      |
                                                                                      v
                                                                               Telegram MTProto
```

- **Thin CLI (`dist/cli.js`)**: Imports only Node.js built-ins and lightweight helpers—never GramJS—so warm calls avoid parsing the MTProto schema.
- **Persistent local daemon (`dist/daemon.js`)**: Auto-starts transparently on the first CLI invocation (with exclusive lock coalescing for concurrent calls), holds one long-lived GramJS MTProto connection and entity cache, and shuts itself down cleanly after an idle timeout (default: 10 minutes). Active file transfers pause the idle timer.
- **Authenticated local IPC**: Uses Windows named pipes (`\\.\pipe\tg-cli-<scope>`) or POSIX Unix domain sockets (`0600` permissions), scoped per OS user + API ID + session path, and authenticated with a per-instance 256-bit random token stored in a private state file.
- **Drop-in session compatibility**: Uses the exact same `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_SESSION_PATH` (GramJS `StringSession`) environment variables as `@overpod/mcp-telegram`.

## Requirements

- Node.js `>= 20`
- Telegram API credentials (`TELEGRAM_API_ID` and `TELEGRAM_API_HASH`) from [my.telegram.org](https://my.telegram.org)

## Installation

```bash
npm install
npm run build
npm link   # installs `tg` on your PATH locally
```

Or run directly after building:

```bash
node dist/cli.js --help
```

## Configuration

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `TELEGRAM_API_ID` | Yes | — | Telegram API ID (positive integer) |
| `TELEGRAM_API_HASH` | Yes | — | Telegram API hash |
| `TELEGRAM_SESSION_PATH` | No | `~/.tg/session` | Path to GramJS `StringSession` file (supports `~`) |
| `TG_IDLE_TIMEOUT_MS` | No | `600000` | Daemon idle auto-shutdown timeout in ms (10 min) |
| `TG_CONNECT_TIMEOUT_MS` | No | `20000` | Max wait for daemon startup in ms |
| `TG_REQUEST_TIMEOUT_MS` | No | `120000` | IPC request timeout in ms |
| `TG_SOCKET_PATH` | No | auto | Override IPC socket or named pipe path (required in external daemon mode) |
| `TG_DAEMON_TOKEN` | No | — | Auth token for an external daemon (enables attach-only mode, no auto-start) |
| `TG_EXTERNAL_DAEMON` | No | `false` | Set `"1"` or `"true"` to attach to an external daemon without auto-spawning |
| `TG_STATE_DIR` | No | OS runtime dir | Override directory for daemon state/lock/log files |
| `TELEGRAM_USE_WSS` | No | `false` | Set `"true"` to connect over port 443 WSS |
| `TELEGRAM_LOG_LEVEL` | No | `none` | GramJS internal log level (`none\|error\|warn\|info\|debug`) |
| `TELEGRAM_2FA_PASSWORD` | No | — | Optional cloud password for non-interactive 2FA during `tg login` |

## Authentication

If you already have a GramJS `StringSession` file (for example from `@overpod/mcp-telegram`), point `TELEGRAM_SESSION_PATH` to it and run `tg status`.

To create a new session interactively:

```bash
export TELEGRAM_API_ID=123456
export TELEGRAM_API_HASH=your_api_hash
export TELEGRAM_SESSION_PATH=~/.tg/session

tg login
```

The session file is written atomically with `0600` permissions on POSIX.

## Commands

All commands accept `--json` (before or after the subcommand) for machine-readable output and `--help` for detailed flags. Negative numeric chat IDs (such as `-1001234567890`) are recognized directly as positional arguments without needing `--`.

### `tg status`

Show daemon status, MTProto connection state, and current Telegram account (auto-starts the daemon unless `--no-start` is passed).

```bash
tg status
tg status --check --json      # force live getMe() verification
tg status --no-start --json   # inspect without starting the daemon
```

### `tg list-chats` (aliases: `chats`, `ls`)

List dialogs (users, bots, groups, supergroups, channels).

```bash
tg list-chats --limit 20
tg list-chats --type group --unread --json
tg list-chats --query "alerts"
tg list-chats --archived
```

### `tg read <chat>`

Read recent messages from a chat. `<chat>` accepts `me` (Saved Messages), `@username`, a numeric ID (`-100...`, `-...`, or positive user ID), or an exact chat title. Read-only by default (does not mark messages as read unless `--mark-read` is explicitly passed).

```bash
tg read me --limit 10
tg read -1001234567890 -n 25 --reverse --json
tg read @username --before 1050 --limit 20
tg read me --id 42,43
```

### `tg search <query>`

Search messages globally across all chats or within a specific chat.

```bash
tg search "deployment" --limit 10
tg search "invoice" --chat -1001234567890 --json
tg search --chat me --filter document --limit 10
```

Supported `--filter` values: `photo`, `video`, `document`, `audio`, `voice`, `url`, `gif`.

### `tg send <chat> <text>`

Send a text message. Plain text is the default parse mode (`--parse-mode text`) so underscores and symbols are not unexpectedly formatted. Use `--stdin` or `-` for multi-line messages.

```bash
tg send me "Build succeeded"
tg send me "**Release** v1.0" --parse-mode md --silent
printf "Line 1\nLine 2\n" | tg send me - --json
tg send me -- "- bullet starting with a dash"
```

### `tg send-file <chat> <file>`

Upload and send a local file (path is resolved from the CLI's current working directory).

```bash
tg send-file me ./report.pdf --caption "Weekly summary"
tg send-file me ./photo.png --document --json
tg send-file me ./note.ogg --voice
```

### `tg download <chat> <message-id>` (alias: `dl`)

Download media attached to a specific message. Refuses to overwrite existing files unless `--overwrite` is set.

```bash
tg download me 42
tg download -1001234567890 105 --out ./downloads/ --json
tg download me 42 --out ./custom-name.pdf --overwrite
```

### `tg daemon <start|stop|status>`

Explicitly manage the background daemon.

```bash
tg daemon start
tg daemon status --json
tg daemon stop
```

## Embedding & External Daemons

`tg-cli` is split into clean subpath exports so other applications can embed the Telegram RPC handler into an existing daemon or attach the `tg` CLI to an external server (in Node, Rust, Go, etc.):

| Subpath | Contents | Loads GramJS? |
| --- | --- | --- |
| `tg-cli/client` | Thin IPC client (`createTgClient`, `invokeTarget`, `sendIpcRequest`, config helpers) | **No** |
| `tg-cli/server` | `DaemonServer`, `createTgRpcHandler`, `handleNdjsonStream`, `attachToServer` | **No** |
| `tg-cli/service` | `GramJsTelegramService`, `ITelegramService`, session storage, entity/media helpers | Yes |
| `tg-cli/protocol` | Wire protocol types, `PROTOCOL_VERSION`, `RPC_METHODS`, `ExitCode` | **No** |
| `tg-cli` | Combined root entrypoint (backwards-compatible) | Yes |

### 1. Embed into an existing Node/TypeScript daemon

Attach the RPC dispatcher directly to your existing `net.Server` (Unix socket / Windows named pipe) or call `dispatcher.dispatch(req)` from an HTTP/WebSocket route:

```ts
import { createServer } from "node:net";
import { attachToServer, createTgRpcHandler } from "tg-cli/server";
import { GramJsTelegramService, loadAuthConfig } from "tg-cli/service";

const service = new GramJsTelegramService(loadAuthConfig(process.env));
const dispatcher = createTgRpcHandler({
  service,
  token: process.env.MY_DAEMON_TOKEN, // omit if outer transport handles auth
  allowShutdown: false,               // protect host daemon from `tg daemon stop`
});

// Option A: expose over an existing net.Server (Unix socket / named pipe)
const server = createServer();
const attached = attachToServer(server, dispatcher);
server.listen("/run/my-app/tg.sock");

// Option B: dispatch directly from HTTP / WS / worker_threads
const response = await dispatcher.dispatch({
  id: "req-1",
  token: process.env.MY_DAEMON_TOKEN,
  method: "list-chats",
  params: { limit: 10 },
});
```

You can also wire any Node `Duplex` stream via `handleNdjsonStream(stream, dispatcher)`.

### 2. Attach `tg` CLI to an external daemon

Point `tg` at an external daemon without requiring `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`, without a state file, and without auto-spawning `dist/daemon.js`:

```bash
# Via environment variables
TG_SOCKET_PATH=/run/my-app/tg.sock TG_DAEMON_TOKEN=secret tg list-chats --json

# Or via CLI flags (usable before or after the subcommand)
tg --socket /run/my-app/tg.sock --token secret read me -n 5 --json

# External daemon without token auth (e.g. 0600 Unix socket)
TG_EXTERNAL_DAEMON=1 TG_SOCKET_PATH=/run/my-app/tg.sock tg status --json

# Managed daemon without auto-spawning if stopped
tg --no-autostart status --json
```

See [`PROTOCOL.md`](PROTOCOL.md) for the complete NDJSON wire specification if you are implementing a compatible server or client in another language.

## JSON Output & Exit Codes

With `--json`:
- Successful commands print a single JSON object to `stdout`.
- Errors print `{ "ok": false, "error": { "code", "exitCode", "message", "details?" } }` to `stderr`.

| Exit Code | Meaning |
| --- | --- |
| `0` | Success |
| `1` | General / Telegram API error |
| `2` | Usage error / invalid arguments / missing environment variables |
| `3` | Authentication required or failed (run `tg login`) |
| `4` | Not found (chat, message, media, local file) or target file already exists |
| `5` | Telegram rate limit (`FLOOD_WAIT`; see `error.details.retryAfterSeconds`) |
| `6` | Daemon startup or IPC communication error |

## Agent Skill

A concise skill instruction file for AI coding agents is included at [`skills/tg/SKILL.md`](skills/tg/SKILL.md).

## Security

- Credentials (`TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_SESSION_PATH`) are read strictly from environment variables at runtime and never written to logs or state files.
- Error messages are sanitized to redact GramJS session strings and hex tokens.
- IPC sockets and runtime state files use private permissions (`0600` / `0700` on POSIX) and require a per-daemon 256-bit random auth token on every request.

## Development

```bash
npm run typecheck
npm run lint
npm run build
npm test
```

## License

[MIT](LICENSE)
