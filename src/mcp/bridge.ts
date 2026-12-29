import {
  FILM_STUDIO_SERVER_INFO,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  MCP_POSTMESSAGE_REQUEST_CHANNEL,
  MCP_POSTMESSAGE_RESPONSE_CHANNEL,
  MCP_PROTOCOL_VERSION,
  MCP_SUPPORTED_VERSIONS,
  METHOD_NOT_FOUND,
  supportsOutputSchema,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpExecutionContext,
  type McpInitializeResult,
  type McpModuleDefinition,
  type McpModuleTool,
  type McpProtocolVersion,
  type McpToolCallResult,
  type McpToolDefinition,
} from './protocol';
import {
  FILM_STUDIO_MCP_RESOURCES,
  readMcpResource,
  registerProDevelopAdapter,
} from './tools';
import { filmStudioMcpModule } from './module';
import { useProDevelopStore } from '../stores/proDevelopStore';

function rpcSuccess(id: JsonRpcId, result: unknown): JsonRpcResponse {
  return { jsonrpc: '2.0', id, result };
}

function rpcError(id: JsonRpcId, code: number, message: string, data?: unknown): JsonRpcResponse {
  return {
    jsonrpc: '2.0',
    id,
    error: data === undefined ? { code, message } : { code, message, data },
  };
}

function ensureLiveProDevelopAdapter(): void {
  registerProDevelopAdapter({
    getProDevelop: () => useProDevelopStore.getState().settings,
    setProDevelop: (next) => useProDevelopStore.getState().setAll(next),
    resetProDevelop: () => useProDevelopStore.getState().resetAll(),
  });
}

function negotiateVersion(requested: unknown): McpProtocolVersion {
  if (typeof requested === 'string' && (MCP_SUPPORTED_VERSIONS as readonly string[]).includes(requested)) {
    return requested as McpProtocolVersion;
  }
  return MCP_PROTOCOL_VERSION;
}

/**
 * MCPilot0001-aligned in-browser JSON-RPC 2.0 Model Context Protocol server
 * for HD2Lab Film Studio (`2025-11-25` primary, version-gated down to `2025-03-26`).
 * All operations run 100% locally with zero server uploads.
 */
export class FilmStudioMcpServer {
  readonly module: McpModuleDefinition = filmStudioMcpModule;
  private readonly toolIndex = new Map<string, McpModuleTool>();
  private readonly sessionState = new Map<string, unknown>();
  private negotiatedVersion: McpProtocolVersion = MCP_PROTOCOL_VERSION;
  private requestCounter = 0;

  constructor(mod: McpModuleDefinition = filmStudioMcpModule) {
    this.module = mod;
    ensureLiveProDevelopAdapter();
    for (const tool of mod.tools) {
      this.toolIndex.set(tool.name, tool);
    }
  }

  getProtocolVersion(): McpProtocolVersion {
    return this.negotiatedVersion;
  }

  listTools(version: string = this.negotiatedVersion): McpToolDefinition[] {
    const includeOutputSchema = supportsOutputSchema(version);
    return this.module.tools.map((tool) => {
      const def: McpToolDefinition = {
        name: tool.name,
        ...(tool.title ? { title: tool.title } : {}),
        description: tool.description,
        inputSchema: tool.inputSchema,
        ...(includeOutputSchema && tool.outputSchema ? { outputSchema: tool.outputSchema } : {}),
        ...(tool.annotations ? { annotations: tool.annotations } : {}),
      };
      return def;
    });
  }

  async callTool(
    name: string,
    args: Record<string, unknown> = {},
    jsonRpcId: JsonRpcId = null,
  ): Promise<McpToolCallResult | null> {
    const tool = this.toolIndex.get(name);
    if (!tool) return null;

    const controller = new AbortController();
    const timeoutMs = tool.timeoutMs ?? 10_000;
    const ctx: McpExecutionContext = {
      requestId: `fs-${++this.requestCounter}`,
      jsonRpcId,
      transport: 'browser',
      protocolVersion: this.negotiatedVersion,
      moduleId: this.module.id,
      toolName: tool.name,
      signal: controller.signal,
      deadlineEpochMs: Date.now() + timeoutMs,
      state: new Map<string, unknown>(),
      session: this.sessionState,
    };

    try {
      const raw = await tool.handler(args, ctx);
      if (!supportsOutputSchema(this.negotiatedVersion) && 'structuredContent' in raw) {
        return { content: raw.content, ...(raw.isError ? { isError: true } : {}) };
      }
      return raw;
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              code: 'TOOL_HANDLER_ERROR',
              message: err instanceof Error ? err.message : String(err),
            }),
          },
        ],
      };
    }
  }

  async handleMessage(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id: JsonRpcId = req?.id ?? null;

    if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return rpcError(id, INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request.');
    }

    try {
      switch (req.method) {
        case 'initialize': {
          this.negotiatedVersion = negotiateVersion(req.params?.protocolVersion);
          const result: McpInitializeResult = {
            protocolVersion: this.negotiatedVersion,
            capabilities: { tools: { listChanged: false }, resources: {} },
            serverInfo: FILM_STUDIO_SERVER_INFO,
          };
          return rpcSuccess(id, result);
        }

        case 'notifications/initialized':
        case 'ping':
          return rpcSuccess(id, {});

        case 'tools/list':
          return rpcSuccess(id, { tools: this.listTools(this.negotiatedVersion) });

        case 'tools/call': {
          const params = req.params;
          if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
            return rpcError(id, INVALID_PARAMS, 'tools/call requires params.name (string).');
          }
          const rawArgs = params.arguments;
          if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
            return rpcError(id, INVALID_PARAMS, 'tools/call params.arguments must be an object.');
          }
          const toolResult = await this.callTool(
            params.name,
            (rawArgs as Record<string, unknown> | undefined) ?? {},
            id,
          );
          // Per MCPilot0001 05-mcp-protocol-reference.md §5: unknown tool → JSON-RPC -32602.
          if (toolResult === null) {
            return rpcError(id, INVALID_PARAMS, `Unknown tool: ${params.name}`);
          }
          return rpcSuccess(id, toolResult);
        }

        case 'resources/list':
          return rpcSuccess(id, { resources: FILM_STUDIO_MCP_RESOURCES });

        case 'resources/read': {
          const uri = req.params?.uri;
          if (typeof uri !== 'string' || !uri.trim()) {
            return rpcError(id, INVALID_PARAMS, 'resources/read requires params.uri (string).');
          }
          const content = readMcpResource(uri);
          if (!content) {
            return rpcError(id, INVALID_PARAMS, `Unknown resource URI: "${uri}".`);
          }
          return rpcSuccess(id, { contents: [content] });
        }

        default:
          return rpcError(id, METHOD_NOT_FOUND, `Method not found: "${req.method}".`);
      }
    } catch (err) {
      return rpcError(
        id,
        INTERNAL_ERROR,
        err instanceof Error ? err.message : String(err),
      );
    }
  }
}

export interface WindowFilmStudioMcpBridge {
  readonly server: FilmStudioMcpServer;
  readonly module: McpModuleDefinition;
  handleMessage: (req: JsonRpcRequest) => Promise<JsonRpcResponse>;
  listTools: () => McpToolDefinition[];
  callTool: (name: string, args?: Record<string, unknown>) => Promise<McpToolCallResult | null>;
}

declare global {
  interface Window {
    __FILM_STUDIO_MCP__?: WindowFilmStudioMcpBridge;
  }
}

/**
 * Installs the local MCPilot0001-aligned MCP bridge on `window.__FILM_STUDIO_MCP__`
 * and listens for same-origin `postMessage` JSON-RPC 2.0 envelopes on channel `hd2lab-mcp`.
 */
export function installWindowMcpBridge(targetWindow: Window = window): () => void {
  const server = new FilmStudioMcpServer();
  const bridge: WindowFilmStudioMcpBridge = {
    server,
    module: server.module,
    handleMessage: (req) => server.handleMessage(req),
    listTools: () => server.listTools(),
    callTool: (name, args = {}) => server.callTool(name, args),
  };

  targetWindow.__FILM_STUDIO_MCP__ = bridge;

  const onMessage = (event: MessageEvent) => {
    if (event.origin && targetWindow.location?.origin && event.origin !== targetWindow.location.origin) {
      return;
    }
    const data = event.data as { channel?: unknown; payload?: JsonRpcRequest } | null;
    if (!data || typeof data !== 'object' || data.channel !== MCP_POSTMESSAGE_REQUEST_CHANNEL) {
      return;
    }
    void server.handleMessage(data.payload as JsonRpcRequest).then((response) => {
      const replyTarget = (event.source as Window | null) ?? targetWindow;
      const origin = event.origin || '*';
      replyTarget?.postMessage(
        { channel: MCP_POSTMESSAGE_RESPONSE_CHANNEL, payload: response },
        origin,
      );
    });
  };

  targetWindow.addEventListener('message', onMessage);

  return () => {
    targetWindow.removeEventListener('message', onMessage);
    if (targetWindow.__FILM_STUDIO_MCP__ === bridge) {
      delete targetWindow.__FILM_STUDIO_MCP__;
    }
  };
}
