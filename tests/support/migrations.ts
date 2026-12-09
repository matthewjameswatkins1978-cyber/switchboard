import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

// Fresh current-schema fixtures must follow the operator migration order.
// Tests deliberately exercising an older schema should keep an explicit list.
export function migrationFiles(): string[] {
  const root = join(process.cwd(), 'src/db/migrations');
  const files = readdirSync(root).filter(name => /^\d{4}_.+\.sql$/.test(name)).sort();
  if (!files.length) throw new Error('No D1 migrations found in ' + root);
  return files.map(name => join(root, name));
}

export async function applyCurrentD1Schema<T>(binding: {
  prepare(sql: string): T;
  batch(statements: T[]): Promise<unknown>;
}): Promise<void> {
  for (const file of migrationFiles()) {
    const sql = readFileSync(file, 'utf8');
    // Current migrations contain simple DDL/DML. Fail loudly rather than
    // silently mis-split a future compound trigger.
    const body = sql.split('\n').filter(line => !line.trimStart().startsWith('--')).join('\n');
    if (/CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(body)) throw new Error('Compound migration requires operator runner: ' + file);
    const statements = body.split(';').map(statement => statement.trim()).filter(Boolean);
    if (statements.length) await binding.batch(statements.map(statement => binding.prepare(statement)));
  }
}
