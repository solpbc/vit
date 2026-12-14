// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { readStdin } from '../../src/cmd/ship.js';

const vitBin = join(import.meta.dir, '..', '..', 'bin', 'vit.js');
const DID = 'did:plc:shipstdintest00000000001';
const BEACON = 'vit:github.com/test/ship-stdin';

let server;
let origin;
let receivedPuts;
let workDir;

function makeIsolatedEnv(homeDir) {
  return {
    ...process.env,
    HOME: homeDir,
    XDG_CONFIG_HOME: join(homeDir, '.config'),
    CLAUDECODE: '1',
    GEMINI_CLI: '',
    CODEX_CI: '',
    OPENCODE: '',
    AI_AGENT: '',
    PI_CODING_AGENT: '',
  };
}

function seedProjectAndLogin(dir) {
  const dotVit = join(dir, '.vit');
  mkdirSync(dotVit, { recursive: true });
  writeFileSync(join(dotVit, 'config.json'), JSON.stringify({ beacon: BEACON }, null, 2) + '\n');
  writeFileSync(
    join(dotVit, 'login.json'),
    JSON.stringify({
      did: DID,
      handle: 'shipper.test',
      type: 'app-password',
      service: origin,
      session: {
        did: DID,
        handle: 'shipper.test',
        accessJwt: 'access-ship-1',
        refreshJwt: 'refresh-ship-1',
        active: true,
      },
    }, null, 2) + '\n',
  );
}

beforeAll(() => {
  server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const nsid = url.pathname.replace('/xrpc/', '');
      const json = (body, status = 200) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

      if (nsid === 'com.atproto.server.refreshSession') {
        return json({
          did: DID,
          handle: 'shipper.test',
          accessJwt: 'access-ship-2',
          refreshJwt: 'refresh-ship-2',
          active: true,
        });
      }
      if (nsid === 'com.atproto.server.getSession') {
        return json({ did: DID, handle: 'shipper.test', active: true, emailConfirmed: true, didDoc: {} });
      }
      if (nsid === 'com.atproto.repo.putRecord') {
        const body = await req.json();
        receivedPuts.push(body);
        return json({
          uri: `at://${body.repo}/${body.collection}/${body.rkey}`,
          cid: 'bafyreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku',
        });
      }
      return json({ error: 'MethodNotImplemented', message: nsid }, 501);
    },
  });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  server.stop(true);
});

beforeEach(() => {
  receivedPuts = [];
  workDir = join(tmpdir(), '.test-ship-stdin-' + Math.random().toString(36).slice(2));
  mkdirSync(join(workDir, 'home', '.config'), { recursive: true });
  mkdirSync(join(workDir, 'project'), { recursive: true });
});

afterEach(() => {
  if (workDir) rmSync(workDir, { recursive: true, force: true });
});

describe('readStdin helper', () => {
  test('returns empty string immediately when stream.isTTY is true without attaching listeners', async () => {
    const ttyStream = {
      isTTY: true,
      on() {
        throw new Error('should not listen on a TTY stream');
      },
      once() {
        throw new Error('should not listen on a TTY stream');
      },
    };
    expect(await readStdin(ttyStream)).toBe('');
  });

  test('returns empty string immediately when stream is already ended or destroyed', async () => {
    const endedStream = {
      isTTY: false,
      destroyed: true,
      on() {
        throw new Error('should not listen on a destroyed stream');
      },
      once() {
        throw new Error('should not listen on a destroyed stream');
      },
    };
    expect(await readStdin(endedStream)).toBe('');
  });

  test('reassembles split multi-byte UTF-8 Buffer chunks and trims surrounding whitespace', async () => {
    const full = Buffer.from('  line one\nrocket 🚀 and café\n  ', 'utf-8');
    // Split right in the middle of the 4-byte 🚀 sequence
    const emojiIdx = full.indexOf(Buffer.from('🚀', 'utf-8'));
    const part1 = full.subarray(0, emojiIdx + 2);
    const part2 = full.subarray(emojiIdx + 2);
    const stream = Readable.from([part1, part2]);
    expect(await readStdin(stream)).toBe('line one\nrocket 🚀 and café');
  });

  test('propagates stream read errors instead of returning empty string', async () => {
    const failing = new Readable({
      read() {
        this.destroy(new Error('simulated stdin failure'));
      },
    });
    await expect(readStdin(failing)).rejects.toThrow('simulated stdin failure');
  });

  test('propagates stream.errored on a pre-errored destroyed stream instead of returning empty string', async () => {
    const preErrored = new Readable({ read() {} });
    preErrored.on('error', () => {});
    preErrored.destroy(new Error('pre-existing stdin error'));
    await expect(readStdin(preErrored)).rejects.toThrow('pre-existing stdin error');
  });

  test('rejects on premature close after partial chunks instead of returning truncated body', async () => {
    let pushed = false;
    const truncated = new Readable({
      read() {
        if (!pushed) {
          pushed = true;
          this.push(Buffer.from('partial body'));
          queueMicrotask(() => this.destroy());
        }
      },
    });
    await expect(readStdin(truncated)).rejects.toThrow(/stdin closed before EOF/i);
  });
});

describe('vit ship over Bun.spawn socket-backed stdin', () => {
  for (const runtime of ['bun', 'node']) {
    test(`${runtime} delivers multi-line UTF-8 piped body verbatim to putRecord`, async () => {
      const proj = join(workDir, 'project');
      seedProjectAndLogin(proj);
      const bodyText = 'First line\nSecond line with café & 🚀\nThird line';

      const proc = Bun.spawn(
        [runtime, vitBin, 'ship', '--title', 'Stdin Test', '--description', 'Checks piped body', '--ref', 'stdin-socket-test', '--did', DID, '--json'],
        {
          cwd: proj,
          env: makeIsolatedEnv(join(workDir, 'home')),
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      proc.stdin.write(`\n${bodyText}\n`);
      proc.stdin.end();

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      expect(JSON.parse(stdout).ok).toBe(true);
      expect(receivedPuts.length).toBe(1);
      expect(receivedPuts[0].record.text).toBe(bodyText);
    });

    test(`${runtime} rejects empty piped stdin with body-required error`, async () => {
      const proj = join(workDir, 'project');
      seedProjectAndLogin(proj);

      const proc = Bun.spawn(
        [runtime, vitBin, 'ship', '--title', 'Empty Test', '--description', 'Checks empty body', '--ref', 'empty-stdin-test', '--did', DID, '--json'],
        {
          cwd: proj,
          env: makeIsolatedEnv(join(workDir, 'home')),
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      proc.stdin.end();

      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      expect(exitCode).not.toBe(0);
      expect(stdout + stderr).toContain('cap body is required via stdin');
      expect(receivedPuts.length).toBe(0);
    });
  }
});
