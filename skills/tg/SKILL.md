---
name: tg
description: Use the `tg` CLI for Telegram userbot operations (checking status, listing chats, reading/searching messages, sending messages or files, and downloading media) instead of an MCP server.
---

# Using `tg` (Telegram CLI)

Use the `tg` CLI whenever the user asks to read, search, download from, or send content to Telegram.
`tg` connects to a local auto-starting MTProto daemon, so repeated calls are fast and share one warm connection.

## When to Call `tg`

- **Inspect chats or find a chat ID**: `tg list-chats --json [--query <text>] [--unread] [--type user|group|channel|bot]`
- **Read recent messages**: `tg read <chat> -n 20 --json` (`<chat>` accepts `me`, `@username`, numeric ID like `-1001234567890`, or exact title)
- **Find messages by text or media type**: `tg search "<query>" [--chat <chat>] [--filter photo|video|document|audio|voice|url|gif] --json`
- **Download media from a message**: `tg download <chat> <message-id> -o <path> --json`
- **Send a text message**: `tg send <chat> "<text>" --json` (or pipe multi-line text with `tg send <chat> - --json`)
- **Send a file**: `tg send-file <chat> <file-path> [--caption "<text>"] [--document] --json`
- **Verify connection / account**: `tg status --json`
- **Stop background daemon if requested**: `tg daemon stop`

## Rules for Agents

1. **Always pass `--json`** when parsing results programmatically.
2. **Confirm before sending to external chats**: Reading (`status`, `list-chats`, `read`, `search`, `download`) and writing to Saved Messages (`me`) are safe when requested; always confirm recipient and content with the user before sending messages or files to other people, groups, or channels unless explicitly instructed.
3. **Never touch read state unintentionally**: `tg read` is strictly read-only unless you pass `--mark-read`.
4. **Never log or echo secrets**: Do not print `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, or the contents of `TELEGRAM_SESSION_PATH`.
5. **Handle exit codes**:
   - `2`: invalid arguments or missing `TELEGRAM_API_ID` / `TELEGRAM_API_HASH`
   - `3`: missing or expired session — ask the user to run `tg login` interactively
   - `4`: chat/message/file not found (run `tg list-chats` to look up exact chat ID)
   - `5`: Telegram `FLOOD_WAIT` — respect `error.details.retryAfterSeconds` before retrying
   - `6`: daemon/IPC error — retry once or run `tg daemon stop` then re-run
