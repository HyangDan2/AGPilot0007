# Film Studio — MCP Ready Protocol & Tool Reference

Film Studio exposes a 100% client-side, local-first **Model Context Protocol (MCP, JSON-RPC 2.0 · `2025-03-26`)** bridge so external MCP hosts, browser extensions, or automation agents can inspect and drive every editing capability without uploading photos to any server.

## 1. Entry Points

1. **Direct Window API (`window.__FILM_STUDIO_MCP__`)**
   - Installed automatically at boot in `src/main.tsx`.
   - Exposes `{ server, handleMessage(req), listTools(), callTool(name, args) }`.
2. **Same-Origin `window.postMessage` Bridge**
   - Request envelope: `{ channel: 'hd2lab-mcp', payload: JsonRpcRequest }`
   - Response envelope: `{ channel: 'hd2lab-mcp-response', payload: JsonRpcResponse }`

## 2. Supported JSON-RPC 2.0 Methods

- `initialize` → returns `{ protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'hd2lab-film-studio', version: '2.0.0' } }`
- `ping`
- `tools/list`
- `tools/call`
- `resources/list`
- `resources/read`

## 3. Exposed MCP Tools (`src/mcp/tools.ts`)

| Tool | Purpose |
| --- | --- |
| `studio_get_state` | Full summary of active photo, film/preset, adjustments, Pro Develop, geometry, curves, Color Lab, sharpening, camera, lens blur, mask layers, history, and UI state |
| `studio_list_films` | Catalog of all 9 Film Profiles, RETRO 90, and Margarine presets |
| `studio_set_film` | Switch active film profile (`FS-001`..`FS-010`) |
| `studio_set_adjustments` | Set global sliders (`exposure`, `contrast`, `highlights`, `shadows`, `whites`, `blacks`, `temperature`, `tint`, `saturation`, `filmStrength`, `grain`, `vignette`) |
| `studio_set_pro_develop` | Control Presence (`vibrance`, `texture`, `clarity`, `dehaze`), 3-Way Color Grading (`shadows`/`midtones`/`highlights` + `blending`/`balance`), Denoise (`luminance`, `color`, `defringe`), and Post-Crop Vignette |
| `studio_set_geometry` | Set crop rect, 90° rotation, straighten (`-45°..+45°`), flip H/V, or reset geometry |
| `studio_set_view` | Control `viewMode` (`develop`/`grid`/`compare`), `compareMode` (`none`/`original`/`split`), `theme`, clipping indicators, and WB eyedropper |
| `studio_history` | `undo`, `redo`, `jump` (by index), or `reset_all` |
| `studio_snapshot` | `list`, `create`, `apply`, `delete` per-photo non-destructive snapshots |
| `studio_export_recipe` | Serialize current non-destructive edit state as a versioned recipe JSON string |
| `studio_import_recipe` | Strictly validate and apply a recipe JSON string |
| `studio_list_resources` | List readable MCP resource URIs |

## 4. Exposed MCP Resources

- `filmstudio://state` — Live studio state JSON
- `filmstudio://films` — Film profile & preset catalog JSON
- `filmstudio://recipe` — Current non-destructive recipe JSON
