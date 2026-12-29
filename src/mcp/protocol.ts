/**
 * MCPilot0001-aligned Model Context Protocol (MCP) types & constants.
 * Primary target: MCP Specification `2025-11-25` (with version gating down to `2025-03-26`).
 */

export const MCP_PROTOCOL_VERSION = '2025-11-25' as const;
export const MCP_SUPPORTED_VERSIONS = [
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
  '2024-10-07',
] as const;

export type McpProtocolVersion = (typeof MCP_SUPPORTED_VERSIONS)[number];

export const JSON_SCHEMA_DRAFT_2020_12 = 'https://json-schema.org/draft/2020-12/schema' as const;
export const MCP_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
export const MCP_MAX_SCHEMA_BYTES = 65_536;

export const PARSE_ERROR = -32700 as const;
export const INVALID_REQUEST = -32600 as const;
export const METHOD_NOT_FOUND = -32601 as const;
export const INVALID_PARAMS = -32602 as const;
export const INTERNAL_ERROR = -32603 as const;

export const JSON_RPC_ERROR_CODES = {
  PARSE_ERROR,
  INVALID_REQUEST,
  METHOD_NOT_FOUND,
  INVALID_PARAMS,
  INTERNAL_ERROR,
} as const;

export type JsonRpcErrorCode =
  (typeof JSON_RPC_ERROR_CODES)[keyof typeof JSON_RPC_ERROR_CODES];

export type JsonRpcId = string | number | null;

export interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcError {
  code: number;
  message: string;
  data?: unknown;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: JsonRpcId;
  result?: unknown;
  error?: JsonRpcError;
}

export interface McpJsonSchema {
  $schema?: typeof JSON_SCHEMA_DRAFT_2020_12;
  type: 'object';
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: McpJsonSchema;
  outputSchema?: McpJsonSchema;
  annotations?: McpToolAnnotations;
}

export interface McpResourceDefinition {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType: string;
  text: string;
}

export interface McpTextContent {
  type: 'text';
  text: string;
}

export type McpToolContent = McpTextContent;

export interface McpToolCallResult<Output = unknown> {
  content: McpToolContent[];
  isError?: boolean;
  structuredContent?: Output;
}

/** Matches MCPilot0001 `@mcpilot/sdk` `ExecutionContext` contract. */
export interface McpExecutionContext {
  requestId: string;
  jsonRpcId: JsonRpcId;
  sessionId?: string;
  transport: 'stdio' | 'http' | 'browser';
  protocolVersion: string;
  clientInfo?: { name: string; version: string };
  moduleId: string;
  toolName: string;
  signal: AbortSignal;
  deadlineEpochMs: number;
  state: Map<string, unknown>;
  session: Map<string, unknown>;
}

/** Matches MCPilot0001 `@mcpilot/sdk` `defineTool` output contract. */
export interface McpModuleTool<Input = Record<string, unknown>, Output = unknown>
  extends McpToolDefinition {
  timeoutMs?: number;
  handler: (
    input: Input,
    ctx: McpExecutionContext,
  ) => McpToolCallResult<Output> | Promise<McpToolCallResult<Output>>;
}

/** Matches MCPilot0001 `@mcpilot/sdk` `defineModule` output contract. */
export interface McpModuleDefinition {
  id: string;
  name: string;
  version: string;
  description?: string;
  tools: readonly McpModuleTool[];
}

export const FILM_STUDIO_MCP_DISPLAY_NAME = 'Film Studio MCP' as const;

export interface McpServerInfo {
  name: 'Film Studio MCP';
  version: '2.0.0';
}

export const FILM_STUDIO_SERVER_INFO: McpServerInfo = {
  name: FILM_STUDIO_MCP_DISPLAY_NAME,
  version: '2.0.0',
};

export interface McpServerCapabilities {
  tools: { listChanged?: boolean };
  resources: Record<string, never>;
}

export interface McpInitializeResult {
  protocolVersion: McpProtocolVersion;
  capabilities: McpServerCapabilities;
  serverInfo: McpServerInfo;
}

export const MCP_POSTMESSAGE_REQUEST_CHANNEL = 'hd2lab-mcp' as const;
export const MCP_POSTMESSAGE_RESPONSE_CHANNEL = 'hd2lab-mcp-response' as const;

export interface McpPostMessageRequestEnvelope {
  channel: typeof MCP_POSTMESSAGE_REQUEST_CHANNEL;
  payload: JsonRpcRequest;
}

export interface McpPostMessageResponseEnvelope {
  channel: typeof MCP_POSTMESSAGE_RESPONSE_CHANNEL;
  payload: JsonRpcResponse;
}

/**
 * Per MCPilot0001 `05-mcp-protocol-reference.md` §8:
 * `2025-11-25` and `2025-06-18` expose `outputSchema` and `structuredContent`;
 * `2025-03-26` and earlier omit `outputSchema` in discovery while keeping internal validation.
 */
export function supportsOutputSchema(version: string): boolean {
  return version === '2025-11-25' || version === '2025-06-18';
}
