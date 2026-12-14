// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { expect, test } from 'bun:test';
import { join } from 'node:path';

// Run in an isolated subprocess so process-global mock.module calls in other
// test files cannot contaminate src/cmd/ship.js imports.
test('vit ship reads stdin asynchronously across socket-backed pipes and streams', async () => {
  const proc = Bun.spawn(
    ['bun', 'test', join(import.meta.dir, '.fixtures/ship-stdin-suite.test.js')],
    {
      stdin: 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      env: process.env,
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect(code, `${stdout}\n${stderr}`).toBe(0);
}, 30_000);
