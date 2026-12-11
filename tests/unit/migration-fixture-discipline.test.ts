import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { applyCurrentD1Schema, migrationFiles } from '../support/migrations.js';
import { createSimulatedD1 } from '../support/simulated-d1.js';
import { D1Adapter } from '../../src/db/d1-adapter.js';

/**
 * SWB-TEST-SCHEMA-001 — a suite may not pin a hand-maintained migration list.
 *
 * The original defect: three adversarial suites hardcoded `0001…0006` and broke
 * together (as an unrelated HTTP 500) when `0007` added columns the access read
 * path selected. Nothing in the repository noticed that the tests had fallen
 * behind the schema. This guard is the cheap notice.
 *
 * A test that deliberately exercises an OLDER or PARTIAL schema is legitimate,
 * but it must be named here so the exception is a recorded decision instead of
 * an accident that silently rots. Fresh current-schema fixtures call
 * `applyCurrentD1Schema()`.
 */

// Deliberate schema-history fixtures. Each one names individual migrations
// because the test IS about that migration's own behaviour, so applying the
// current chain would destroy the thing under test.
const HISTORICAL_SCHEMA_FIXTURES = new Set([
  // Proves operator re-run ordering and duplicate-column refusal between 0006 and 0007.
  'tests/integration/enrolment-migration-order.test.ts',
  // Proves 0005 suspension state applies to a 0001-era database and is safe to re-apply.
  'tests/integration/lifecycle-migration.test.ts',
  // Proves 0003/0004 backfill behaviour on legacy pre-repair work-state rows.
  'tests/integration/work-consolidation-repairs.test.ts',
]);

const MIGRATION_LITERAL = /\b\d{4}_[a-z0-9_]+\.sql\b/;

function testFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      out.push(...testFiles(path));
    } else if (entry.name.endsWith('.ts')) {
      out.push(path);
    }
  }
  return out;
}

const repoPath = (path: string) => relative(process.cwd(), path).split(sep).join('/');

describe('SWB-TEST-SCHEMA-001: migration fixture discipline', () => {
  it('no suite hardcodes migration filenames outside the historical-schema allowlist', () => {
    const offenders: string[] = [];
    for (const file of testFiles(join(process.cwd(), 'tests'))) {
      const rel = repoPath(file);
      if (rel === 'tests/support/migrations.ts') continue; // the discovery helper itself
      if (HISTORICAL_SCHEMA_FIXTURES.has(rel)) continue;
      if (MIGRATION_LITERAL.test(readFileSync(file, 'utf8'))) offenders.push(rel);
    }
    expect(
      offenders,
      'these suites enumerate migrations by hand, so they will fall behind the schema silently; ' +
        'use applyCurrentD1Schema() from tests/support/migrations.ts, or add the file to ' +
        'HISTORICAL_SCHEMA_FIXTURES if it deliberately exercises an older schema'
    ).toEqual([]);
  });

  it('the discovered chain is every file on disk, in filename order', () => {
    const onDisk = readdirSync(join(process.cwd(), 'src/db/migrations'))
      .filter(name => /^\d{4}_.+\.sql$/.test(name))
      .sort();
    expect(migrationFiles().map(file => file.split(/[\\/]/).pop())).toEqual(onDisk);
    expect(onDisk.length).toBeGreaterThan(0);
  });

  it('applying the discovered chain yields the current schema, not a stale one', async () => {
    const d1 = createSimulatedD1();
    await applyCurrentD1Schema(d1);
    const db = new D1Adapter(d1);
    // Columns introduced by the most recent behaviour-bearing migrations. If a
    // suite were left on a stale list, these reads fail with "no such column".
    const grant = await db.queryFirst<{ name: string }>(
      `SELECT name FROM pragma_table_info('access_bindings') WHERE name = 'enrol_election'`
    );
    expect(grant, 'migration 0007 (enrolment election) must be applied').not.toBeNull();
    const presence = await db.queryFirst<{ name: string }>(
      `SELECT name FROM pragma_table_info('endpoint_status') WHERE name = 'receiving'`
    );
    expect(presence, 'migration 0010 (presence receiving) must be applied').not.toBeNull();
  });
});
