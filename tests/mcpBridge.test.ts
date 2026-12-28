import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FilmStudioMcpServer, installWindowMcpBridge } from '../src/mcp/bridge';
import {
  INVALID_PARAMS,
  INVALID_REQUEST,
  MCP_PROTOCOL_VERSION,
  METHOD_NOT_FOUND,
  type McpToolCallResult,
} from '../src/mcp/protocol';
import { useEditorStore } from '../src/stores/editorStore';
import { useUIStore } from '../src/stores/uiStore';
import { useProDevelopStore } from '../src/stores/proDevelopStore';

describe('FilmStudioMcpServer & window MCP bridge', () => {
  let server: FilmStudioMcpServer;

  beforeEach(() => {
    useEditorStore.getState().resetAdjustments();
    useEditorStore.getState().resetGeometry();
    useProDevelopStore.getState().resetAll();
    useUIStore.setState({ viewMode: 'develop', clippingShadows: false, clippingHighlights: false, wbDropperActive: false });
    server = new FilmStudioMcpServer();
  });

  afterEach(() => {
    delete window.__FILM_STUDIO_MCP__;
  });

  it('responds to initialize and ping', async () => {
    const initRes = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize' });
    expect(initRes.error).toBeUndefined();
    expect(initRes.result).toMatchObject({
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: 'hd2lab-film-studio', version: '2.0.0' },
      capabilities: { tools: {}, resources: {} },
    });

    const pingRes = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
    expect(pingRes.error).toBeUndefined();
    expect(pingRes.result).toEqual({});
  });

  it('lists all Film Studio MCP tools with valid JSON schemas', async () => {
    const res = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const tools = (res.result as { tools: Array<{ name: string; inputSchema: { type: string } }> }).tools;
    expect(tools.length).toBeGreaterThanOrEqual(11);
    for (const tool of tools) {
      expect(tool.name).toMatch(/^studio_/);
      expect(tool.inputSchema.type).toBe('object');
    }
  });

  it('executes film, adjustments, proDevelop, geometry, view, and history tools', async () => {
    const filmsRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'studio_list_films', arguments: {} },
    });
    expect((filmsRes.result as McpToolCallResult).isError).toBeUndefined();

    const setFilm = await server.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'studio_set_film', arguments: { filmId: 'FS-003' } },
    });
    expect((setFilm.result as McpToolCallResult).isError).toBeUndefined();
    expect(useEditorStore.getState().activeFilmId).toBe('FS-003');

    const setAdj = await server.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'studio_set_adjustments', arguments: { exposure: 0.75, contrast: 20 } },
    });
    expect((setAdj.result as McpToolCallResult).isError).toBeUndefined();
    expect(useEditorStore.getState().adjustments.exposure).toBe(0.75);
    expect(useEditorStore.getState().adjustments.contrast).toBe(20);

    const setPro = await server.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: {
        name: 'studio_set_pro_develop',
        arguments: { presence: { vibrance: 30, clarity: 15, dehaze: 10 } },
      },
    });
    expect((setPro.result as McpToolCallResult).isError).toBeUndefined();
    expect(useProDevelopStore.getState().settings.presence.vibrance).toBe(30);
    expect(useProDevelopStore.getState().settings.presence.clarity).toBe(15);

    const setGeo = await server.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'studio_set_geometry', arguments: { rotation: 90, flipHorizontal: true, straighten: 2.5 } },
    });
    expect((setGeo.result as McpToolCallResult).isError).toBeUndefined();
    expect(useEditorStore.getState().geometry.rotation).toBe(90);
    expect(useEditorStore.getState().geometry.flipHorizontal).toBe(true);
    expect(useEditorStore.getState().geometry.straighten).toBe(2.5);

    const setView = await server.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'studio_set_view', arguments: { viewMode: 'grid', clippingShadows: true } },
    });
    expect((setView.result as McpToolCallResult).isError).toBeUndefined();
    expect(useUIStore.getState().viewMode).toBe('grid');
    expect(useUIStore.getState().clippingShadows).toBe(true);

    const stateRes = await server.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'studio_get_state', arguments: {} },
    });
    const stateResult = stateRes.result as McpToolCallResult;
    expect(stateResult.isError).toBeUndefined();
    expect(stateResult.content[0]?.text).toContain('FS-003');
  });

  it('lists and reads MCP resources (state, films, recipe)', async () => {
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
    const contents = (readRes.result as { contents: Array<{ uri: string; text: string }> }).contents;
    expect(contents[0]?.uri).toBe('filmstudio://state');
    expect(() => JSON.parse(contents[0]!.text)).not.toThrow();
  });

  it('returns standard JSON-RPC errors for invalid requests, unknown methods, and invalid resources', async () => {
    const badReq = await server.handleMessage({ jsonrpc: '1.0' as '2.0', id: 30, method: 'ping' });
    expect(badReq.error?.code).toBe(INVALID_REQUEST);

    const badMethod = await server.handleMessage({ jsonrpc: '2.0', id: 31, method: 'unknown/method' });
    expect(badMethod.error?.code).toBe(METHOD_NOT_FOUND);

    const badResource = await server.handleMessage({
      jsonrpc: '2.0',
      id: 32,
      method: 'resources/read',
      params: { uri: 'filmstudio://does-not-exist' },
    });
    expect(badResource.error?.code).toBe(INVALID_PARAMS);

    const unknownTool = await server.handleMessage({
      jsonrpc: '2.0',
      id: 33,
      method: 'tools/call',
      params: { name: 'studio_nonexistent', arguments: {} },
    });
    expect((unknownTool.result as McpToolCallResult).isError).toBe(true);
  });

  it('installs and disposes window.__FILM_STUDIO_MCP__ bridge cleanly', async () => {
    const dispose = installWindowMcpBridge(window);
    expect(window.__FILM_STUDIO_MCP__).toBeDefined();
    expect(window.__FILM_STUDIO_MCP__!.listTools().length).toBeGreaterThanOrEqual(11);

    const callRes = await window.__FILM_STUDIO_MCP__!.callTool('studio_set_film', { filmId: 'FS-005' });
    expect(callRes.isError).toBeUndefined();
    expect(useEditorStore.getState().activeFilmId).toBe('FS-005');

    dispose();
    expect(window.__FILM_STUDIO_MCP__).toBeUndefined();
  });
});
