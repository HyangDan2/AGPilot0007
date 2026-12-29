import {
  JSON_SCHEMA_DRAFT_2020_12,
  MCP_MAX_SCHEMA_BYTES,
  MCP_TOOL_NAME_PATTERN,
  type McpExecutionContext,
  type McpJsonSchema,
  type McpModuleDefinition,
  type McpModuleTool,
  type McpToolAnnotations,
  type McpToolCallResult,
} from './protocol';
import { FILM_STUDIO_MCP_TOOLS, executeMcpTool } from './tools';
import { solveWhiteBalanceFromRgb } from '../engine/color/histogram';
import {
  applyColorGradingCpu,
  applyDehazeCpu,
  applyPostCropVignetteCpu,
  applyVibranceCpu,
} from '../engine/color/proDevelop';
import { normalizeProDevelop } from '../types/proDevelop';
import { computeCenteredCropForAspect } from '../components/geometry/CropTransformPanel';
import { validateRecipeJSON } from '../stores/recipeStore';

const MODULE_ID = 'film-studio';
const MODULE_NAME = 'HD2Lab Film Studio';
const MODULE_VERSION = '2.0.0';
const DEFAULT_TIMEOUT_MS = 10_000;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value as Record<string, unknown>)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

function withDraft2020(schema: McpJsonSchema): McpJsonSchema {
  return deepFreeze({
    $schema: JSON_SCHEMA_DRAFT_2020_12,
    type: 'object' as const,
    properties: schema.properties,
    ...(schema.required ? { required: [...schema.required] } : {}),
    additionalProperties: schema.additionalProperties ?? false,
  });
}

const GENERIC_OBJECT_OUTPUT: McpJsonSchema = withDraft2020({
  type: 'object',
  properties: {},
  additionalProperties: true,
});

function structuredOk<T>(data: T): McpToolCallResult<T> {
  return {
    content: [{ type: 'text', text: JSON.stringify(data) }],
    structuredContent: data,
  };
}

function structuredError(code: string, message: string): McpToolCallResult {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ code, message }) }],
  };
}

const TOOL_ANNOTATIONS: Record<string, { title: string; annotations: McpToolAnnotations }> = {
  studio_get_state: {
    title: 'Get Film Studio state',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  studio_list_films: {
    title: 'List film profiles & presets',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  studio_set_film: {
    title: 'Set active film profile',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  studio_set_adjustments: {
    title: 'Adjust global tone & color sliders',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  studio_set_pro_develop: {
    title: 'Adjust Pro Develop (Presence, Color Grading, Denoise, Vignette)',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  studio_set_geometry: {
    title: 'Adjust crop, rotation, straighten, and flip',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  studio_set_view: {
    title: 'Configure studio viewport & theme',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  studio_history: {
    title: 'Undo, redo, jump history, or reset all',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  },
  studio_snapshot: {
    title: 'Manage non-destructive photo snapshots',
    annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
  },
  studio_export_recipe: {
    title: 'Export current edit recipe JSON',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
  studio_import_recipe: {
    title: 'Validate and apply a recipe JSON',
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  },
  studio_list_resources: {
    title: 'List readable Film Studio MCP resources',
    annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  },
};

function toMcpilotToolName(legacyName: string): string {
  return legacyName.startsWith('studio_')
    ? `film_${legacyName}`
    : legacyName.startsWith('film_studio_')
      ? legacyName
      : `film_studio_${legacyName}`;
}

/**
 * Wraps the live-editor tools under MCPilot0001 `{module}_{action}` naming (`film_studio_*`),
 * Draft 2020-12 schemas, annotations, and cooperative AbortSignal checks.
 */
const liveEditorTools: McpModuleTool[] = FILM_STUDIO_MCP_TOOLS.map((def) => {
  const meta = TOOL_ANNOTATIONS[def.name] ?? {
    title: def.name,
    annotations: { openWorldHint: false },
  };
  return {
    name: toMcpilotToolName(def.name),
    title: meta.title,
    description: def.description,
    inputSchema: withDraft2020(def.inputSchema),
    outputSchema: GENERIC_OBJECT_OUTPUT,
    annotations: deepFreeze({ ...meta.annotations }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    handler: async (input: Record<string, unknown>, ctx: McpExecutionContext) => {
      if (ctx.signal.aborted) {
        return structuredError('TOOL_CANCELLED', 'Request was cancelled before execution.');
      }
      if (Date.now() > ctx.deadlineEpochMs) {
        return structuredError('TOOL_TIMEOUT', 'Request deadline exceeded.');
      }
      return executeMcpTool(def.name, input);
    },
  };
});

/**
 * Pure, stateless engine tools that run identically in headless Node (MCPilot0001 server)
 * and in the browser with zero DOM or session state required.
 */
const statelessEngineTools: McpModuleTool[] = [
  {
    name: 'film_studio_solve_wb',
    title: 'Solve neutral gray White Balance',
    description: 'Compute temperature and tint adjustments (-100..100) to neutralize a sampled sRGB gray target.',
    inputSchema: withDraft2020({
      type: 'object',
      properties: {
        r: { type: 'number', minimum: 0, maximum: 255 },
        g: { type: 'number', minimum: 0, maximum: 255 },
        b: { type: 'number', minimum: 0, maximum: 255 },
        currentTemperature: { type: 'number', minimum: -100, maximum: 100 },
        currentTint: { type: 'number', minimum: -100, maximum: 100 },
      },
      required: ['r', 'g', 'b'],
      additionalProperties: false,
    }),
    outputSchema: withDraft2020({
      type: 'object',
      properties: {
        temperature: { type: 'number' },
        tint: { type: 'number' },
      },
      required: ['temperature', 'tint'],
      additionalProperties: false,
    }),
    annotations: deepFreeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    handler: (input) => {
      const r = Number(input.r);
      const g = Number(input.g);
      const b = Number(input.b);
      if (![r, g, b].every((n) => Number.isFinite(n) && n >= 0 && n <= 255)) {
        return structuredError('INVALID_ARGUMENTS', 'r, g, b must be finite numbers in 0..255.');
      }
      const curTemp = typeof input.currentTemperature === 'number' ? input.currentTemperature : 0;
      const curTint = typeof input.currentTint === 'number' ? input.currentTint : 0;
      return structuredOk(solveWhiteBalanceFromRgb(r, g, b, curTemp, curTint));
    },
  },
  {
    name: 'film_studio_compute_crop',
    title: 'Compute centered aspect-ratio crop',
    description: 'Compute normalized [0..1] centered crop rectangle for a given image size and target aspect ratio.',
    inputSchema: withDraft2020({
      type: 'object',
      properties: {
        imageWidth: { type: 'number', exclusiveMinimum: 0 },
        imageHeight: { type: 'number', exclusiveMinimum: 0 },
        targetRatio: { type: 'number', exclusiveMinimum: 0 },
      },
      required: ['imageWidth', 'imageHeight', 'targetRatio'],
      additionalProperties: false,
    }),
    outputSchema: withDraft2020({
      type: 'object',
      properties: {
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
      required: ['x', 'y', 'width', 'height'],
      additionalProperties: false,
    }),
    annotations: deepFreeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    handler: (input) => {
      const w = Number(input.imageWidth);
      const h = Number(input.imageHeight);
      const ratio = Number(input.targetRatio);
      if (![w, h, ratio].every((n) => Number.isFinite(n) && n > 0)) {
        return structuredError('INVALID_ARGUMENTS', 'imageWidth, imageHeight, and targetRatio must be > 0.');
      }
      return structuredOk(computeCenteredCropForAspect(w, h, ratio));
    },
  },
  {
    name: 'film_studio_eval_pro_develop',
    title: 'Evaluate Pro Develop color math on an RGB pixel',
    description: 'Run pure CPU Pro Develop math (Vibrance, Dehaze, 3-Way Color Grading, Post-Crop Vignette) on a normalized 0..1 RGB pixel.',
    inputSchema: withDraft2020({
      type: 'object',
      properties: {
        r: { type: 'number', minimum: 0, maximum: 1 },
        g: { type: 'number', minimum: 0, maximum: 1 },
        b: { type: 'number', minimum: 0, maximum: 1 },
        u: { type: 'number', minimum: 0, maximum: 1 },
        v: { type: 'number', minimum: 0, maximum: 1 },
        proDevelop: { type: 'object' },
      },
      required: ['r', 'g', 'b'],
      additionalProperties: false,
    }),
    outputSchema: withDraft2020({
      type: 'object',
      properties: {
        r: { type: 'number' },
        g: { type: 'number' },
        b: { type: 'number' },
      },
      required: ['r', 'g', 'b'],
      additionalProperties: false,
    }),
    annotations: deepFreeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    handler: (input) => {
      let r = Number(input.r);
      let g = Number(input.g);
      let b = Number(input.b);
      if (![r, g, b].every((n) => Number.isFinite(n) && n >= 0 && n <= 1)) {
        return structuredError('INVALID_ARGUMENTS', 'r, g, b must be finite numbers in 0..1.');
      }
      const settings = normalizeProDevelop(
        typeof input.proDevelop === 'object' && input.proDevelop !== null
          ? (input.proDevelop as Record<string, unknown>)
          : undefined,
      );
      [r, g, b] = applyVibranceCpu(r, g, b, settings.presence.vibrance);
      [r, g, b] = applyDehazeCpu(r, g, b, settings.presence.dehaze, Math.min(r, g, b));
      [r, g, b] = applyColorGradingCpu(r, g, b, settings.colorGrading);
      const u = typeof input.u === 'number' && Number.isFinite(input.u) ? input.u : 0.5;
      const v = typeof input.v === 'number' && Number.isFinite(input.v) ? input.v : 0.5;
      [r, g, b] = applyPostCropVignetteCpu(r, g, b, u, v, settings.postCropVignette);
      return structuredOk({ r, g, b });
    },
  },
  {
    name: 'film_studio_validate_recipe',
    title: 'Validate Film Studio recipe JSON',
    description: 'Strictly validate a Film Studio recipe JSON string (schema v1..v12) without mutating editor state.',
    inputSchema: withDraft2020({
      type: 'object',
      properties: {
        recipeJson: { type: 'string', minLength: 2 },
      },
      required: ['recipeJson'],
      additionalProperties: false,
    }),
    outputSchema: withDraft2020({
      type: 'object',
      properties: {
        valid: { type: 'boolean' },
        schemaVersion: { type: 'integer' },
        baseFilmId: { type: 'string' },
        name: { type: 'string' },
      },
      required: ['valid'],
      additionalProperties: false,
    }),
    annotations: deepFreeze({ readOnlyHint: true, idempotentHint: true, openWorldHint: false }),
    timeoutMs: DEFAULT_TIMEOUT_MS,
    handler: (input) => {
      if (typeof input.recipeJson !== 'string') {
        return structuredError('INVALID_ARGUMENTS', 'recipeJson must be a string.');
      }
      try {
        const recipe = validateRecipeJSON(input.recipeJson);
        return structuredOk({
          valid: true,
          schemaVersion: recipe.schemaVersion,
          baseFilmId: recipe.baseFilmId,
          name: recipe.name,
        });
      } catch (err) {
        return structuredError(
          'INVALID_RECIPE',
          err instanceof Error ? err.message : String(err),
        );
      }
    },
  },
];

/**
 * MCPilot0001-compatible module definition (`defineModule` shape).
 * Directly loadable via `McpilotRuntime.create({ config, modules: [filmStudioMcpModule] })`.
 */
export const filmStudioMcpModule: McpModuleDefinition = deepFreeze({
  id: MODULE_ID,
  name: MODULE_NAME,
  version: MODULE_VERSION,
  description: 'Local-first browser film color simulation, RAW/Lightroom develop, and non-destructive recipe module.',
  tools: [...liveEditorTools, ...statelessEngineTools],
});

/**
 * Verifies MCPilot0001 registration contract rules (tool name regex, uniqueness,
 * description length 1..1024, Draft 2020-12 root object schema, <= 64 KiB, no remote $ref).
 */
export function assertFilmStudioModuleContract(mod: McpModuleDefinition = filmStudioMcpModule): void {
  if (!mod.id || !mod.name || !mod.version) {
    throw new Error('Module must declare id, name, and version.');
  }
  const seen = new Set<string>();
  for (const tool of mod.tools) {
    if (!MCP_TOOL_NAME_PATTERN.test(tool.name)) {
      throw new Error(`INVALID_TOOL_NAME: "${tool.name}"`);
    }
    if (seen.has(tool.name)) {
      throw new Error(`DUPLICATE_TOOL_NAME: "${tool.name}"`);
    }
    seen.add(tool.name);
    if (!tool.description || tool.description.length > 1024) {
      throw new Error(`INVALID_TOOL_DESCRIPTION: "${tool.name}"`);
    }
    for (const [label, schema] of [
      ['inputSchema', tool.inputSchema],
      ['outputSchema', tool.outputSchema],
    ] as const) {
      if (!schema) continue;
      if (schema.type !== 'object') {
        throw new Error(`INVALID_SCHEMA_ROOT (${label}): "${tool.name}"`);
      }
      const serialized = JSON.stringify(schema);
      if (serialized.length > MCP_MAX_SCHEMA_BYTES) {
        throw new Error(`SCHEMA_TOO_LARGE (${label}): "${tool.name}"`);
      }
      if (/https?:\/\/(?!json-schema\.org\/draft\/2020-12\/schema)/.test(serialized)) {
        throw new Error(`REMOTE_REF_FORBIDDEN (${label}): "${tool.name}"`);
      }
    }
  }
}

export default filmStudioMcpModule;
