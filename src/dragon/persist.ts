/**
 * Persist Dragon extraction results into the codegraph SQLite.
 *
 * We write directly to the SqliteDatabase (not through QueryBuilder) because
 * Dragon nodes don't need the node cache QueryBuilder maintains, and the
 * direct path keeps this module independent of CodeGraph class internals —
 * easier to rebase upstream codegraph changes.
 */

import type { SqliteDatabase } from '../db/sqlite-adapter';
import type { DragonBinding, DragonExtraction } from './types';

export interface PersistCounts {
  nodes: number;
  edges: number;
  extras: number;
  tags: number;
}

/**
 * Delete all dragon-extracted nodes / edges / tags / bindings so the next
 * extraction starts from a clean baseline. We keep this idempotent: re-running
 * `index-dragon` is equivalent to a fresh extraction. Symbol nodes from
 * the regular codegraph tree-sitter pass are NOT touched.
 *
 * Edge cleanup uses the `provenance` column (dragon-json / dragon-link /
 * dragon-cpp) — only edges we wrote ourselves. Node cleanup uses the kind
 * column (the new dragon NodeKinds). FK CASCADE on dragon_node_extra and
 * node_biz_tags removes their rows automatically.
 *
 * Note: node_biz_tags rows that were propagated onto C++ class nodes via
 * link-processor-classes ARE removed here (their node_id is a C++ class id,
 * not a dragon node, so they don't cascade) — we delete them explicitly
 * by joining on edges.provenance='dragon-link' before clearing edges.
 */
export function resetDragonData(db: SqliteDatabase): void {
  db.transaction(() => {
    // 1. Drop biz tags we propagated onto C++ classes via implemented_by.
    db.prepare(
      `DELETE FROM node_biz_tags
       WHERE node_id IN (
         SELECT DISTINCT target FROM edges WHERE provenance = 'dragon-link'
       )`
    ).run();

    // 2. Drop edges we own.
    db.prepare(
      `DELETE FROM edges WHERE provenance LIKE 'dragon-%'`
    ).run();

    // 3. Drop dragon nodes (cascades to node_biz_tags + dragon_node_extra
    //    via the FK ON DELETE CASCADE clauses in schema.sql).
    db.prepare(
      `DELETE FROM nodes WHERE kind IN (
         'processor', 'common_attr', 'item_attr', 'item_table',
         'subgraph', 'branch_controller', 'lua_var', 'request_type'
       )`
    ).run();

    // 4. Wipe bindings table.
    db.prepare(`DELETE FROM dragon_bindings`).run();
  })();
}

/**
 * Replace all dragon_bindings rows with the given list. Bindings are
 * authoritative per run — partial updates aren't supported (re-run the
 * full pipeline to change anything).
 */
export function persistBindings(
  db: SqliteDatabase,
  bindings: readonly DragonBinding[]
): void {
  db.prepare('DELETE FROM dragon_bindings').run();
  const stmt = db.prepare(
    `INSERT INTO dragon_bindings (biz_module, dsl_file, json_file, note)
     VALUES (?, ?, ?, ?)`
  );
  db.transaction(() => {
    for (const b of bindings) {
      stmt.run(b.bizModule, b.dslFile, b.jsonFile, b.note ?? null);
    }
  })();
}

/**
 * Persist one JSON extraction:
 *   1. INSERT OR REPLACE into nodes (the shared codegraph nodes table)
 *   2. INSERT into edges
 *   3. INSERT OR REPLACE into dragon_node_extra (extra blob per node)
 *   4. INSERT OR IGNORE into node_biz_tags (one row per (node, biz))
 *
 * All four happen in a single transaction. Existing rows are replaced —
 * this is the equivalent of "re-extract from JSON" semantics.
 */
export function persistExtraction(
  db: SqliteDatabase,
  ext: DragonExtraction,
  bizModules: readonly string[]
): PersistCounts {
  const now = Date.now();

  const insertNode = db.prepare(
    `INSERT OR REPLACE INTO nodes (
       id, kind, name, qualified_name, file_path, language,
       start_line, end_line, start_column, end_column,
       is_exported, is_async, is_static, is_abstract,
       updated_at
     ) VALUES (
       ?, ?, ?, ?, ?, 'unknown',
       ?, ?, 0, 0,
       0, 0, 0, 0,
       ?
     )`
  );

  const insertEdge = db.prepare(
    `INSERT INTO edges (source, target, kind, metadata, line, col, provenance)
     VALUES (?, ?, ?, ?, NULL, NULL, 'dragon-json')`
  );

  const insertExtra = db.prepare(
    `INSERT OR REPLACE INTO dragon_node_extra (node_id, source_json, extra)
     VALUES (?, ?, ?)`
  );

  const insertTag = db.prepare(
    `INSERT OR IGNORE INTO node_biz_tags (node_id, biz_module) VALUES (?, ?)`
  );

  const counts: PersistCounts = { nodes: 0, edges: 0, extras: 0, tags: 0 };

  db.transaction(() => {
    for (const n of ext.nodes) {
      insertNode.run(
        n.id,
        n.kind,
        n.name,
        n.qualifiedName,
        n.filePath,
        n.startLine ?? 0,
        n.startLine ?? 0,
        now
      );
      counts.nodes++;

      if (n.extra && Object.keys(n.extra).length > 0) {
        insertExtra.run(n.id, ext.sourceJson, JSON.stringify(n.extra));
        counts.extras++;
      }

      for (const bm of bizModules) {
        const info = insertTag.run(n.id, bm);
        // info.changes is 1 if the row was inserted, 0 if already existed
        if (info && typeof (info as { changes?: number }).changes === 'number') {
          counts.tags += (info as { changes: number }).changes;
        } else {
          counts.tags++;
        }
      }
    }

    for (const e of ext.edges) {
      insertEdge.run(
        e.source,
        e.target,
        e.kind,
        e.metadata ? JSON.stringify(e.metadata) : null
      );
      counts.edges++;
    }
  })();

  return counts;
}
