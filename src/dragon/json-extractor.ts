/**
 * Dragon JSON extractor — walk one dragon_config JSON, emit nodes/edges.
 *
 * Pure / deterministic / no LLM. The walker only reads structural fields
 * we've validated against real production JSON (see phase0_baseline.md).
 *
 * ID strategy:
 *  - Per-JSON nodes (processor / subgraph / branch_controller / request_type)
 *    include source_json in the hash so two different JSONs can each register
 *    a "SuperPrerankTuner" processor without colliding.
 *  - Shared-across-JSON nodes (common_attr / item_attr / item_table / lua_var)
 *    hash only on (kind, name) — same attr literal in two JSONs is the same
 *    entity; the multi-source association is captured via edges + biz tags.
 */

import * as fs from 'fs';
import * as crypto from 'crypto';
import type {
  DragonExtraction,
  DragonNodeRecord,
  DragonEdgeRecord,
  RawDragonConfig,
  RawProcessor,
} from './types';

// ─────────────────────────────────────────────────────────────────────────────
// ID helpers
// ─────────────────────────────────────────────────────────────────────────────

function sha1(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

/** Per-JSON node id — collides only within the same JSON. */
function perJsonId(sourceJson: string, kind: string, name: string): string {
  return sha1(`${sourceJson}::${kind}::${name}`);
}

/** Shared (attr-like) node id — same literal name across JSONs maps to one id. */
function sharedId(kind: string, name: string): string {
  return sha1(`shared::${kind}::${name}`);
}

// ─────────────────────────────────────────────────────────────────────────────
// branch_controller detection + metadata parsing
// ─────────────────────────────────────────────────────────────────────────────

function isBranchController(name: string, def: RawProcessor): boolean {
  return name.startsWith('_branch_controller_') || !!def.$branch_start;
}

/**
 * Parse `$code_info` text like:
 *   "[if] 05A50C79 default_dragon_parent_leaf_flow.py in gen_dsl(): self.if_(\"X == 1\")"
 * Returns { dslSourceFile, dslSourceFn, conditionDsl } where any field may be undefined.
 */
function parseCodeInfo(codeInfo: string | undefined): {
  dslSourceFile?: string;
  dslSourceFn?: string;
  conditionDsl?: string;
} {
  if (!codeInfo) return {};
  // Tolerant regex; captures may be missing without failing.
  const m = codeInfo.match(
    /\[if\][^\s]*\s+\w+\s+([^\s]+)\s+in\s+(\w+)\(\):\s*self\.if_\(["']([^"']+)["']\)/
  );
  if (!m) return {};
  return { dslSourceFile: m[1], dslSourceFn: m[2], conditionDsl: m[3] };
}

/** Pull the _if_control_attr_N name out of `skip: "{{_if_control_attr_42}}"`. */
function extractSkipLuaVar(skip: string | undefined): string | null {
  if (!skip) return null;
  const m = skip.match(/_if_control_attr_\d+/);
  return m ? m[0] : null;
}

// ─────────────────────────────────────────────────────────────────────────────
// Main extractor
// ─────────────────────────────────────────────────────────────────────────────

export interface ExtractorInput {
  /** Path used as nodes.file_path (project-root-relative, posix). */
  jsonFileRel: string;
  /** Absolute path for fs.readFileSync. */
  jsonFileAbs: string;
}

export function extractFromJsonFile(input: ExtractorInput): DragonExtraction {
  const raw = JSON.parse(
    fs.readFileSync(input.jsonFileAbs, 'utf-8')
  ) as RawDragonConfig;
  return extractFromConfig(raw, input.jsonFileRel);
}

export function extractFromConfig(
  raw: RawDragonConfig,
  sourceJson: string
): DragonExtraction {
  const nodes: DragonNodeRecord[] = [];
  const edges: DragonEdgeRecord[] = [];
  const emittedNodeIds = new Set<string>();

  const pmc = raw.pipeline_manager_config ?? {};
  const procs = pmc.base_pipeline?.processor ?? {};
  const pmap = pmc.pipeline_map ?? {};

  // Helper: get-or-emit a shared attr-like node, return its id.
  const ensureSharedAttr = (
    kind: 'common_attr' | 'item_attr' | 'item_table' | 'lua_var',
    name: string,
    provenance: 'json' | 'cpp_only' | 'both' = 'json'
  ): string => {
    const id = sharedId(kind, name);
    if (!emittedNodeIds.has(id)) {
      emittedNodeIds.add(id);
      const extra =
        kind === 'common_attr' || kind === 'item_attr'
          ? { provenance }
          : undefined;
      nodes.push({
        id,
        kind,
        name,
        qualifiedName: name,
        filePath: sourceJson,
        extra,
      });
    }
    return id;
  };

  // ── Pass 1: every processor / branch_controller node + its data-flow edges
  for (const [pname, pdef] of Object.entries(procs)) {
    const isBranch = isBranchController(pname, pdef);
    const kind = isBranch ? 'branch_controller' : 'processor';
    const pid = perJsonId(sourceJson, kind, pname);

    const extra: Record<string, unknown> = {};
    if (pdef.type_name) extra.type_name = pdef.type_name;
    if (pdef.item_table) extra.item_table = pdef.item_table;

    if (isBranch) {
      const parsed = parseCodeInfo(pdef.$code_info);
      if (pdef.import_common_attr && pdef.import_common_attr.length > 0) {
        // The full input list — every common_attr referenced by the lua
        // expression. Includes both real business vars (e.g. "query_resource")
        // and nested lua control vars (e.g. "_if_control_attr_2") when the
        // branch is nested inside another branch.
        extra.control_vars = pdef.import_common_attr;
        // Display-friendly "main" control: prefer the first non-lua var so the
        // UI shows "query_resource" instead of "_if_control_attr_2" when the
        // branch is nested. Falls back to first element if all are lua vars.
        const nonLua = pdef.import_common_attr.find(
          (v) => !v.startsWith('_if_control_attr')
        );
        extra.control_var = nonLua ?? pdef.import_common_attr[0];
      }
      if (parsed.conditionDsl) extra.condition_dsl = parsed.conditionDsl;
      if (pdef.lua_script) extra.lua_script = pdef.lua_script;
      if (pdef.export_common_attr && pdef.export_common_attr.length > 0) {
        // Usually a single _if_control_attr_N output; keep both forms for
        // symmetry with control_vars.
        extra.output_lua_vars = pdef.export_common_attr;
        extra.output_lua_var = pdef.export_common_attr[0];
      }
      if (parsed.dslSourceFile) extra.dsl_source_file = parsed.dslSourceFile;
      if (parsed.dslSourceFn) extra.dsl_source_fn = parsed.dslSourceFn;
    }

    nodes.push({
      id: pid,
      kind,
      name: pname,
      qualifiedName: `${sourceJson}::${pname}`,
      filePath: sourceJson,
      extra: Object.keys(extra).length > 0 ? extra : undefined,
    });
    emittedNodeIds.add(pid);

    // Data-flow edges from $metadata
    const md = pdef.$metadata ?? {};
    const emitAttrEdges = (
      names: string[] | undefined,
      attrKind: 'common_attr' | 'item_attr',
      edgeKind: 'consumes' | 'produces'
    ) => {
      if (!names) return;
      for (const n of names) {
        const aid = ensureSharedAttr(attrKind, n);
        edges.push({ source: pid, target: aid, kind: edgeKind });
      }
    };
    emitAttrEdges(md.$input_common_attrs, 'common_attr', 'consumes');
    emitAttrEdges(md.$output_common_attrs, 'common_attr', 'produces');
    emitAttrEdges(md.$input_item_attrs, 'item_attr', 'consumes');
    emitAttrEdges(md.$output_item_attrs, 'item_attr', 'produces');

    if (md.$modify_item_tables) {
      for (const t of md.$modify_item_tables) {
        const tid = ensureSharedAttr('item_table', t);
        edges.push({ source: pid, target: tid, kind: 'modifies' });
      }
    }

    // Branch-specific edges: emits (lua_var output) + reads_control (input common_attr)
    if (isBranch) {
      if (pdef.export_common_attr) {
        for (const v of pdef.export_common_attr) {
          // _if_control_attr_N → lua_var. Anything else → common_attr (rare).
          const isLua = v.startsWith('_if_control_attr');
          const lid = ensureSharedAttr(isLua ? 'lua_var' : 'common_attr', v);
          edges.push({ source: pid, target: lid, kind: 'emits' });
        }
      }
      if (pdef.import_common_attr) {
        for (const v of pdef.import_common_attr) {
          const cid = ensureSharedAttr('common_attr', v);
          edges.push({ source: pid, target: cid, kind: 'reads_control' });
        }
      }
    }

    // skip: "{{_if_control_attr_N}}" → gated_by (target is the lua_var; resolved
    // to the producing branch in the link phase).
    const luaVar = extractSkipLuaVar(pdef.skip);
    if (luaVar) {
      const lid = ensureSharedAttr('lua_var', luaVar);
      edges.push({ source: pid, target: lid, kind: 'gated_by' });
    }
  }

  // ── Pass 2: subgraphs (pipeline_map) + their CONTAINS edges
  for (const [sname, sdef] of Object.entries(pmap)) {
    const sid = perJsonId(sourceJson, 'subgraph', sname);
    const sExtra: Record<string, unknown> = {};
    if (sdef.__PARENT) sExtra.parent_subgraph = sdef.__PARENT;
    if (sdef.item_table) sExtra.item_table = sdef.item_table;

    nodes.push({
      id: sid,
      kind: 'subgraph',
      name: sname,
      qualifiedName: `${sourceJson}::${sname}`,
      filePath: sourceJson,
      extra: Object.keys(sExtra).length > 0 ? sExtra : undefined,
    });
    emittedNodeIds.add(sid);

    if (sdef.pipeline) {
      for (const childName of sdef.pipeline) {
        // The child may be a processor or a branch_controller; both kinds use
        // the same name field in pipeline, so we resolve by checking procs[].
        const childIsBranch = isBranchController(
          childName,
          procs[childName] ?? {}
        );
        const childKind = childIsBranch ? 'branch_controller' : 'processor';
        const cid = perJsonId(sourceJson, childKind, childName);
        edges.push({ source: sid, target: cid, kind: 'contains' });
      }
    }
  }

  // ── Pass 3: subgraph inheritance (__PARENT pointer between subgraphs)
  for (const [sname, sdef] of Object.entries(pmap)) {
    if (sdef.__PARENT && sdef.__PARENT !== 'base_pipeline') {
      const sid = perJsonId(sourceJson, 'subgraph', sname);
      const pid = perJsonId(sourceJson, 'subgraph', sdef.__PARENT);
      edges.push({ source: sid, target: pid, kind: 'inherits_subgraph' });
    }
  }

  // ── Pass 4: request_type_config routing
  const rtc = raw.request_type_config ?? {};
  for (const [rtName, target] of Object.entries(rtc)) {
    const rtid = perJsonId(sourceJson, 'request_type', rtName);
    nodes.push({
      id: rtid,
      kind: 'request_type',
      name: rtName,
      qualifiedName: `${sourceJson}::${rtName}`,
      filePath: sourceJson,
    });
    emittedNodeIds.add(rtid);

    const targets = Array.isArray(target) ? target : [target];
    for (const t of targets) {
      // Routing target may be a subgraph name OR a processor name (e.g.
      // "video_parent_ranker" in parent.json is itself a processor). Try
      // subgraph first; fall through to processor if not present.
      const sgid = perJsonId(sourceJson, 'subgraph', t);
      const pid = perJsonId(sourceJson, 'processor', t);
      // We don't know yet which kind exists — emit the edge with the
      // resolved id (prefer subgraph if its node was emitted).
      const target_id = emittedNodeIds.has(sgid) ? sgid : pid;
      edges.push({ source: rtid, target: target_id, kind: 'routes_to' });
    }
  }

  return { sourceJson, nodes, edges };
}
