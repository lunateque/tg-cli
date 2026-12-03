import { type ErrorCode, ExitCode, type ExitCodeValue, type SerializedError } from "./errors.js";

export { ExitCode, type ErrorCode, type ExitCodeValue, type SerializedError };

export const PROTOCOL_VERSION = 1;
export const MAX_IPC_LINE_BYTES = 16 * 1024 * 1024; // 16 MB
export const RPC_METHODS = [
  "status",
  "list-chats",
  "read",
  "search",
  "send",
  "send-file",
  "download",
  "shutdown",
] as const;

export type ChatType = "user" | "bot" | "group" | "supergroup" | "channel";
export type ChatTypeFilter = "all" | "user" | "bot" | "group" | "channel";
export type ParseMode = "text" | "md" | "html";
export type SearchMediaFilter = "photo" | "video" | "document" | "audio" | "voice" | "url" | "gif";

export interface UserSummary {
  id: string;
  username: string | null;
  firstName: string | null;
  lastName: string | null;
  isBot?: boolean;
  isPremium?: boolean;
}

export interface MediaSummary {
  type: string;
  fileName: string | null;
  mimeType: string | null;
  size: number | null;
  downloadable: boolean;
}

export interface ChatSummary {
  id: string;
  title: string;
  type: ChatType;
  username: string | null;
  unreadCount: number;
  pinned: boolean;
  archived: boolean;
  lastMessageId: number | null;
  lastMessageDate: string | null;
  lastMessageText: string | null;
}

export interface MessageSummary {
  id: number;
  chatId?: string;
  chatTitle?: string | null;
  date: string;
  edited: string | null;
  senderId: string | null;
  senderName: string | null;
  senderUsername: string | null;
  out: boolean;
  text: string;
  replyToId: number | null;
  media: MediaSummary | null;
  views: number | null;
  forwards: number | null;
}

export interface StatusParams {
  check?: boolean;
}

export interface StatusResult {
  running: boolean;
  connected: boolean;
  pid: number | null;
  version: string;
  uptimeMs: number | null;
  idleTimeoutMs: number;
  idleRemainingMs: number | null;
  socketPath: string;
  sessionPath: string;
  user: UserSummary | null;
}

export interface ListChatsParams {
  limit?: number;
  offset?: number;
  type?: ChatTypeFilter;
  query?: string;
  archived?: boolean;
  unread?: boolean;
}

export interface ListChatsResult {
  chats: ChatSummary[];
  count: number;
  totalMatched: number;
}

export interface ReadParams {
  chat: string;
  limit?: number;
  before?: number;
  after?: number;
  ids?: number[];
  reverse?: boolean;
  markRead?: boolean;
}

export interface ReadResult {
  chat: {
    id: string;
    title: string;
    type: ChatType;
    username: string | null;
  };
  messages: MessageSummary[];
  count: number;
}

export interface SearchParams {
  query: string;
  chat?: string;
  limit?: number;
  from?: string;
  before?: number;
  filter?: SearchMediaFilter;
}

export interface SearchResult {
  query: string;
  scope: "global" | "chat";
  chat?: {
    id: string;
    title: string;
  };
  messages: MessageSummary[];
  count: number;
}

export interface SendParams {
  chat: string;
  text: string;
  replyTo?: number;
  parseMode?: ParseMode;
  silent?: boolean;
  noPreview?: boolean;
}

export interface SendResult {
  chatId: string;
  chatTitle: string;
  messageId: number;
  date: string;
  text: string;
}

export interface SendFileParams {
  chat: string;
  filePath: string;
  caption?: string;
  replyTo?: number;
  parseMode?: ParseMode;
  forceDocument?: boolean;
  voice?: boolean;
  silent?: boolean;
}

export interface SendFileResult {
  chatId: string;
  chatTitle: string;
  messageId: number;
  date: string;
  fileName: string;
  fileSize: number;
  caption: string | null;
}

export interface DownloadParams {
  chat: string;
  messageId: number;
  outputPath?: string;
  cwd: string;
  overwrite?: boolean;
}

export interface DownloadResult {
  chatId: string;
  messageId: number;
  path: string;
  size: number;
  mimeType: string | null;
  mediaType: string;
}

export interface ShutdownResult {
  stopped: boolean;
  pid: number;
}

export interface RpcMethodMap {
  status: { params: StatusParams; result: StatusResult };
  "list-chats": { params: ListChatsParams; result: ListChatsResult };
  read: { params: ReadParams; result: ReadResult };
  search: { params: SearchParams; result: SearchResult };
  send: { params: SendParams; result: SendResult };
  "send-file": { params: SendFileParams; result: SendFileResult };
  download: { params: DownloadParams; result: DownloadResult };
  shutdown: { params: Record<string, never>; result: ShutdownResult };
}

export type RpcMethod = keyof RpcMethodMap;

export interface IpcRequest<M extends RpcMethod = RpcMethod> {
  id: string;
  token?: string;
  method: M;
  params: RpcMethodMap[M]["params"];
}

export interface IpcSuccessResponse<T = unknown> {
  id: string;
  ok: true;
  result: T;
}

export interface IpcErrorResponse {
  id: string;
  ok: false;
  error: SerializedError;
}

export type IpcResponse<T = unknown> = IpcSuccessResponse<T> | IpcErrorResponse;

export interface DaemonStateFile {
  pid: number;
  socketPath: string;
  token: string;
  startedAt: number;
  idleTimeoutMs: number;
  version: string;
}
