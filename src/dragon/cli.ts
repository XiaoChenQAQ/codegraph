/**
 * `codegraph index-dragon` subcommand.
 *
 * Reads .codegraph/dragon_bindings.yaml, walks each unique JSON, and persists
 * processor / attr / subgraph / branch_controller / request_type nodes into
 * the codegraph SQLite (alongside symbol nodes from the regular tree-sitter
 * pass, which this subcommand does NOT touch).
 *
 * Usage:
 *   codegraph index-dragon [project-root]
 *
 * The codegraph DB must already exist (`codegraph init` first). This command
 * is additive — it doesn't delete or rewrite symbol nodes; it only inserts
 * Dragon entities into the shared nodes/edges tables (with extended kinds).
 */

import * as path from 'path';
import * as fs from 'fs';
import { DatabaseConnection } from '../db';
import {
  loadBindings,
  uniqueJsonFiles,
  bizModulesForJson,
} from './bindings';
import { extractFromJsonFile } from './json-extractor';
import {
  persistBindings,
  persistExtraction,
  resetDragonData,
  PersistCounts,
} from './persist';
import { linkProcessorsToCppClasses, LinkCounts } from './link-processor-classes';
import { extractCppAttrs, CppAttrCounts } from './cpp-attr-extractor';

export interface DragonIndexResult {
  bindingsLoaded: number;
  jsonsProcessed: number;
  jsonsSkipped: { path: string; reason: string }[];
  totals: PersistCounts;
  perJson: Record<string, PersistCounts>;
  link: LinkCounts;
  cpp: CppAttrCounts;
}

/**
 * Run the Dragon JSON extraction pipeline against an initialized codegraph
 * project. Project root must contain `.codegraph/codegraph.db` (i.e. `init`
 * already ran) and `.codegraph/dragon_bindings.yaml`.
 */
export async function runDragonIndex(
  projectRoot: string
): Promise<DragonIndexResult> {
  const resolvedRoot = path.resolve(projectRoot);
  const dbPath = path.join(resolvedRoot, '.codegraph', 'codegraph.db');
  const bindingsPath = path.join(
    resolvedRoot,
    '.codegraph',
    'dragon_bindings.yaml'
  );

  if (!fs.existsSync(dbPath)) {
    throw new Error(
      `codegraph DB not found at ${dbPath}; run 'codegraph init' first`
    );
  }
  if (!fs.existsSync(bindingsPath)) {
    throw new Error(
      `dragon_bindings.yaml not found at ${bindingsPath}; create it before running index-dragon`
    );
  }

  const bindings = loadBindings(bindingsPath);
  const conn = DatabaseConnection.open(dbPath);
  const db = conn.getDb();

  // 0. clean slate: drop all dragon-extracted data so a rerun is equivalent
  //    to a fresh extraction (idempotent + correct provenance accounting).
  resetDragonData(db);

  // 1. write bindings table
  persistBindings(db, bindings);

  // 2. for each unique JSON, extract and persist
  const jsons = uniqueJsonFiles(bindings);
  const perJson: Record<string, PersistCounts> = {};
  const totals: PersistCounts = { nodes: 0, edges: 0, extras: 0, tags: 0 };
  const skipped: { path: string; reason: string }[] = [];

  for (const jsonRel of jsons) {
    const jsonAbs = path.join(resolvedRoot, jsonRel);
    if (!fs.existsSync(jsonAbs)) {
      skipped.push({ path: jsonRel, reason: 'file not found' });
      continue;
    }

    let ext;
    try {
      ext = extractFromJsonFile({
        jsonFileRel: jsonRel,
        jsonFileAbs: jsonAbs,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      skipped.push({ path: jsonRel, reason: `parse error: ${msg}` });
      continue;
    }

    const bizs = bizModulesForJson(bindings, jsonRel);
    const counts = persistExtraction(db, ext, bizs);
    perJson[jsonRel] = counts;
    totals.nodes += counts.nodes;
    totals.edges += counts.edges;
    totals.extras += counts.extras;
    totals.tags += counts.tags;
  }

  // 3. link processor.type_name → codegraph C++ class (emit implemented_by)
  //    + propagate biz tags onto the C++ class node
  const link = linkProcessorsToCppClasses(db);

  // 4. C++ attr extraction (scan the file subset hosting matched classes,
  //    emit attr_reads / attr_writes edges from C++ method → attr node)
  const cpp = extractCppAttrs(db, { projectRoot: resolvedRoot });

  conn.close();

  return {
    bindingsLoaded: bindings.length,
    jsonsProcessed: Object.keys(perJson).length,
    jsonsSkipped: skipped,
    totals,
    perJson,
    link,
    cpp,
  };
}
