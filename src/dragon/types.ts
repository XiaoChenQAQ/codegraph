/**
 * Dragon framework extraction — type definitions.
 *
 * Dragon is the configuration framework used by the search-domain target repo.
 * A Python DSL (Flow class) builds a JSON config; that JSON is the runtime
 * truth fed into a C++ binary that runs ~2500 algorithm operators per request.
 * Static DSL parsing misses variables/loops; we extract from the JSON product
 * (deterministic) plus C++ source (for attr read/write site location).
 *
 * The shapes here mirror what's actually in dragon_config JSON files —
 * see .codegraph/dragon_bindings.yaml + .codegraph/phase0_baseline.md.
 */

import type { NodeKind, EdgeKind } from '../types';

// ─────────────────────────────────────────────────────────────────────────────
// Bindings (biz_module ↔ DSL ↔ JSON)
// ─────────────────────────────────────────────────────────────────────────────

/** One row of .codegraph/dragon_bindings.yaml. */
export interface DragonBinding {
  bizModule: string;
  dslFile: string;
  jsonFile: string | null; // null for sub-flows / not-yet-built / stale
  note?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Raw JSON shapes (subset; only the fields the extractor reads)
// ─────────────────────────────────────────────────────────────────────────────

export interface RawProcessorMetadata {
  $input_common_attrs?: string[];
  $output_common_attrs?: string[];
  $input_item_attrs?: string[];
  $output_item_attrs?: string[];
  $modify_item_tables?: string[];
}

export interface RawProcessor {
  type_name?: string;
  item_table?: string;
  $metadata?: RawProcessorMetadata;
  // Branch-only fields
  $branch_start?: string;
  $code_info?: string;
  lua_script?: string;
  import_common_attr?: string[];
  export_common_attr?: string[];
  // Skip gate (downstream processors carry `"skip": "{{_if_control_attr_N}}"`)
  skip?: string;
  // Many other arbitrary fields stay un-typed and are preserved in extra blob
  [k: string]: unknown;
}

export interface RawSubgraph {
  __PARENT?: string;
  item_table?: string;
  pipeline?: string[];
}

export interface RawDragonConfig {
  pipeline_manager_config?: {
    base_pipeline?: {
      processor?: Record<string, RawProcessor>;
    };
    pipeline_map?: Record<string, RawSubgraph>;
  };
  request_type_config?: Record<string, string[] | string>;
  return_common_attrs?: string[];
  return_item_attrs?: string[];
  kess_config?: { service_name?: string };
  _DRAGONFLY_CREATE_TIME?: string;
  _DRAGONFLY_VERSION?: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Extraction output (intermediate, before codegraph DB write)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Dragon node kinds — a subset of NodeKind from src/types.ts. Listed here
 * for narrowing.
 */
export type DragonNodeKind = Extract<
  NodeKind,
  | 'processor'
  | 'common_attr'
  | 'item_attr'
  | 'item_table'
  | 'subgraph'
  | 'branch_controller'
  | 'lua_var'
  | 'request_type'
>;

/** A node record produced by the JSON extractor. */
export interface DragonNodeRecord {
  id: string;
  kind: DragonNodeKind;
  name: string;
  qualifiedName: string;
  /** The dragon JSON path (relative to project root) that produced this node. */
  filePath: string;
  /** Optional source-DSL line; left 0 for JSON-extracted nodes. */
  startLine?: number;
  /** Goes to `dragon_node_extra.extra` (JSON-encoded). Schema varies by kind. */
  extra?: Record<string, unknown>;
}

/** An edge record produced by the JSON extractor. */
export interface DragonEdgeRecord {
  source: string;
  target: string;
  kind: EdgeKind;
  metadata?: Record<string, unknown>;
}

/** The complete result of running the JSON extractor over one config file. */
export interface DragonExtraction {
  /** Relative path of the JSON (used as nodes.file_path). */
  sourceJson: string;
  nodes: DragonNodeRecord[];
  edges: DragonEdgeRecord[];
}
