/**
 * Loader for `.codegraph/dragon_bindings.yaml`.
 *
 * The yaml is a flat list; each row maps one (biz_module, dsl_file) pair to a
 * json_file (the build product). A DSL file commonly appears on many rows
 * because it serves multiple biz_modules — see the baseline file for stats.
 */

import * as fs from 'fs';
import * as yaml from 'js-yaml';
import type { DragonBinding } from './types';

interface RawBindingRow {
  biz_module?: unknown;
  dsl?: unknown;
  json?: unknown;
  note?: unknown;
}

/** Read + validate `.codegraph/dragon_bindings.yaml`. */
export function loadBindings(yamlPath: string): DragonBinding[] {
  if (!fs.existsSync(yamlPath)) {
    throw new Error(`dragon_bindings yaml not found: ${yamlPath}`);
  }
  const raw = fs.readFileSync(yamlPath, 'utf-8');
  const parsed = yaml.load(raw);

  if (!Array.isArray(parsed)) {
    throw new Error(
      `dragon_bindings yaml must be a top-level list, got ${typeof parsed}: ${yamlPath}`
    );
  }

  const rows: DragonBinding[] = [];
  parsed.forEach((row: unknown, i: number) => {
    if (typeof row !== 'object' || row === null) {
      throw new Error(`dragon_bindings yaml entry ${i} is not an object`);
    }
    const r = row as RawBindingRow;
    if (typeof r.biz_module !== 'string' || typeof r.dsl !== 'string') {
      throw new Error(
        `dragon_bindings yaml entry ${i} is missing biz_module or dsl`
      );
    }
    rows.push({
      bizModule: r.biz_module,
      dslFile: r.dsl,
      jsonFile: typeof r.json === 'string' && r.json.length > 0 ? r.json : null,
      note: typeof r.note === 'string' ? r.note : undefined,
    });
  });
  return rows;
}

/** Reverse lookup: which biz_modules ship through this json_file? */
export function bizModulesForJson(
  bindings: readonly DragonBinding[],
  jsonFile: string
): string[] {
  const out = new Set<string>();
  for (const b of bindings) {
    if (b.jsonFile === jsonFile) {
      out.add(b.bizModule);
    }
  }
  return [...out].sort();
}

/** All unique JSON files referenced by the bindings (non-null only). */
export function uniqueJsonFiles(bindings: readonly DragonBinding[]): string[] {
  const s = new Set<string>();
  for (const b of bindings) {
    if (b.jsonFile) s.add(b.jsonFile);
  }
  return [...s].sort();
}
