/**
 * Scan C++ files that host dragon-matched class nodes; extract attr
 * read/write call sites; emit attr_reads / attr_writes edges from the
 * enclosing C++ method/function node to a shared common_attr / item_attr
 * node (same id as JSON-emitted attrs, so cross-source dedup is automatic).
 *
 * Scope reduction: we don't scan the whole codebase. We scan only the file
 * subset that hosts a C++ class node whose name matches a dragon
 * processor.type_name. On the ks repo this is ~373 files out of 28k.
 *
 * Patterns matched (literal string args only; accessor-via-handle is left
 * to a follow-up pass):
 *   Get/Set + (Int|String|Double|Float|Bool)? + (List)? + CommonAttr + (Accessor)?
 *   Get/Set + (Int|String|Double|Float|Bool)? + (List)? + ItemAttr
 *   abtest_session(_?)->NAME(   — treated as common_attr read (AB channel)
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import type { SqliteDatabase } from '../db/sqlite-adapter';

const CPP_PROVENANCE = 'dragon-cpp';

// Combined attr regex. Group 1 = verb (Get|Set), Group 2 = attr literal name.
//
// Trailing optional suffix covers the variants we see in real ks code:
//   GetCommonAttrAccessor("X") / GetItemAttrAccessor("X")  — handle lookups
//   GetItemAttrType("X")                                    — type probe
//   GetIntListCommonAttr("X") / GetIntListItemAttr("X")     — list-typed
// Without `(?:Accessor|Type)?` the `\b` after "Attr" requires a non-word boundary
// and would silently fail on `GetItemAttrAccessor(`/`GetItemAttrType(` (the
// next char being a letter blocks the boundary).
const COMMON_ATTR_RE =
  /\b(Get|Set)(?:Int|String|Double|Float|Bool)?(?:List)?CommonAttr(?:Accessor|Type)?\b\s*\(\s*["']([^"']+)["']/g;
const ITEM_ATTR_RE =
  /\b(Get|Set)(?:Int|String|Double|Float|Bool)?(?:List)?ItemAttr(?:Accessor|Type)?\b\s*\(\s*["']([^"']+)["']/g;
// AB channel: abtest_session_? -> NAME (
const AB_RE = /\babtest_session_?\s*->\s*([a-zA-Z_]\w*)\s*\(/g;

function sha1Short(s: string): string {
  return crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);
}

/** Same hash function as json-extractor's sharedId — keeps attr ids consistent. */
function sharedAttrId(
  kind: 'common_attr' | 'item_attr',
  name: string
): string {
  return sha1Short(`shared::${kind}::${name}`);
}

export interface CppAttrCounts {
  filesScanned: number;
  filesMissing: number;
  matches: number;
  edges: number;
  attrsCreated: number;
  attrsUpgraded: number;
  unresolvedEnclosing: number;
}

interface RawMatch {
  filePath: string;
  line: number;
  attrName: string;
  attrKind: 'common_attr' | 'item_attr';
  op: 'attr_reads' | 'attr_writes';
}

/** 1-indexed line number for a byte offset into the file. */
function offsetToLine(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function scanFile(
  absPath: string,
  relPath: string,
  out: RawMatch[]
): void {
  const content = fs.readFileSync(absPath, 'utf-8');
  for (const re of [COMMON_ATTR_RE, ITEM_ATTR_RE]) {
    const attrKind: 'common_attr' | 'item_attr' =
      re === COMMON_ATTR_RE ? 'common_attr' : 'item_attr';
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
      const verb = m[1];
      const attrName = m[2];
      if (!verb || !attrName) continue;
      out.push({
        filePath: relPath,
        line: offsetToLine(content, m.index),
        attrName,
        attrKind,
        op: verb === 'Get' ? 'attr_reads' : 'attr_writes',
      });
    }
  }
  AB_RE.lastIndex = 0;
  let am: RegExpExecArray | null;
  while ((am = AB_RE.exec(content)) !== null) {
    const abName = am[1];
    if (!abName) continue;
    out.push({
      filePath: relPath,
      line: offsetToLine(content, am.index),
      attrName: abName,
      attrKind: 'common_attr',
      op: 'attr_reads',
    });
  }
}

export interface CppExtractorOptions {
  /** Absolute path to the project root (used to resolve file_path → fs path). */
  projectRoot: string;
}

export function extractCppAttrs(
  db: SqliteDatabase,
  options: CppExtractorOptions
): CppAttrCounts {
  const counts: CppAttrCounts = {
    filesScanned: 0,
    filesMissing: 0,
    matches: 0,
    edges: 0,
    attrsCreated: 0,
    attrsUpgraded: 0,
    unresolvedEnclosing: 0,
  };

  // ── 1. Determine the file subset to scan.
  //
  // We need .cc files (where attr calls live), but codegraph's `class` node
  // points at the .h header. Out-of-class method definitions in the .cc are
  // separate `method` nodes whose qualified_name is "ClassName::method" or
  // "ns::ClassName::method"; their file_path is the .cc.
  //
  // We can't do this with a SQL LIKE join — pattern-string concatenation on
  // top of 150k methods × 257 type_names is not index-eligible (LIKE doesn't
  // use an index unless the pattern has a non-wildcard prefix that's known
  // at plan time). Two-step instead:
  //   step A: SQL pulls the type_name set (fast, one round trip)
  //   step B: SQL pulls all cpp method (qualified_name, file_path)
  //   step C: Node-side split('::') on the last-but-one segment matches the
  //           owning class; intersect with type_names set
  // O(150k) iteration in JS is ~tens of ms.
  const tnRows = db
    .prepare(
      `SELECT DISTINCT json_extract(pe.extra, '$.type_name') AS tn
       FROM nodes p JOIN dragon_node_extra pe ON pe.node_id = p.id
       WHERE p.kind IN ('processor', 'branch_controller')
         AND json_extract(pe.extra, '$.type_name') IS NOT NULL`
    )
    .all() as Array<{ tn: string | null }>;
  const typeNames = new Set<string>(
    tnRows.map((r) => r.tn).filter((s): s is string => !!s)
  );

  const methodRows = db
    .prepare(
      `SELECT DISTINCT file_path, qualified_name
       FROM nodes
       WHERE kind = 'method' AND language IN ('cpp', 'c')
         AND qualified_name LIKE '%::%'`
    )
    .all() as Array<{ file_path: string; qualified_name: string }>;

  const filesToScanSet = new Set<string>();
  for (const m of methodRows) {
    const parts = m.qualified_name.split('::');
    if (parts.length < 2) continue;
    // owner class is the segment immediately before the method name
    const owner = parts[parts.length - 2];
    if (owner && typeNames.has(owner)) {
      filesToScanSet.add(m.file_path);
    }
  }
  const fileRows: Array<{ file_path: string }> = [...filesToScanSet].map(
    (file_path) => ({ file_path })
  );

  const matches: RawMatch[] = [];
  for (const row of fileRows) {
    const rel = row.file_path;
    const abs = path.join(options.projectRoot, rel);
    if (!fs.existsSync(abs)) {
      counts.filesMissing++;
      continue;
    }
    try {
      scanFile(abs, rel, matches);
      counts.filesScanned++;
    } catch {
      counts.filesMissing++;
    }
  }
  counts.matches = matches.length;

  // ── 2. Persist: for each match, ensure the attr node exists (with proper
  //    provenance), resolve the enclosing C++ method/function node, and
  //    emit an attr_reads / attr_writes edge from method → attr.
  const findEnclosing = db.prepare(
    `SELECT id FROM nodes
     WHERE file_path = ? AND kind IN ('method', 'function')
       AND start_line <= ? AND end_line >= ?
     ORDER BY start_line DESC LIMIT 1`
  );
  const getExisting = db.prepare(
    `SELECT n.id, e.extra
     FROM nodes n
     LEFT JOIN dragon_node_extra e ON e.node_id = n.id
     WHERE n.id = ?`
  );
  const insertNode = db.prepare(
    `INSERT OR IGNORE INTO nodes (
       id, kind, name, qualified_name, file_path, language,
       start_line, end_line, start_column, end_column,
       is_exported, is_async, is_static, is_abstract, updated_at
     ) VALUES (?, ?, ?, ?, ?, 'unknown', 0, 0, 0, 0, 0, 0, 0, 0, ?)`
  );
  const upsertExtra = db.prepare(
    `INSERT OR REPLACE INTO dragon_node_extra (node_id, source_json, extra)
     VALUES (?, ?, ?)`
  );
  const insertEdge = db.prepare(
    `INSERT INTO edges (source, target, kind, metadata, line, col, provenance)
     VALUES (?, ?, ?, NULL, ?, NULL, ?)`
  );

  const now = Date.now();

  db.transaction(() => {
    // Wipe prior C++ attr edges so re-running is idempotent.
    db.prepare(`DELETE FROM edges WHERE provenance = ?`).run(CPP_PROVENANCE);

    // Cache which attrs we've already touched this run (to avoid repeated
    // SELECTs on dragon_node_extra).
    const upgradedThisRun = new Set<string>();
    const createdThisRun = new Set<string>();

    for (const m of matches) {
      const attrId = sharedAttrId(m.attrKind, m.attrName);

      // Ensure attr node exists; track create vs upgrade for provenance.
      if (!upgradedThisRun.has(attrId) && !createdThisRun.has(attrId)) {
        const existing = getExisting.get(attrId) as
          | { id: string; extra: string | null }
          | undefined;
        if (!existing) {
          insertNode.run(
            attrId,
            m.attrKind,
            m.attrName,
            m.attrName,
            m.filePath, // first observed file (informational)
            now
          );
          upsertExtra.run(
            attrId,
            null,
            JSON.stringify({ provenance: 'cpp_only' })
          );
          createdThisRun.add(attrId);
          counts.attrsCreated++;
        } else {
          // attr already exists — only upgrade if its provenance came from JSON.
          // Idempotent: a previously cpp_only attr stays cpp_only on rerun
          // (the JSON extractor never saw it, so it can't be 'both'); 'both'
          // stays 'both'.
          let parsed: Record<string, unknown> = {};
          if (existing.extra) {
            try {
              parsed = JSON.parse(existing.extra) as Record<string, unknown>;
            } catch {
              parsed = {};
            }
          }
          if (parsed.provenance === 'json') {
            parsed.provenance = 'both';
            upsertExtra.run(attrId, null, JSON.stringify(parsed));
            counts.attrsUpgraded++;
          }
          upgradedThisRun.add(attrId);
        }
      }

      // Resolve the enclosing method/function so the edge points at the
      // smallest containing C++ symbol — the natural "X is read in method Y".
      const enc = findEnclosing.get(m.filePath, m.line, m.line) as
        | { id: string }
        | undefined;
      if (!enc) {
        counts.unresolvedEnclosing++;
        continue;
      }

      insertEdge.run(enc.id, attrId, m.op, m.line, CPP_PROVENANCE);
      counts.edges++;
    }
  })();

  return counts;
}
