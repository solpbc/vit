// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Module mocks are process-global in Bun, and paths.js binds HOME/XDG_CONFIG_HOME
// at import time. Spawn with an isolated temp home before any vit module loads.
test('vit skim surfaces per-account read failures cleanly', async () => {
  const homeDir = join(tmpdir(), '.test-skim-failures-home-' + Math.random().toString(36).slice(2));
  const configHome = join(homeDir, '.config');
  mkdirSync(configHome, { recursive: true });

  try {
    const proc = Bun.spawn(
      ['bun', 'test', join(import.meta.dir, '.fixtures/skim-failures-suite.test.js')],
      {
        stdin: 'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
        env: {
          ...process.env,
          HOME: homeDir,
          XDG_CONFIG_HOME: configHome,
        },
      },
    );
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(code, `${stdout}\n${stderr}`).toBe(0);
  } finally {
    rmSync(homeDir, { recursive: true, force: true });
  }
}, 30_000);
