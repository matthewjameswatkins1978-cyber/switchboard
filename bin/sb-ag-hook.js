#!/usr/bin/env node
import { runHookCli } from '../dist/adapters/antigravity/hook-cli.js';

const eventArg = process.argv[2];
runHookCli(eventArg)
  .then((out) => {
    process.stdout.write(out);
  })
  .catch(() => {
    process.stdout.write('{}');
  });
