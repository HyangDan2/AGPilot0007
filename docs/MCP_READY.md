# Film Studio — MCPilot0001 MCP Ready Reference

Film Studio implements the **MCPilot0001** Module Contract (`@mcpilot/sdk` `defineModule` / `defineTool` shape) and **MCP Specification `2025-11-25`** (with automatic version gating for `2025-03-26` and earlier), running 100% locally with zero server uploads.

## 1. Entry Points

1. **MCPilot0001 Runtime Module (`src/mcp/module.ts`)**
   ```ts
   import filmStudioMcpModule from './src/mcp/module';
   // Directly compatible with MCPilot0001:
   // const runtime = await McpilotRuntime.create({ config, modules: [filmStudioMcpModule] });
   ```
   - `id`: `'film-studio'`, `name`: `'HD2Lab Film Studio'`, `version`: `'2.0.0'`
   - Tool naming: `{module}_{action}` (`film_studio_*`), validated against `^[a-zA-Z0-9_-]{1,64}$`.
   - JSON Schema Draft 2020-12 (`$schema: "https://json-schema.org/draft/2020-12/schema"`), root `type: "object"`, `additionalProperties: false`, deep-frozen, ≤ 64 KiB per schema, zero remote `$ref`.
2. **Direct Browser Window Bridge (`window.__FILM_STUDIO_MCP__`)**
   - Auto-installed at boot in `src/main.tsx`.
   - Exposes `{ server, module, handleMessage(req), listTools(), callTool(name, args) }`.
3. **Same-Origin `window.postMessage` Bridge**
   - Request envelope: `{ channel: 'hd2lab-mcp', payload: JsonRpcRequest }`
   - Response envelope: `{ channel: 'hd2lab-mcp-response', payload: JsonRpcResponse }`

## 2. Protocol & Error Semantics (`MCPilot0001` §5 & §8)

- **Version Gating**:
  - `2025-11-25` / `2025-06-18`: exposes `outputSchema` in `tools/list` and `structuredContent` + `content` in `tools/call`.
  - `2025-03-26` / `2024-11-05` / `2024-10-07`: omits `outputSchema` and returns TextContent JSON.
- **Errors**:
  - Unregistered tool → JSON-RPC `-32602` (`Unknown tool: <name>`).
  - Invalid arguments / domain errors → `result.isError = true` with structured `{ code, message }` JSON text.

## 3. Exposed MCP Tools (16 Tools)

### Live Studio Tools (12)
- `film_studio_get_state` (`readOnlyHint`)
- `film_studio_list_films` (`readOnlyHint`)
- `film_studio_set_film`
- `film_studio_set_adjustments`
- `film_studio_set_pro_develop`
- `film_studio_set_geometry`
- `film_studio_set_view`
- `film_studio_history`
- `film_studio_snapshot`
- `film_studio_export_recipe` (`readOnlyHint`)
- `film_studio_import_recipe`
- `film_studio_list_resources` (`readOnlyHint`)

### Stateless Pure-Engine Tools (4 — Headless Node / MCPilot0001 Ready)
- `film_studio_solve_wb` (`readOnlyHint`) — neutral gray White Balance solver
- `film_studio_compute_crop` (`readOnlyHint`) — aspect-ratio centered crop geometry
- `film_studio_eval_pro_develop` (`readOnlyHint`) — pure CPU Vibrance / Dehaze / 3-Way Color Grading / Post-Crop Vignette evaluator
- `film_studio_validate_recipe` (`readOnlyHint`) — strict recipe JSON schema v1–v12 validator

## 4. Exposed MCP Resources

- `filmstudio://state`
- `filmstudio://films`
- `filmstudio://recipe`
