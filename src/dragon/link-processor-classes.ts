/**
 * Link dragon processor nodes to the matching C++ class nodes that codegraph
 * has already indexed in the same database. After linking:
 *
 *   1. an `implemented_by` edge connects every processor → its C++ class
 *      (whenever a same-named C++ class exists in the index)
 *   2. the processor's biz_module tags are propagated onto the C++ class
 *      via node_biz_tags — so reverse queries like "which biz_modules use
 *      SuperPrerankTuner" return rows from a single JOIN
 *
 * Both writes are idempotent: rerunning `index-dragon` deletes prior
 * `dragon-link` edges before re-emitting, and node_biz_tags uses
 * INSERT OR IGNORE on the (node_id, biz_module) primary key.
 */

import type { SqliteDatabase } from '../db/sqlite-adapter';

export interface LinkCounts {
  /** processor nodes that had a non-empty type_name */
  processorsWithTypeName: number;
  /** processors whose type_name matched at least one C++ class */
  processorsMatched: number;
  /** `implemented_by` edges emitted (one per matched (processor, class) pair) */
  edgesEmitted: number;
  /** new (node_id, biz_module) tag rows added on C++ classes */
  classBizTagsAdded: number;
}

const LINK_PROVENANCE = 'dragon-link';

export function linkProcessorsToCppClasses(db: SqliteDatabase): LinkCounts {
  // ── 1. baseline counts (for the result) ──────────────────────────────────
  const totalRow = db
    .prepare(
      `SELECT COUNT(*) AS c
       FROM nodes p JOIN dragon_node_extra pe ON pe.node_id = p.id
       WHERE p.kind IN ('processor', 'branch_controller')
         AND json_extract(pe.extra, '$.type_name') IS NOT NULL`
    )
    .get() as { c: number };

  const matchedRow = db
    .prepare(
      `SELECT COUNT(DISTINCT p.id) AS c
       FROM nodes p
       JOIN dragon_node_extra pe ON pe.node_id = p.id
       JOIN nodes c ON c.name = json_extract(pe.extra, '$.type_name')
                       AND c.kind = 'class'
                       AND c.language IN ('cpp', 'c')
       WHERE p.kind IN ('processor', 'branch_controller')
         AND json_extract(pe.extra, '$.type_name') IS NOT NULL`
    )
    .get() as { c: number };

  // ── 2. idempotent re-link: clear prior dragon-link edges, then INSERT ────
  const counts: LinkCounts = {
    processorsWithTypeName: totalRow.c,
    processorsMatched: matchedRow.c,
    edgesEmitted: 0,
    classBizTagsAdded: 0,
  };

  db.transaction(() => {
    db.prepare(
      `DELETE FROM edges WHERE provenance = ?`
    ).run(LINK_PROVENANCE);

    const insertRes = db
      .prepare(
        `INSERT INTO edges (source, target, kind, metadata, line, col, provenance)
         SELECT p.id, c.id, 'implemented_by', NULL, NULL, NULL, ?
         FROM nodes p
         JOIN dragon_node_extra pe ON pe.node_id = p.id
         JOIN nodes c ON c.name = json_extract(pe.extra, '$.type_name')
                         AND c.kind = 'class'
                         AND c.language IN ('cpp', 'c')
         WHERE p.kind IN ('processor', 'branch_controller')
           AND json_extract(pe.extra, '$.type_name') IS NOT NULL`
      )
      .run(LINK_PROVENANCE);
    counts.edgesEmitted = (insertRes as { changes: number }).changes ?? 0;

    // Propagate biz_module tags from processor to its C++ class
    const tagsRes = db
      .prepare(
        `INSERT OR IGNORE INTO node_biz_tags (node_id, biz_module)
         SELECT DISTINCT c.id, t.biz_module
         FROM nodes p
         JOIN dragon_node_extra pe ON pe.node_id = p.id
         JOIN node_biz_tags t ON t.node_id = p.id
         JOIN nodes c ON c.name = json_extract(pe.extra, '$.type_name')
                         AND c.kind = 'class'
                         AND c.language IN ('cpp', 'c')
         WHERE p.kind IN ('processor', 'branch_controller')
           AND json_extract(pe.extra, '$.type_name') IS NOT NULL`
      )
      .run();
    counts.classBizTagsAdded = (tagsRes as { changes: number }).changes ?? 0;
  })();

  return counts;
}
