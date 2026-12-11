#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

function resolveRepoBin(binName) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const realHere = fs.realpathSync(here);
  let installedRepoRoot = null;
  const repoRootFile = path.join(realHere, '.repo-root');
  if (fs.existsSync(repoRootFile)) {
    installedRepoRoot = fs.readFileSync(repoRootFile, 'utf8').trim() || null;
  }

  const candidates = [
    path.resolve(realHere, '..', '..', '..', 'bin', binName),
    process.env.SWITCHBOARD_HOME ? path.join(process.env.SWITCHBOARD_HOME, 'bin', binName) : null,
    installedRepoRoot ? path.join(installedRepoRoot, 'bin', binName) : null,
  ].filter(Boolean);

  return candidates.find((c) => fs.existsSync(c)) ?? null;
}

const target = resolveRepoBin('sb-ag-hook.js');
if (!target) {
  // Fail open so a misconfigured plugin path never blocks the agent loop.
  process.stdout.write('{}');
  process.exit(0);
}

await import(pathToFileURL(target).href);
