# tg-cli IPC Protocol (v1)

This document defines the wire protocol spoken between the `tg` CLI (or `tg-cli/client`) and any compatible daemon—whether the built-in `tg` daemon, an embedded Node/TypeScript host, or an external daemon written in Rust, Go, Python, or another language.

## Transport & Framing

- **Transport**:
  - **Linux / macOS**: Unix domain socket (default `$XDG_RUNTIME_DIR/tg-cli/<scope>.sock` or `$TMPDIR/tg-cli-<uid>/<scope>.sock`, mode `0600`).
  - **Windows**: Named pipe (default `\\.\pipe\tg-cli-<scope>`).
  - Custom endpoint via `--socket <path>` or `TG_SOCKET_PATH`.
- **Framing**: UTF-8 **NDJSON** (one JSON object terminated by `\n` per message).
- **Maximum line size**: `16 MiB` (`16777216` bytes). Lines exceeding this limit receive an `IPC_ERROR` response and the server closes the connection.
- **Connection lifecycle**: Clients may open a connection per request or reuse a connection for multiple newline-delimited requests. Responses are matched by `id`.

## Authentication

When the server is configured with a shared token, every request must include a matching `token` string field compared in constant time.

- **Managed daemon mode**: The daemon generates a random 256-bit hex token and writes it to a private state file (`<scope>.state.json`, mode `0600`) with shape:
  ```json
  {
    "pid": 12345,
    "socketPath": "/run/user/1000/tg-cli/abcdef0123456789.sock",
    "token": "<64-hex-chars>",
    "startedAt": 1735689600000,
    "idleTimeoutMs": 600000,
    "version": "0.1.0"
  }
  ```
- **External / attach-only mode**: No state file is used. The CLI sends `--token` / `TG_DAEMON_TOKEN` (or `""` if omitted when the external server delegates auth to OS socket permissions).
- On token mismatch, the server responds with `code: "UNAUTHORIZED_IPC"`, `exitCode: 6`, and closes the connection.

## Message Envelopes

### Request

```json
{
  "id": "a1b2c3d4e5f60708",
  "token": "<optional-auth-token>",
  "method": "list-chats",
  "params": { "limit": 20 }
}
```

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Caller-generated correlation ID echoed in the response |
| `token` | `string` | Conditional | Shared auth token (required if server enforces token auth) |
| `method` | `string` | Yes | RPC method name (see below) |
| `params` | `object` | Yes | Method-specific parameters object (`{}` if none) |

### Success Response

```json
{
  "id": "a1b2c3d4e5f60708",
  "ok": true,
  "result": { "...": "..." }
}
```

### Error Response

```json
{
  "id": "a1b2c3d4e5f60708",
  "ok": false,
  "error": {
    "code": "NOT_FOUND",
    "exitCode": 4,
    "message": "Peer not found",
    "details": {}
  }
}
```

#### Standard Error Codes & Exit Codes

| `exitCode` | Typical `code` values | Meaning |
| --- | --- | --- |
| `0` | — | Success |
| `1` | `TELEGRAM_ERROR`, `INTERNAL_ERROR` | General / Telegram API failure |
| `2` | `USAGE_ERROR`, `CONFIG_ERROR` | Invalid request/arguments or missing configuration |
| `3` | `AUTH_REQUIRED`, `AUTH_FAILED` | Missing, expired, or unauthorized Telegram session |
| `4` | `NOT_FOUND`, `AMBIGUOUS_PEER`, `NO_MEDIA`, `FILE_EXISTS` | Missing chat/message/media/file or existing output file |
| `5` | `RATE_LIMITED` | Telegram `FLOOD_WAIT` (`details.retryAfterSeconds` set when known) |
| `6` | `DAEMON_ERROR`, `IPC_ERROR`, `UNAUTHORIZED_IPC` | Daemon unavailable, IPC error, auth token mismatch, or remote shutdown disabled |

## RPC Methods

All timestamps are ISO-8601 UTC strings. All Telegram entity IDs are serialized as strings (`"123456"`, `"-1001234567890"`) to avoid 64-bit precision loss.

### `status`

- **Params**: `{ "check"?: boolean }`
- **Result**:
  ```json
  {
    "running": true,
    "connected": true,
    "pid": 12345,
    "version": "0.1.0",
    "uptimeMs": 42000,
    "idleTimeoutMs": 600000,
    "idleRemainingMs": 558000,
    "socketPath": "/run/user/1000/tg-cli/abcdef0123456789.sock",
    "sessionPath": "/home/user/.tg/session",
    "user": {
      "id": "123456789",
      "username": "alice",
      "firstName": "Alice",
      "lastName": null,
      "isBot": false,
      "isPremium": false
    }
  }
  ```

### `list-chats`

- **Params**: `{ "limit"?: number, "offset"?: number, "type"?: "all"|"user"|"bot"|"group"|"channel", "query"?: string, "archived"?: boolean, "unread"?: boolean }`
- **Result**: `{ "chats": ChatSummary[], "count": number, "totalMatched": number }`

### `read`

- **Params**: `{ "chat": string, "limit"?: number, "before"?: number, "after"?: number, "ids"?: number[], "reverse"?: boolean, "markRead"?: boolean }`
- **Result**: `{ "chat": { "id": string, "title": string, "type": ChatType, "username": string | null }, "messages": MessageSummary[], "count": number }`

### `search`

- **Params**: `{ "query": string, "chat"?: string, "limit"?: number, "from"?: string, "before"?: number, "filter"?: "photo"|"video"|"document"|"audio"|"voice"|"url"|"gif" }`
- **Result**: `{ "query": string, "scope": "global" | "chat", "chat"?: { "id": string, "title": string }, "messages": MessageSummary[], "count": number }`

### `send`

- **Params**: `{ "chat": string, "text": string, "replyTo"?: number, "parseMode"?: "text"|"md"|"html", "silent"?: boolean, "noPreview"?: boolean }`
- **Result**: `{ "chatId": string, "chatTitle": string, "messageId": number, "date": string, "text": string }`

### `send-file`

- **Params**: `{ "chat": string, "filePath": string, "caption"?: string, "replyTo"?: number, "parseMode"?: "text"|"md"|"html", "forceDocument"?: boolean, "voice"?: boolean, "silent"?: boolean }`
  - Note: `filePath` is resolved to an absolute path by the CLI before sending over IPC.
- **Result**: `{ "chatId": string, "chatTitle": string, "messageId": number, "date": string, "fileName": string, "fileSize": number, "caption": string | null }`

### `download`

- **Params**: `{ "chat": string, "messageId": number, "outputPath"?: string, "cwd": string, "overwrite"?: boolean }`
- **Result**: `{ "chatId": string, "messageId": number, "path": string, "size": number, "mimeType": string | null, "mediaType": string }`

### `shutdown`

- **Params**: `{}`
- **Result**: `{ "stopped": true, "pid": number }`
- Embedded or externally managed daemons may disable remote shutdown by returning `code: "DAEMON_ERROR"` (`exitCode: 6`).
