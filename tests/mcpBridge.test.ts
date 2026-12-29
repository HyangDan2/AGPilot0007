import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FilmStudioMcpServer, installWindowMcpBridge } from '../src/mcp/bridge';
import { assertFilmStudioModuleContract, filmStudioMcpModule } from '../src/mcp/module';
import {
  FILM_STUDIO_MCP_DISPLAY_NAME,
  INVALID_PARAMS,
  INVALID_REQUEST,
  JSON_SCHEMA_DRAFT_2020_12,
  MCP_PROTOCOL_VERSION,
  MCP_TOOL_NAME_PATTERN,
  METHOD_NOT_FOUND,
  type McpToolCallResult,
} from '../src/mcp/protocol';
import {
  FILM_STUDIO_MCP_MANIFEST,
  createFilmStudioMcpServer,
  getFilmStudioMcpModule,
} from '../src/mcp/serverEntry';
import { useEditorStore } from '../src/stores/editorStore';
import { useUIStore } from '../src/stores/uiStore';
import { useProDevelopStore } from '../src/stores/proDevelopStore';

describe('MCPilot0001-aligned FilmStudioMcpServer & filmStudioMcpModule', () => {
  let server: FilmStudioMcpServer;

  beforeEach(() => {
    useEditorStore.getState().resetAdjustments();
    useEditorStore.getState().resetGeometry();
    useProDevelopStore.getState().resetAll();
    useUIStore.setState({
      viewMode: 'develop',
      clippingShadows: false,
      clippingHighlights: false,
      wbDropperActive: false,
    });
    server = new FilmStudioMcpServer();
  });

  afterEach(() => {
    delete window.__FILM_STUDIO_MCP__;
  });

  it('passes MCPilot0001 module contract validation (Draft 2020-12, frozen, <=64KiB, naming)', () => {
    expect(() => assertFilmStudioModuleContract(filmStudioMcpModule)).not.toThrow();
    expect(filmStudioMcpModule.id).toBe('film-studio');
    expect(Object.isFrozen(filmStudioMcpModule)).toBe(true);
    expect(filmStudioMcpModule.tools.length).toBe(16);
    for (const tool of filmStudioMcpModule.tools) {
      expect(MCP_TOOL_NAME_PATTERN.test(tool.name)).toBe(true);
      expect(tool.name.startsWith('film_studio_')).toBe(true);
      expect(tool.inputSchema.$schema).toBe(JSON_SCHEMA_DRAFT_2020_12);
      expect(Object.isFrozen(tool.inputSchema)).toBe(true);
    }
  });

  it('negotiates 2025-11-25 by default and gates outputSchema for <=2025-03-26', async () => {
    const initLatest = await server.handleMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    expect(initLatest.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: FILM_STUDIO_MCP_DISPLAY_NAME, version: '2.0.0' },
    });

    const listLatest = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const latestTools = (listLatest.result as { tools: Array<{ outputSchema?: unknown }> }).tools;
    expect(latestTools.every((t) => t.outputSchema !== undefined)).toBe(true);

    // Negotiate 2025-03-26 → outputSchema must be omitted per MCPilot0001 §8
    const initLegacy = await server.handleMessage({
      jsonrpc: '2.0',
      id: 3,
      method: 'initialize',
      params: { protocolVersion: '2025-03-26' },
    });
    expect(initLegacy.result).toMatchObject({ protocolVersion: '2025-03-26' });

    const listLegacy = await server.handleMessage({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    const legacyTools = (listLegacy.result as { tools: Array<{ outputSchema?: unknown }> }).tools;
    expect(legacyTools.every((t) => t.outputSchema === undefined)).toBe(true);
  });

  it('executes live editor tools (film, adjustments, proDevelop, geometry, view, state)', async () => {
    const setFilm = await server.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'film_studio_set_film', arguments: { filmId: 'FS-003' } },
    });
    expect((setFilm.result as McpToolCallResult).isError).toBeUndefined();
    expect(useEditorStore.getState().activeFilmId).toBe('FS-003');

    const setAdj = await server.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'film_studio_set_adjustments', arguments: { exposure: 0.75, contrast: 20 } },
    });
    expect((setAdj.result as McpToolCallResult).isError).toBeUndefined();
    expect(useEditorStore.getState().adjustments.exposure).toBe(0.75);

    const setPro = await server.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'film_studio_set_pro_develop',
        arguments: { presence: { vibrance: 30, clarity: 15, dehaze: 10 } },
      },
    });
    expect((setPro.result as McpToolCallResult).isError).toBeUndefined();
    expect(useProDevelopStore.getState().settings.presence.vibrance).toBe(30);

    const setGeo = await server.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'film_studio_set_geometry', arguments: { rotation: 90, flipHorizontal: true, straighten: 2.5 } },
    });
    expect((setGeo.result as McpToolCallResult).isError).toBeUndefined();
    expect(useEditorStore.getState().geometry.rotation).toBe(90);

    const setView = await server.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'film_studio_set_view', arguments: { viewMode: 'grid', clippingShadows: true } },
    });
    expect((setView.result as McpToolCallResult).isError).toBeUndefined();
    expect(useUIStore.getState().viewMode).toBe('grid');

    const stateRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'film_studio_get_state', arguments: {} },
    });
    expect((stateRes.result as McpToolCallResult).content[0]?.text).toContain('FS-003');
  });

  it('executes pure stateless MCPilot0001 engine tools (WB solver, crop, proDevelop, recipe validation)', async () => {
    const wbRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 40,
      method: 'tools/call',
      params: { name: 'film_studio_solve_wb', arguments: { r: 100, g: 120, b: 160 } },
    });
    const wb = (wbRes.result as McpToolCallResult<{ temperature: number; tint: number }>).structuredContent!;
    expect(wb.temperature).toBeGreaterThan(0);

    const cropRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 41,
      method: 'tools/call',
      params: { name: 'film_studio_compute_crop', arguments: { imageWidth: 3000, imageHeight: 2000, targetRatio: 1 } },
    });
    const crop = (cropRes.result as McpToolCallResult<{ width: number; height: number }>).structuredContent!;
    expect(crop.height).toBeCloseTo(1, 5);
    expect(crop.width).toBeCloseTo(2 / 3, 5);

    const evalRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'film_studio_eval_pro_develop', arguments: { r: 0.5, g: 0.5, b: 0.5 } },
    });
    const px = (evalRes.result as McpToolCallResult<{ r: number; g: number; b: number }>).structuredContent!;
    expect(px).toEqual({ r: 0.5, g: 0.5, b: 0.5 });

    const invalidRecipe = await server.handleMessage({
      jsonrpc: '2.0',
      id: 43,
      method: 'tools/call',
      params: { name: 'film_studio_validate_recipe', arguments: { recipeJson: '{bad json' } },
    });
    expect((invalidRecipe.result as McpToolCallResult).isError).toBe(true);
  });

  it('lists and reads MCP resources and enforces MCPilot0001 JSON-RPC error codes', async () => {
    const listRes = await server.handleMessage({ jsonrpc: '2.0', id: 20, method: 'resources/list' });
    const resources = (listRes.result as { resources: Array<{ uri: string }> }).resources;
    expect(resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining(['filmstudio://state', 'filmstudio://films', 'filmstudio://recipe']),
    );

    const readRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 21,
      method: 'resources/read',
      params: { uri: 'filmstudio://state' },
    });
    expect(readRes.error).toBeUndefined();

    const badReq = await server.handleMessage({ jsonrpc: '1.0' as '2.0', id: 30, method: 'ping' });
    expect(badReq.error?.code).toBe(INVALID_REQUEST);

    const badMethod = await server.handleMessage({ jsonrpc: '2.0', id: 31, method: 'unknown/method' });
    expect(badMethod.error?.code).toBe(METHOD_NOT_FOUND);

    // MCPilot0001 §5: unknown tool returns JSON-RPC -32602
    const unknownTool = await server.handleMessage({
      jsonrpc: '2.0',
      id: 32,
      method: 'tools/call',
      params: { name: 'film_studio_nonexistent', arguments: {} },
    });
    expect(unknownTool.error?.code).toBe(INVALID_PARAMS);
    expect(unknownTool.error?.message).toContain('Unknown tool');
  });

  it('installs and disposes window.__FILM_STUDIO_MCP__ bridge exposing filmStudioMcpModule', async () => {
    const dispose = installWindowMcpBridge(window);
    expect(window.__FILM_STUDIO_MCP__).toBeDefined();
    expect(window.__FILM_STUDIO_MCP__!.module.id).toBe('film-studio');
    expect(window.__FILM_STUDIO_MCP__!.listTools().length).toBe(16);

    const callRes = await window.__FILM_STUDIO_MCP__!.callTool('film_studio_set_film', { filmId: 'FS-005' });
    expect(callRes?.isError).toBeUndefined();
    expect(useEditorStore.getState().activeFilmId).toBe('FS-005');

    dispose();
    expect(window.__FILM_STUDIO_MCP__).toBeUndefined();
  });

  it('exposes standalone Film Studio MCP manifest, server factory, and MCPilot0001 module getter', async () => {
    expect(Object.isFrozen(FILM_STUDIO_MCP_MANIFEST)).toBe(true);
    expect(FILM_STUDIO_MCP_MANIFEST).toEqual({
      id: 'film-studio',
      name: 'Film Studio MCP',
      version: '2.0.0',
      protocolVersion: '2025-11-25',
      transportReady: ['browser', 'stdio', 'http'],
      toolCount: filmStudioMcpModule.tools.length,
      statelessTools: [
        'film_studio_solve_wb',
        'film_studio_compute_crop',
        'film_studio_eval_pro_develop',
        'film_studio_validate_recipe',
      ],
      resourceUris: ['filmstudio://state', 'filmstudio://films', 'filmstudio://recipe'],
    });

    const mod = getFilmStudioMcpModule();
    expect(mod).toBe(filmStudioMcpModule);
    expect(() => assertFilmStudioModuleContract(mod)).not.toThrow();

    const moduleToolNames = new Set(mod.tools.map((t) => t.name));
    for (const statelessName of FILM_STUDIO_MCP_MANIFEST.statelessTools) {
      expect(moduleToolNames.has(statelessName)).toBe(true);
    }

    const standalone = createFilmStudioMcpServer();
    expect(standalone).toBeInstanceOf(FilmStudioMcpServer);
    const initRes = await standalone.handleMessage({
      jsonrpc: '2.0',
      id: 100,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25' },
    });
    expect(initRes.result).toMatchObject({
      protocolVersion: '2025-11-25',
      serverInfo: { name: 'Film Studio MCP', version: '2.0.0' },
    });

    const resourcesRes = await standalone.handleMessage({
      jsonrpc: '2.0',
      id: 101,
      method: 'resources/list',
    });
    const uris = (resourcesRes.result as { resources: Array<{ uri: string }> }).resources.map((r) => r.uri);
    expect(uris).toEqual(expect.arrayContaining([...FILM_STUDIO_MCP_MANIFEST.resourceUris]));
  });
});
