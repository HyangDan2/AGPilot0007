export const MCP_PROTOCOL_VERSION = '2025-03-26' as const;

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
  type: 'object';
  properties: Record<string, Record<string, unknown>>;
  required?: string[];
  additionalProperties?: boolean;
}

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: McpJsonSchema;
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

export interface McpToolCallResult {
  content: McpToolContent[];
  isError?: boolean;
  structuredContent?: unknown;
}

export interface McpServerInfo {
  name: 'hd2lab-film-studio';
  version: '2.0.0';
}

export const FILM_STUDIO_SERVER_INFO: McpServerInfo = {
  name: 'hd2lab-film-studio',
  version: '2.0.0',
};

export interface McpServerCapabilities {
  tools: Record<string, never>;
  resources: Record<string, never>;
}

export interface McpInitializeResult {
  protocolVersion: typeof MCP_PROTOCOL_VERSION;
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
