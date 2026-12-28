import {
  FILM_STUDIO_SERVER_INFO,
  INTERNAL_ERROR,
  INVALID_PARAMS,
  INVALID_REQUEST,
  MCP_POSTMESSAGE_REQUEST_CHANNEL,
  MCP_POSTMESSAGE_RESPONSE_CHANNEL,
  MCP_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
  type JsonRpcId,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpInitializeResult,
  type McpToolCallResult,
} from './protocol';
import {
  FILM_STUDIO_MCP_RESOURCES,
  FILM_STUDIO_MCP_TOOLS,
  executeMcpTool,
  readMcpResource,
  registerProDevelopAdapter,
} from './tools';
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

/**
 * In-browser JSON-RPC 2.0 Model Context Protocol (MCP) server for HD2Lab Film Studio.
 * All operations execute 100% locally against client Zustand stores and non-destructive
 * recipe state — zero server uploads or external network calls.
 */
export class FilmStudioMcpServer {
  constructor() {
    ensureLiveProDevelopAdapter();
  }

  async handleMessage(req: JsonRpcRequest): Promise<JsonRpcResponse> {
    const id: JsonRpcId = req?.id ?? null;

    if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0' || typeof req.method !== 'string') {
      return rpcError(id, INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request.');
    }

    try {
      switch (req.method) {
        case 'initialize': {
          const result: McpInitializeResult = {
            protocolVersion: MCP_PROTOCOL_VERSION,
            capabilities: { tools: {}, resources: {} },
            serverInfo: FILM_STUDIO_SERVER_INFO,
          };
          return rpcSuccess(id, result);
        }

        case 'notifications/initialized':
        case 'ping':
          return rpcSuccess(id, {});

        case 'tools/list':
          return rpcSuccess(id, { tools: FILM_STUDIO_MCP_TOOLS });

        case 'tools/call': {
          const params = req.params;
          if (!params || typeof params !== 'object' || typeof params.name !== 'string') {
            return rpcError(id, INVALID_PARAMS, 'tools/call requires params.name (string).');
          }
          const rawArgs = params.arguments;
          if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
            return rpcError(id, INVALID_PARAMS, 'tools/call params.arguments must be an object.');
          }
          const toolResult = await executeMcpTool(
            params.name,
            (rawArgs as Record<string, unknown> | undefined) ?? {},
          );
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
  handleMessage: (req: JsonRpcRequest) => Promise<JsonRpcResponse>;
  listTools: () => typeof FILM_STUDIO_MCP_TOOLS;
  callTool: (name: string, args?: Record<string, unknown>) => Promise<McpToolCallResult>;
}

declare global {
  interface Window {
    __FILM_STUDIO_MCP__?: WindowFilmStudioMcpBridge;
  }
}

/**
 * Installs the local MCP bridge on `window.__FILM_STUDIO_MCP__` and listens for
 * same-origin `postMessage` JSON-RPC 2.0 envelopes on channel `hd2lab-mcp`.
 * Returns a dispose callback to cleanly detach listeners.
 */
export function installWindowMcpBridge(targetWindow: Window = window): () => void {
  const server = new FilmStudioMcpServer();
  const bridge: WindowFilmStudioMcpBridge = {
    server,
    handleMessage: (req) => server.handleMessage(req),
    listTools: () => FILM_STUDIO_MCP_TOOLS,
    callTool: (name, args = {}) => executeMcpTool(name, args),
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
