export { DaemonServer, type DaemonServerOptions } from "./daemon-server.js";
export {
  AppError,
  type ErrorCode,
  ExitCode,
  type ExitCodeValue,
  normalizeError,
  sanitizeErrorMessage,
  type SerializedError,
} from "./errors.js";
export {
  generateAuthToken,
  isNamedPipe,
  MAX_IPC_LINE_BYTES,
  readNdjsonLines,
  readStateFile,
  verifyAuthToken,
  writeStateFileAtomic,
} from "./ipc.js";
export {
  type DaemonStateFile,
  type IpcErrorResponse,
  type IpcRequest,
  type IpcResponse,
  type IpcSuccessResponse,
  PROTOCOL_VERSION,
  RPC_METHODS,
  type RpcMethod,
  type RpcMethodMap,
  type ShutdownResult,
  type StatusResult,
} from "./protocol.js";
export {
  type AttachedServerHandle,
  attachToServer,
  createTgRpcHandler,
  handleNdjsonStream,
  type NdjsonStreamOptions,
  type RpcDispatchOutcome,
  type TgRpcActivityEvent,
  type TgRpcDispatcher,
  type TgRpcHandlerOptions,
  type TgRpcStatusMetadata,
} from "./rpc-handler.js";
export type { ITelegramService, TelegramConnectionStatus } from "./telegram-service.js";
export { VERSION } from "./version.js";
