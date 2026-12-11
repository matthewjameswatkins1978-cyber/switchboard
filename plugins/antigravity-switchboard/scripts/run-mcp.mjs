#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const realHere = fs.realpathSync(here);
let installedRepoRoot = null;
const repoRootFile = path.join(realHere, '.repo-root');
if (fs.existsSync(repoRootFile)) {
  installedRepoRoot = fs.readFileSync(repoRootFile, 'utf8').trim() || null;
}

const candidates = [
  path.resolve(realHere, '..', '..', '..', 'bin', 'sb-mcp.js'),
  process.env.SWITCHBOARD_HOME ? path.join(process.env.SWITCHBOARD_HOME, 'bin', 'sb-mcp.js') : null,
  installedRepoRoot ? path.join(installedRepoRoot, 'bin', 'sb-mcp.js') : null,
].filter(Boolean);

const target = candidates.find((c) => fs.existsSync(c));
if (!target) {
  console.error('Switchboard MCP entrypoint not found. Set SWITCHBOARD_HOME or write scripts/.repo-root.');
  process.exit(1);
}

await import(pathToFileURL(target).href);
