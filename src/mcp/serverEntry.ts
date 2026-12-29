import { FilmStudioMcpServer } from './bridge';
import { assertFilmStudioModuleContract, filmStudioMcpModule } from './module';
import {
  FILM_STUDIO_MCP_DISPLAY_NAME,
  MCP_PROTOCOL_VERSION,
  type McpModuleDefinition,
} from './protocol';

export interface FilmStudioMcpManifest {
  readonly id: 'film-studio';
  readonly name: typeof FILM_STUDIO_MCP_DISPLAY_NAME;
  readonly version: '2.0.0';
  readonly protocolVersion: typeof MCP_PROTOCOL_VERSION;
  readonly transportReady: readonly ('browser' | 'stdio' | 'http')[];
  readonly toolCount: number;
  readonly statelessTools: readonly string[];
  readonly resourceUris: readonly string[];
}

/**
 * Standalone server-ready manifest describing the `Film Studio MCP` runtime surface
 * across browser, stdio, and HTTP MCPilot0001 transports (100% local-first, zero uploads).
 */
export const FILM_STUDIO_MCP_MANIFEST: FilmStudioMcpManifest = Object.freeze({
  id: 'film-studio',
  name: FILM_STUDIO_MCP_DISPLAY_NAME,
  version: '2.0.0',
  protocolVersion: MCP_PROTOCOL_VERSION,
  transportReady: Object.freeze(['browser', 'stdio', 'http'] as const),
  toolCount: filmStudioMcpModule.tools.length,
  statelessTools: Object.freeze([
    'film_studio_solve_wb',
    'film_studio_compute_crop',
    'film_studio_eval_pro_develop',
    'film_studio_validate_recipe',
  ] as const),
  resourceUris: Object.freeze([
    'filmstudio://state',
    'filmstudio://films',
    'filmstudio://recipe',
  ] as const),
});

/**
 * Validates the module against the MCPilot0001 contract and returns a configured
 * `FilmStudioMcpServer` instance identifying as `Film Studio MCP`.
 */
export function createFilmStudioMcpServer(): FilmStudioMcpServer {
  assertFilmStudioModuleContract(filmStudioMcpModule);
  return new FilmStudioMcpServer(filmStudioMcpModule);
}

/**
 * Returns the contract-verified MCPilot0001 module definition for direct host loading:
 * `McpilotRuntime.create({ config, modules: [getFilmStudioMcpModule()] })`.
 */
export function getFilmStudioMcpModule(): McpModuleDefinition {
  assertFilmStudioModuleContract(filmStudioMcpModule);
  return filmStudioMcpModule;
}
