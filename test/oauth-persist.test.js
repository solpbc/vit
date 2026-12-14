// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { expect, test } from 'bun:test';
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// paths.js binds HOME and XDG_CONFIG_HOME at import time. Run the suite in a
// child process with an isolated temp home before any vit module loads.
test('restoreAgent persists rotated app-password sessions and surfaces errors cleanly', async () => {
  const homeDir = join(tmpdir(), '.test-oauth-persist-home-' + Math.random().toString(36).slice(2));
  const configHome = join(homeDir, '.config');
  mkdirSync(configHome, { recursive: true });

  try {
    const proc = Bun.spawn(
      ['bun', 'test', join(import.meta.dir, '.fixtures/oauth-persist-suite.test.js')],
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
