/**
 * MCP-layer helpers for the Dragon extension.
 *
 * The MCP tool handlers in `src/mcp/tools.ts` reach into these helpers to:
 *   1. Filter result sets by a `biz` parameter (substring match against
 *      node_biz_tags.biz_module — a single user-friendly token like "粗排"
 *      maps to multiple real biz_module strings).
 *   2. Augment node detail output with the Dragon-specific blob
 *      (dragon_node_extra) and biz tags — `type_name`, `code_info` (where
 *      the processor was declared in the Python DSL), `lua_script` (for
 *      branch_controllers), `control_var`, `provenance`.
 *
 * Kept in `src/dragon/` rather than inlined into tools.ts so dragon-aware
 * code stays in one place — easier to rebase upstream codegraph changes.
 */

import type { SqliteDatabase } from '../db/sqlite-adapter';

const DRAGON_KINDS = new Set<string>([
  'processor',
  'common_attr',
  'item_attr',
  'item_table',
  'subgraph',
  'branch_controller',
  'lua_var',
  'request_type',
]);

export function isDragonKind(kind: string): boolean {
  return DRAGON_KINDS.has(kind);
}

export interface DragonNodeInfo {
  bizTags: string[];
  extra: Record<string, unknown> | null;
}

/**
 * Fetch dragon_node_extra + biz_tags for a node id. Returns null when the
 * node has neither (i.e. it's a regular C++/python symbol not touched by
 * any Dragon extraction or link pass).
 */
export function fetchDragonInfo(
  db: SqliteDatabase,
  nodeId: string
): DragonNodeInfo | null {
  const tagRows = db
    .prepare(
      `SELECT biz_module FROM node_biz_tags WHERE node_id = ? ORDER BY biz_module`
    )
    .all(nodeId) as Array<{ biz_module: string }>;
  const extraRow = db
    .prepare(`SELECT extra FROM dragon_node_extra WHERE node_id = ?`)
    .get(nodeId) as { extra: string | null } | undefined;

  let extra: Record<string, unknown> | null = null;
  if (extraRow?.extra) {
    try {
      extra = JSON.parse(extraRow.extra) as Record<string, unknown>;
    } catch {
      extra = null;
    }
  }

  if (tagRows.length === 0 && !extra) return null;
  return {
    bizTags: tagRows.map((r) => r.biz_module),
    extra,
  };
}

/**
 * Resolve the user-facing `biz` token to the set of node ids whose
 * biz_module contains that token (case-insensitive substring — a user
 * types "粗排" and we hit every biz_module like "粗排阶段--*"). Returns
 * null when the token matches no biz_module (so the caller can report
 * "unknown biz" cleanly instead of silently returning an empty filter).
 */
export function nodeIdsByBiz(
  db: SqliteDatabase,
  bizToken: string
): Set<string> | null {
  const trimmed = bizToken.trim();
  if (!trimmed) return null;
  const rows = db
    .prepare(
      `SELECT DISTINCT node_id
       FROM node_biz_tags
       WHERE LOWER(biz_module) LIKE LOWER(?)`
    )
    .all(`%${trimmed}%`) as Array<{ node_id: string }>;
  if (rows.length === 0) return null;
  return new Set(rows.map((r) => r.node_id));
}

/**
 * List every distinct biz_module — used to format an "unknown biz" error
 * message that includes the available choices, so the agent can pick the
 * right one on the next call instead of guessing.
 */
export function listAllBizModules(db: SqliteDatabase): string[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT biz_module FROM node_biz_tags ORDER BY biz_module`
      )
      .all() as Array<{ biz_module: string }>
  ).map((r) => r.biz_module);
}

const LUA_TRUNCATE_LEN = 800;

/**
 * Format the Dragon-specific blob for a node as a compact markdown block,
 * suitable for appending to `codegraph_node` / `codegraph_explore` output.
 * Returns '' when there's nothing dragon-y to show. The fields rendered
 * here mirror what `dragon/json-extractor.ts` actually emits — keep in
 * sync if the extractor's `extra` shape changes.
 */
export function formatDragonBlock(info: DragonNodeInfo): string {
  const lines: string[] = [];
  const e = info.extra ?? {};

  if (info.bizTags.length > 0) {
    lines.push(`**Biz tags:** ${info.bizTags.join(', ')}`);
  }
  if (typeof e.type_name === 'string') {
    lines.push(`**Dragon type:** \`${e.type_name}\``);
  }
  if (typeof e.item_table === 'string') {
    lines.push(`**Item table:** \`${e.item_table}\``);
  }
  // DSL source location — parsed from the JSON's `$code_info` by
  // json-extractor.parseCodeInfo and persisted as flat fields.
  if (typeof e.dsl_source_file === 'string') {
    const fn =
      typeof e.dsl_source_fn === 'string' && e.dsl_source_fn
        ? ` (${e.dsl_source_fn})`
        : '';
    lines.push(`**DSL source:** ${e.dsl_source_file}${fn}`);
  }
  if (typeof e.control_var === 'string' && e.control_var) {
    lines.push(`**Control var:** \`${e.control_var}\``);
  }
  if (Array.isArray(e.control_vars) && e.control_vars.length > 1) {
    lines.push(
      `**All control vars:** ${(e.control_vars as string[])
        .map((v) => `\`${v}\``)
        .join(', ')}`
    );
  }
  if (Array.isArray(e.output_lua_vars) && e.output_lua_vars.length > 0) {
    lines.push(
      `**Output lua vars:** ${(e.output_lua_vars as string[])
        .map((v) => `\`${v}\``)
        .join(', ')}`
    );
  }
  if (typeof e.condition_dsl === 'string' && e.condition_dsl) {
    lines.push(`**Condition DSL:** \`${e.condition_dsl}\``);
  }
  if (typeof e.provenance === 'string') {
    lines.push(`**Provenance:** ${e.provenance}`);
  }
  if (typeof e.lua_script === 'string' && e.lua_script.trim()) {
    const lua = (e.lua_script as string).trim();
    const truncated =
      lua.length > LUA_TRUNCATE_LEN
        ? lua.slice(0, LUA_TRUNCATE_LEN) + '\n…(truncated)'
        : lua;
    lines.push('**Lua script:**', '```lua', truncated, '```');
  }
  if (lines.length === 0) return '';
  return '\n### Dragon\n' + lines.join('\n');
}
