import { mkdir, open, stat, unlink } from "node:fs/promises";
import { basename, dirname, extname, join, posix, resolve } from "node:path";
import bigInt from "big-integer";
import { TelegramClient } from "telegram";
import { getPeerId } from "telegram/Utils.js";
import { LogLevel, Logger } from "telegram/extensions/Logger.js";
import { StringSession } from "telegram/sessions/index.js";
import type { Dialog } from "telegram/tl/custom/dialog.js";
import { Api } from "telegram/tl/index.js";
import type { TelegramAuthConfig } from "./config.js";
import { AppError, ExitCode, normalizeError } from "./errors.js";
import type {
  ChatSummary,
  ChatType,
  ChatTypeFilter,
  DownloadParams,
  DownloadResult,
  ListChatsParams,
  ListChatsResult,
  MediaSummary,
  MessageSummary,
  ParseMode,
  ReadParams,
  ReadResult,
  SearchMediaFilter,
  SearchParams,
  SearchResult,
  SendFileParams,
  SendFileResult,
  SendParams,
  SendResult,
  StatusParams,
  UserSummary,
} from "./protocol.js";
import { readSessionFile } from "./session.js";

export interface TelegramConnectionStatus {
  connected: boolean;
  user: UserSummary | null;
}

export interface ITelegramService {
  ensureConnected(): Promise<void>;
  disconnect(): Promise<void>;
  status(params: StatusParams): Promise<TelegramConnectionStatus>;
  listChats(params: ListChatsParams): Promise<ListChatsResult>;
  read(params: ReadParams): Promise<ReadResult>;
  search(params: SearchParams): Promise<SearchResult>;
  send(params: SendParams): Promise<SendResult>;
  sendFile(params: SendFileParams): Promise<SendFileResult>;
  download(params: DownloadParams): Promise<DownloadResult>;
}

const MIME_TO_EXT: Record<string, string> = {
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/gif": ".gif",
  "image/webp": ".webp",
  "video/mp4": ".mp4",
  "video/webm": ".webm",
  "audio/ogg": ".ogg",
  "audio/mpeg": ".mp3",
  "audio/mp4": ".m4a",
  "application/pdf": ".pdf",
  "application/zip": ".zip",
  "text/plain": ".txt",
  "application/json": ".json",
};

export function sanitizeFileName(rawName: string): string {
  const base = posix.basename(rawName.replace(/\\/g, "/")).trim();
  const cleaned = base
    .replace(/[<>:"/\\|?*]/g, "_")
    .replace(/\.+$/g, "")
    .trim();
  return cleaned || "download.bin";
}

export function inferDownloadFileName(
  chatId: string,
  messageId: number,
  media: MediaSummary,
): string {
  if (media.fileName) {
    return sanitizeFileName(media.fileName);
  }
  const extFromMime = media.mimeType ? MIME_TO_EXT[media.mimeType.toLowerCase()] : undefined;
  const fallbackExt =
    extFromMime ??
    (media.type === "photo"
      ? ".jpg"
      : media.type === "voice"
        ? ".ogg"
        : media.type === "video" || media.type === "video_note"
          ? ".mp4"
          : media.type === "audio"
            ? ".mp3"
            : media.type === "sticker"
              ? ".webp"
              : ".bin");
  const safeChat = chatId.replace(/[^a-zA-Z0-9_-]/g, "");
  return sanitizeFileName(`tg_${safeChat}_${messageId}${fallbackExt}`);
}

export function classifyEntityType(entity: unknown): ChatType {
  if (entity instanceof Api.User) {
    return entity.bot ? "bot" : "user";
  }
  if (entity instanceof Api.Channel) {
    return entity.megagroup ? "supergroup" : "channel";
  }
  if (entity instanceof Api.Chat || entity instanceof Api.ChatForbidden) {
    return "group";
  }
  const obj = entity as Record<string, unknown> | null | undefined;
  if (obj?.className === "User") {
    return obj.bot ? "bot" : "user";
  }
  if (obj?.className === "Channel") {
    return obj.megagroup ? "supergroup" : "channel";
  }
  return "group";
}

export function formatEntityTitle(entity: unknown): string {
  if (!entity || typeof entity !== "object") {
    return "Unknown";
  }
  const obj = entity as Record<string, unknown>;
  if (typeof obj.title === "string" && obj.title.trim()) {
    return obj.title.trim();
  }
  const first = typeof obj.firstName === "string" ? obj.firstName.trim() : "";
  const last = typeof obj.lastName === "string" ? obj.lastName.trim() : "";
  const full = [first, last].filter(Boolean).join(" ");
  if (full) {
    return full;
  }
  if (typeof obj.username === "string" && obj.username.trim()) {
    return `@${obj.username.trim()}`;
  }
  if (obj.id !== undefined) {
    return String(obj.id);
  }
  return "Unknown";
}

export function extractUsername(entity: unknown): string | null {
  if (!entity || typeof entity !== "object") {
    return null;
  }
  const obj = entity as Record<string, unknown>;
  if (typeof obj.username === "string" && obj.username.trim()) {
    return obj.username.trim();
  }
  const usernames = obj.usernames;
  if (Array.isArray(usernames)) {
    for (const item of usernames) {
      if (
        item &&
        typeof item === "object" &&
        typeof (item as Record<string, unknown>).username === "string"
      ) {
        return ((item as Record<string, unknown>).username as string).trim();
      }
    }
  }
  return null;
}

export function formatUserSummary(user: Api.User): UserSummary {
  return {
    id: user.id.toString(),
    username: extractUsername(user),
    firstName: user.firstName ?? null,
    lastName: user.lastName ?? null,
    isBot: Boolean(user.bot),
    isPremium: Boolean(user.premium),
  };
}

export function summarizeMedia(media: Api.TypeMessageMedia | undefined): MediaSummary | null {
  if (!media || media instanceof Api.MessageMediaEmpty) {
    return null;
  }

  if (media instanceof Api.MessageMediaPhoto) {
    let largestSize: number | null = null;
    if (media.photo instanceof Api.Photo && Array.isArray(media.photo.sizes)) {
      for (const s of media.photo.sizes) {
        if ("size" in s && typeof s.size === "number") {
          largestSize = largestSize === null ? s.size : Math.max(largestSize, s.size);
        }
      }
    }
    return {
      type: "photo",
      fileName: null,
      mimeType: "image/jpeg",
      size: largestSize,
      downloadable: Boolean(media.photo instanceof Api.Photo),
    };
  }

  if (media instanceof Api.MessageMediaDocument) {
    const doc = media.document;
    if (!(doc instanceof Api.Document)) {
      return {
        type: "document",
        fileName: null,
        mimeType: null,
        size: null,
        downloadable: false,
      };
    }

    let type = "document";
    let fileName: string | null = null;

    for (const attr of doc.attributes ?? []) {
      if (attr instanceof Api.DocumentAttributeFilename && attr.fileName) {
        fileName = attr.fileName;
      } else if (attr instanceof Api.DocumentAttributeSticker) {
        type = "sticker";
      } else if (attr instanceof Api.DocumentAttributeAnimated) {
        type = "gif";
      } else if (attr instanceof Api.DocumentAttributeVideo) {
        type = attr.roundMessage ? "video_note" : "video";
      } else if (attr instanceof Api.DocumentAttributeAudio) {
        type = attr.voice ? "voice" : "audio";
      }
    }

    const sizeNum = doc.size !== undefined ? Number(doc.size.toString()) : null;
    return {
      type,
      fileName,
      mimeType: doc.mimeType ?? null,
      size: Number.isFinite(sizeNum) ? sizeNum : null,
      downloadable: true,
    };
  }

  if (media instanceof Api.MessageMediaWebPage) {
    return {
      type: "webpage",
      fileName: null,
      mimeType: null,
      size: null,
      downloadable: false,
    };
  }

  if (media instanceof Api.MessageMediaPoll) {
    return {
      type: "poll",
      fileName: null,
      mimeType: null,
      size: null,
      downloadable: false,
    };
  }

  if (media instanceof Api.MessageMediaGeo || media instanceof Api.MessageMediaGeoLive) {
    return {
      type: "location",
      fileName: null,
      mimeType: null,
      size: null,
      downloadable: false,
    };
  }

  if (media instanceof Api.MessageMediaContact) {
    return {
      type: "contact",
      fileName: null,
      mimeType: null,
      size: null,
      downloadable: false,
    };
  }

  return {
    type: media.className.replace(/^MessageMedia/, "").toLowerCase() || "other",
    fileName: null,
    mimeType: null,
    size: null,
    downloadable: false,
  };
}

export function mapSearchFilter(filter?: SearchMediaFilter): Api.TypeMessagesFilter | undefined {
  switch (filter) {
    case "photo":
      return new Api.InputMessagesFilterPhotos();
    case "video":
      return new Api.InputMessagesFilterVideo();
    case "document":
      return new Api.InputMessagesFilterDocument();
    case "audio":
      return new Api.InputMessagesFilterMusic();
    case "voice":
      return new Api.InputMessagesFilterVoice();
    case "url":
      return new Api.InputMessagesFilterUrl();
    case "gif":
      return new Api.InputMessagesFilterGif();
    default:
      return undefined;
  }
}

export function mapParseMode(mode?: ParseMode): "markdown" | "html" | undefined {
  if (mode === "md") return "markdown";
  if (mode === "html") return "html";
  return undefined;
}

export function truncatePreview(text: string | undefined | null, maxLen = 120): string | null {
  if (!text) return null;
  const singleLine = text.replace(/\s+/g, " ").trim();
  if (!singleLine) return null;
  return singleLine.length > maxLen ? `${singleLine.slice(0, maxLen - 1)}…` : singleLine;
}

export function matchesChatTypeFilter(chatType: ChatType, filter: ChatTypeFilter): boolean {
  if (filter === "all") return true;
  if (filter === "group") return chatType === "group" || chatType === "supergroup";
  return chatType === filter;
}

export function filterChats(chats: ChatSummary[], params: ListChatsParams): ChatSummary[] {
  const typeFilter = params.type ?? "all";
  const queryLower = params.query?.trim().toLowerCase();

  return chats.filter((chat) => {
    if (!matchesChatTypeFilter(chat.type, typeFilter)) {
      return false;
    }
    if (params.unread && chat.unreadCount <= 0) {
      return false;
    }
    if (queryLower) {
      const hay = `${chat.title} ${chat.username ?? ""} ${chat.id}`.toLowerCase();
      if (!hay.includes(queryLower)) {
        return false;
      }
    }
    return true;
  });
}

function toIsoDate(unixSeconds: number | undefined): string {
  if (typeof unixSeconds !== "number" || !Number.isFinite(unixSeconds)) {
    return new Date(0).toISOString();
  }
  return new Date(unixSeconds * 1000).toISOString();
}

function formatMessage(msg: Api.Message, includeChat = false): MessageSummary {
  const sender = msg.sender;
  const senderId = msg.senderId ? msg.senderId.toString() : null;
  const senderName = sender ? formatEntityTitle(sender) : null;
  const senderUsername = sender ? extractUsername(sender) : null;

  let replyToId: number | null = null;
  if (
    msg.replyTo &&
    "replyToMsgId" in msg.replyTo &&
    typeof msg.replyTo.replyToMsgId === "number"
  ) {
    replyToId = msg.replyTo.replyToMsgId;
  }

  const base: MessageSummary = {
    id: msg.id,
    date: toIsoDate(msg.date),
    edited: typeof msg.editDate === "number" ? toIsoDate(msg.editDate) : null,
    senderId,
    senderName,
    senderUsername,
    out: Boolean(msg.out),
    text: msg.message ?? "",
    replyToId,
    media: summarizeMedia(msg.media),
    views: typeof msg.views === "number" ? msg.views : null,
    forwards: typeof msg.forwards === "number" ? msg.forwards : null,
  };

  if (includeChat) {
    const chat = msg.chat;
    const chatId =
      msg.chatId !== undefined
        ? msg.chatId.toString()
        : msg.peerId
          ? getPeerId(msg.peerId)
          : undefined;
    base.chatId = chatId;
    base.chatTitle = chat ? formatEntityTitle(chat) : null;
  }

  return base;
}

function toLogger(level: TelegramAuthConfig["logLevel"]): Logger {
  const map: Record<TelegramAuthConfig["logLevel"], LogLevel> = {
    none: LogLevel.NONE,
    error: LogLevel.ERROR,
    warn: LogLevel.WARN,
    info: LogLevel.INFO,
    debug: LogLevel.DEBUG,
  };
  return new Logger(map[level]);
}

function formatDialog(dialog: Dialog): ChatSummary {
  const entity = dialog.entity;
  const id = dialog.id ? dialog.id.toString() : entity ? getPeerId(entity) : "0";
  const type = classifyEntityType(entity);
  const title = dialog.title?.trim() || formatEntityTitle(entity);
  const username = extractUsername(entity);
  const lastMsg = dialog.message;

  return {
    id,
    title,
    type,
    username,
    unreadCount: dialog.unreadCount ?? 0,
    pinned: Boolean(dialog.pinned),
    archived: Boolean(dialog.archived),
    lastMessageId: lastMsg ? lastMsg.id : null,
    lastMessageDate: lastMsg ? toIsoDate(lastMsg.date) : null,
    lastMessageText: lastMsg
      ? (truncatePreview(lastMsg.message) ??
        (lastMsg.media ? `[${summarizeMedia(lastMsg.media)?.type ?? "media"}]` : null))
      : null,
  };
}

export class GramJsTelegramService implements ITelegramService {
  private readonly auth: TelegramAuthConfig;
  private client: TelegramClient | null = null;
  private connectPromise: Promise<void> | null = null;
  private cachedMe: UserSummary | null = null;
  private dialogsWarmed = false;
  private cachedDialogs: ChatSummary[] = [];

  constructor(auth: TelegramAuthConfig) {
    this.auth = auth;
  }

  async ensureConnected(): Promise<void> {
    if (this.client?.connected && this.cachedMe) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }
    this.connectPromise = this.connectInternal().finally(() => {
      this.connectPromise = null;
    });
    return this.connectPromise;
  }

  private async connectInternal(): Promise<void> {
    const sessionString = await readSessionFile(this.auth.sessionPath);
    if (!sessionString) {
      throw new AppError(
        "AUTH_REQUIRED",
        "No Telegram session found. Run `tg login` to create a session file.",
        ExitCode.AUTH,
      );
    }

    if (!this.client) {
      this.client = new TelegramClient(
        new StringSession(sessionString),
        this.auth.apiId,
        this.auth.apiHash,
        {
          connectionRetries: 3,
          retryDelay: 1000,
          useWSS: this.auth.useWss,
          baseLogger: toLogger(this.auth.logLevel),
        },
      );
      this.client.setParseMode(undefined);
    }

    try {
      if (!this.client.connected) {
        await this.client.connect();
      }
      const authorized = await this.client.checkAuthorization();
      if (!authorized) {
        await this.disconnect();
        throw new AppError(
          "AUTH_REQUIRED",
          "Telegram session is not authorized. Run `tg login --force` to authenticate.",
          ExitCode.AUTH,
        );
      }
      const me = await this.client.getMe();
      if (me instanceof Api.User) {
        this.cachedMe = formatUserSummary(me);
      }
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async disconnect(): Promise<void> {
    const client = this.client;
    this.client = null;
    this.cachedMe = null;
    this.dialogsWarmed = false;
    this.cachedDialogs = [];
    if (client) {
      try {
        await client.disconnect();
      } catch {
        // Ignore disconnect errors during shutdown.
      }
      try {
        await client.destroy();
      } catch {
        // Ignore destroy errors during shutdown.
      }
    }
  }

  private requireClient(): TelegramClient {
    if (!this.client) {
      throw new AppError("DAEMON_ERROR", "Telegram client is not initialized.", ExitCode.DAEMON);
    }
    return this.client;
  }

  private async warmDialogsCache(): Promise<void> {
    if (this.dialogsWarmed) return;
    const client = this.requireClient();
    const dialogs = await client.getDialogs({ limit: 250 });
    this.cachedDialogs = dialogs.map(formatDialog);
    this.dialogsWarmed = true;
  }

  private async resolvePeer(target: string): Promise<{
    entity: unknown;
    id: string;
    title: string;
    type: ChatType;
    username: string | null;
  }> {
    const client = this.requireClient();
    const trimmed = target.trim();
    if (!trimmed) {
      throw new AppError("USAGE_ERROR", "Chat identifier cannot be empty.", ExitCode.USAGE);
    }

    const lower = trimmed.toLowerCase();
    if (lower === "me" || lower === "self" || lower === "saved") {
      const me = await client.getEntity("me");
      return {
        entity: me,
        id: getPeerId(me),
        title: "Saved Messages",
        type: "user",
        username: extractUsername(me),
      };
    }

    // Numeric peer ID (positive user ID, negative chat ID, or -100 channel ID)
    if (/^-?\d+$/.test(trimmed)) {
      const peerNum = bigInt(trimmed);
      try {
        const entity = await client.getEntity(peerNum);
        return {
          entity,
          id: getPeerId(entity),
          title: formatEntityTitle(entity),
          type: classifyEntityType(entity),
          username: extractUsername(entity),
        };
      } catch {
        // StringSession does not persist entity access hashes; warm dialog cache and retry once.
        await this.warmDialogsCache();
        try {
          const entity = await client.getEntity(peerNum);
          return {
            entity,
            id: getPeerId(entity),
            title: formatEntityTitle(entity),
            type: classifyEntityType(entity),
            username: extractUsername(entity),
          };
        } catch (err) {
          throw normalizeError(err);
        }
      }
    }

    // Username or phone number
    try {
      const entity = await client.getEntity(trimmed);
      return {
        entity,
        id: getPeerId(entity),
        title: formatEntityTitle(entity),
        type: classifyEntityType(entity),
        username: extractUsername(entity),
      };
    } catch (directErr) {
      // Fallback: exact case-insensitive dialog title match if not prefixed with @ or +
      if (!trimmed.startsWith("@") && !trimmed.startsWith("+")) {
        await this.warmDialogsCache();
        const matches = this.cachedDialogs.filter((d) => d.title.toLowerCase() === lower);
        if (matches.length === 1 && matches[0]) {
          return this.resolvePeer(matches[0].id);
        }
        if (matches.length > 1) {
          throw new AppError(
            "AMBIGUOUS_PEER",
            `Multiple chats match "${trimmed}". Specify a chat ID instead: ${matches.map((m) => `${m.title} (${m.id})`).join(", ")}.`,
            ExitCode.NOT_FOUND,
            { candidates: matches.map((m) => ({ id: m.id, title: m.title, type: m.type })) },
          );
        }
      }
      throw normalizeError(directErr);
    }
  }

  async status(params: StatusParams): Promise<TelegramConnectionStatus> {
    await this.ensureConnected();
    const client = this.requireClient();
    if (params.check || !this.cachedMe) {
      try {
        const me = await client.getMe();
        if (me instanceof Api.User) {
          this.cachedMe = formatUserSummary(me);
        }
      } catch (err) {
        throw normalizeError(err);
      }
    }
    return {
      connected: Boolean(client.connected),
      user: this.cachedMe,
    };
  }

  async listChats(params: ListChatsParams): Promise<ListChatsResult> {
    await this.ensureConnected();
    const client = this.requireClient();
    const limit = Math.min(Math.max(params.limit ?? 30, 1), 500);
    const offset = Math.max(params.offset ?? 0, 0);
    const hasFilter =
      Boolean(params.query?.trim()) ||
      Boolean(params.unread) ||
      (params.type !== undefined && params.type !== "all");
    const fetchLimit = hasFilter
      ? Math.min(500, Math.max(250, (offset + limit) * 3))
      : Math.min(500, offset + limit);

    try {
      const dialogs = await client.getDialogs({
        limit: fetchLimit,
        folder: params.archived ? 1 : 0,
      });
      const formatted = dialogs.map(formatDialog);
      if (!params.archived && formatted.length >= this.cachedDialogs.length) {
        this.cachedDialogs = formatted;
        this.dialogsWarmed = true;
      }
      const matched = filterChats(formatted, params);
      const sliced = matched.slice(offset, offset + limit);
      return {
        chats: sliced,
        count: sliced.length,
        totalMatched: matched.length,
      };
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async read(params: ReadParams): Promise<ReadResult> {
    await this.ensureConnected();
    const client = this.requireClient();
    const peer = await this.resolvePeer(params.chat);
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 200);

    try {
      const messages = params.ids?.length
        ? await client.getMessages(peer.entity as never, { ids: params.ids })
        : await client.getMessages(peer.entity as never, {
            limit,
            offsetId: params.before,
            minId: params.after,
            reverse: params.reverse,
          });

      const formatted = messages
        .filter((m): m is Api.Message => m instanceof Api.Message)
        .map((m) => formatMessage(m, false));

      if (params.markRead) {
        await client.markAsRead(peer.entity as never);
      }

      return {
        chat: {
          id: peer.id,
          title: peer.title,
          type: peer.type,
          username: peer.username,
        },
        messages: formatted,
        count: formatted.length,
      };
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async search(params: SearchParams): Promise<SearchResult> {
    await this.ensureConnected();
    const client = this.requireClient();
    const limit = Math.min(Math.max(params.limit ?? 20, 1), 100);
    const filter = mapSearchFilter(params.filter);

    let peer: Awaited<ReturnType<GramJsTelegramService["resolvePeer"]>> | undefined;
    if (params.chat) {
      peer = await this.resolvePeer(params.chat);
    }

    let fromUser: unknown;
    if (params.from) {
      fromUser = (await this.resolvePeer(params.from)).entity;
    }

    try {
      const rawMessages = await client.getMessages((peer ? peer.entity : undefined) as never, {
        search: params.query,
        limit,
        filter,
        fromUser: fromUser as never,
        offsetId: params.before,
      });

      const formatted = rawMessages
        .filter((m): m is Api.Message => m instanceof Api.Message)
        .map((m) => formatMessage(m, !peer));

      return {
        query: params.query,
        scope: peer ? "chat" : "global",
        ...(peer ? { chat: { id: peer.id, title: peer.title } } : {}),
        messages: formatted,
        count: formatted.length,
      };
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async send(params: SendParams): Promise<SendResult> {
    await this.ensureConnected();
    const client = this.requireClient();
    const peer = await this.resolvePeer(params.chat);

    if (!params.text) {
      throw new AppError("USAGE_ERROR", "Message text cannot be empty.", ExitCode.USAGE);
    }

    try {
      const sent = await client.sendMessage(peer.entity as never, {
        message: params.text,
        replyTo: params.replyTo,
        parseMode: mapParseMode(params.parseMode),
        silent: params.silent,
        linkPreview: params.noPreview ? false : undefined,
      });

      return {
        chatId: peer.id,
        chatTitle: peer.title,
        messageId: sent.id,
        date: toIsoDate(sent.date),
        text: sent.message ?? params.text,
      };
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async sendFile(params: SendFileParams): Promise<SendFileResult> {
    await this.ensureConnected();
    const client = this.requireClient();

    let fileStats: Awaited<ReturnType<typeof stat>>;
    try {
      fileStats = await stat(params.filePath);
    } catch {
      throw new AppError("NOT_FOUND", `File not found: ${params.filePath}`, ExitCode.NOT_FOUND);
    }

    if (!fileStats.isFile()) {
      throw new AppError(
        "USAGE_ERROR",
        `Path is not a regular file: ${params.filePath}`,
        ExitCode.USAGE,
      );
    }

    const peer = await this.resolvePeer(params.chat);

    try {
      const sent = await client.sendFile(peer.entity as never, {
        file: params.filePath,
        caption: params.caption,
        replyTo: params.replyTo,
        parseMode: mapParseMode(params.parseMode),
        forceDocument: params.forceDocument,
        voiceNote: params.voice,
        silent: params.silent,
      });

      return {
        chatId: peer.id,
        chatTitle: peer.title,
        messageId: sent.id,
        date: toIsoDate(sent.date),
        fileName: basename(params.filePath),
        fileSize: fileStats.size,
        caption: params.caption ?? null,
      };
    } catch (err) {
      throw normalizeError(err);
    }
  }

  async download(params: DownloadParams): Promise<DownloadResult> {
    await this.ensureConnected();
    const client = this.requireClient();
    const peer = await this.resolvePeer(params.chat);

    try {
      const messages = await client.getMessages(peer.entity as never, {
        ids: [params.messageId],
      });
      const message = messages.find((m): m is Api.Message => m instanceof Api.Message);
      if (!message) {
        throw new AppError(
          "NOT_FOUND",
          `Message ${params.messageId} not found in chat ${peer.title} (${peer.id}).`,
          ExitCode.NOT_FOUND,
        );
      }

      const media = summarizeMedia(message.media);
      if (!media || !media.downloadable) {
        throw new AppError(
          "NO_MEDIA",
          `Message ${params.messageId} does not contain downloadable media.`,
          ExitCode.NOT_FOUND,
        );
      }

      const inferredName = inferDownloadFileName(peer.id, message.id, media);
      const targetPath = await this.resolveDownloadTarget(
        params.outputPath,
        params.cwd,
        inferredName,
        Boolean(params.overwrite),
      );

      await mkdir(dirname(targetPath), { recursive: true });
      const fileHandle = await open(targetPath, "w");
      let downloadOk = false;
      try {
        const writer = {
          async write(chunk: Buffer | Uint8Array): Promise<void> {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            let offset = 0;
            while (offset < buf.length) {
              const { bytesWritten } = await fileHandle.write(buf, offset, buf.length - offset);
              offset += bytesWritten;
            }
          },
          close(): void {
            // Closed explicitly in the outer finally block after all writes complete.
          },
        };
        await client.downloadMedia(message, { outputFile: writer as never });
        downloadOk = true;
      } finally {
        await fileHandle.close();
        if (!downloadOk) {
          await unlink(targetPath).catch(() => {});
        }
      }

      const writtenStats = await stat(targetPath);
      return {
        chatId: peer.id,
        messageId: message.id,
        path: targetPath,
        size: writtenStats.size,
        mimeType: media.mimeType,
        mediaType: media.type,
      };
    } catch (err) {
      throw normalizeError(err);
    }
  }

  private async resolveDownloadTarget(
    outputPath: string | undefined,
    cwd: string,
    inferredName: string,
    overwrite: boolean,
  ): Promise<string> {
    let targetPath: string;

    if (!outputPath) {
      targetPath = resolve(cwd, inferredName);
    } else {
      const endsWithSep = outputPath.endsWith("/") || outputPath.endsWith("\\");
      const resolvedOut = resolve(cwd, outputPath);
      let isDir = endsWithSep;
      if (!isDir) {
        try {
          const s = await stat(resolvedOut);
          isDir = s.isDirectory();
        } catch {
          isDir = false;
        }
      }
      targetPath = isDir ? join(resolvedOut, inferredName) : resolvedOut;
      if (!isDir && !extname(targetPath) && extname(inferredName)) {
        // Keep exact path the user asked for without silently renaming.
      }
    }

    if (!overwrite) {
      try {
        await stat(targetPath);
        throw new AppError(
          "FILE_EXISTS",
          `Output file already exists: ${targetPath}. Pass --overwrite to replace it.`,
          ExitCode.NOT_FOUND,
        );
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
      }
    }

    return targetPath;
  }
}
