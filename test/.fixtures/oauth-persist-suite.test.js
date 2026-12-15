// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { describe, test, expect, beforeAll, afterAll, beforeEach, afterEach } from 'bun:test';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { restoreAgent, writeJsonAtomic } from '../../src/lib/oauth.js';
import { configDir, configPath } from '../../src/lib/paths.js';

const DID = 'did:plc:alicepersist000000000001';
const SIBLING_DID = 'did:plc:bobpersist00000000000002';
const LATER_SIBLING_DID = 'did:plc:carolpersist000000000003';

let server;
let origin;
let state;
let workDir;
let origCwd;
let chmodDirs = [];

function resetPdsState() {
  state = {
    expectedRefresh: 'refresh-1',
    currentAccess: 'access-1',
    handle: 'alice.test',
    nextHandle: 'alice-new.test',
    seq: 1,
    refreshMode: 'rotate', // 'rotate' | 'expired' | 'server-error'
    failNextGetSessionWithExpired: false,
    refreshCalls: [],
  };
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function handlePds(req) {
  const url = new URL(req.url);
  const nsid = url.pathname.replace('/xrpc/', '');
  const auth = req.headers.get('authorization') || '';

  if (nsid === 'com.atproto.server.refreshSession') {
    state.refreshCalls.push(auth);
    if (state.refreshMode === 'expired') {
      return json({ error: 'ExpiredToken', message: 'Token has expired' }, 400);
    }
    if (state.refreshMode === 'server-error') {
      return json({ error: 'InternalServerError', message: 'backend unavailable' }, 500);
    }
    if (auth !== `Bearer ${state.expectedRefresh}`) {
      return json({ error: 'ExpiredToken', message: 'Refresh token already spent' }, 400);
    }
    state.seq += 1;
    const nextAccess = `access-${state.seq}`;
    const nextRefresh = `refresh-${state.seq}`;
    state.currentAccess = nextAccess;
    state.expectedRefresh = nextRefresh;
    if (state.nextHandle) {
      state.handle = state.nextHandle;
    }
    return json({
      did: DID,
      handle: state.handle,
      accessJwt: nextAccess,
      refreshJwt: nextRefresh,
      active: true,
    });
  }

  if (nsid === 'com.atproto.server.getSession') {
    if (state.failNextGetSessionWithExpired) {
      state.failNextGetSessionWithExpired = false;
      return json({ error: 'ExpiredToken', message: 'Access token expired' }, 401);
    }
    if (auth !== `Bearer ${state.currentAccess}`) {
      return json({ error: 'AuthenticationRequired', message: 'Bad access token' }, 401);
    }
    return json({
      did: DID,
      handle: state.handle,
      active: true,
      emailConfirmed: true,
      didDoc: {},
    });
  }

  return json({ error: 'MethodNotImplemented', message: nsid }, 501);
}

function captureOutput() {
  const warnings = [];
  const logs = [];
  const origWarn = console.warn;
  const origLog = console.log;
  console.warn = (...a) => warnings.push(a.join(' '));
  console.log = (...a) => logs.push(a.join(' '));
  return {
    warnings,
    logs,
    restore() {
      console.warn = origWarn;
      console.log = origLog;
    },
  };
}

function seedLocal(payload, { compact = false } = {}) {
  const dir = join(workDir, '.vit');
  mkdirSync(dir, { recursive: true });
  const p = join(dir, 'login.json');
  const raw = typeof payload === 'string'
    ? payload
    : compact
      ? JSON.stringify(payload)
      : JSON.stringify(payload, null, 2) + '\n';
  writeFileSync(p, raw);
  return p;
}

function seedGlobal(payload, { compact = false } = {}) {
  mkdirSync(configDir, { recursive: true });
  const p = configPath('session.json');
  const raw = typeof payload === 'string'
    ? payload
    : compact
      ? JSON.stringify(payload)
      : JSON.stringify(payload, null, 2) + '\n';
  writeFileSync(p, raw);
  return p;
}

function baseSession() {
  return {
    did: DID,
    handle: 'alice.test',
    accessJwt: 'access-1',
    refreshJwt: 'refresh-1',
    active: true,
  };
}

beforeAll(() => {
  origCwd = process.cwd();
  server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: handlePds });
  origin = `http://127.0.0.1:${server.port}`;
});

afterAll(() => {
  process.chdir(origCwd);
  server.stop(true);
});

beforeEach(() => {
  resetPdsState();
  chmodDirs = [];
  workDir = join(tmpdir(), '.test-oauth-persist-work-' + Math.random().toString(36).slice(2));
  mkdirSync(workDir, { recursive: true });
  process.chdir(workDir);
  const sessionFile = configPath('session.json');
  if (existsSync(sessionFile)) rmSync(sessionFile, { force: true });
});

afterEach(() => {
  process.chdir(origCwd);
  for (const dir of chmodDirs.reverse()) {
    try { chmodSync(dir, 0o755); } catch {}
  }
  if (workDir) rmSync(workDir, { recursive: true, force: true });
  const sessionFile = configPath('session.json');
  if (existsSync(sessionFile)) rmSync(sessionFile, { force: true });
});

describe('restoreAgent app-password session persistence', () => {
  test('local .vit/login.json persists rotated tokens, updated handle, 0o600 mode, and mid-session refreshes', async () => {
    const localPath = seedLocal({
      did: DID,
      handle: 'alice.test',
      type: 'app-password',
      service: origin,
      session: baseSession(),
    });

    const first = await restoreAgent(DID);
    expect(first.session).toEqual({ did: DID, handle: 'alice-new.test' });
    const afterFirst = JSON.parse(readFileSync(localPath, 'utf-8'));
    expect(afterFirst.did).toBe(DID);
    expect(afterFirst.type).toBe('app-password');
    expect(afterFirst.service).toBe(origin);
    expect(afterFirst.handle).toBe('alice-new.test');
    expect(afterFirst.session.accessJwt).toBe('access-2');
    expect(afterFirst.session.refreshJwt).toBe('refresh-2');
    if (process.platform !== 'win32') {
      expect(statSync(localPath).mode & 0o777).toBe(0o600);
    }

    // Second restoreAgent reuses refresh-2 against strict rotating PDS
    state.nextHandle = 'alice-third.test';
    const second = await restoreAgent(DID);
    expect(second.session).toEqual({ did: DID, handle: 'alice-third.test' });
    const afterSecond = JSON.parse(readFileSync(localPath, 'utf-8'));
    expect(afterSecond.session.accessJwt).toBe('access-3');
    expect(afterSecond.session.refreshJwt).toBe('refresh-3');
    expect(afterSecond.handle).toBe('alice-third.test');

    // Mid-session 401 triggers refreshSession and persists access-4/refresh-4
    state.failNextGetSessionWithExpired = true;
    state.nextHandle = 'alice-mid.test';
    const res = await second.agent.com.atproto.server.getSession();
    expect(res.data.did).toBe(DID);
    const afterMid = JSON.parse(readFileSync(localPath, 'utf-8'));
    expect(afterMid.session.accessJwt).toBe('access-4');
    expect(afterMid.session.refreshJwt).toBe('refresh-4');
    expect(afterMid.handle).toBe('alice-mid.test');
  });

  test('global session.json persists rotated tokens across restores and preserves existing and concurrently added sibling DIDs', async () => {
    const siblingEntry = { type: 'app-password', service: 'https://sibling.test', session: { did: SIBLING_DID, accessJwt: 'sib-a', refreshJwt: 'sib-r' } };
    const sessionFile = seedGlobal({
      [SIBLING_DID]: siblingEntry,
      [DID]: {
        type: 'app-password',
        service: origin,
        session: baseSession(),
      },
    });

    const first = await restoreAgent(DID);
    expect(first.session).toEqual({ did: DID, handle: 'alice-new.test' });
    const afterFirst = JSON.parse(readFileSync(sessionFile, 'utf-8'));
    expect(afterFirst[SIBLING_DID]).toEqual(siblingEntry);
    expect(afterFirst[DID].session.accessJwt).toBe('access-2');
    expect(afterFirst[DID].session.refreshJwt).toBe('refresh-2');
    expect(afterFirst[DID].session.handle).toBe('alice-new.test');
    if (process.platform !== 'win32') {
      expect(statSync(sessionFile).mode & 0o777).toBe(0o600);
    }

    // Add a new sibling DID on disk after restoreAgent started, then trigger mid-session refresh
    const laterSibling = { type: 'app-password', service: 'https://later.test', session: { did: LATER_SIBLING_DID, accessJwt: 'lat-a', refreshJwt: 'lat-r' } };
    afterFirst[LATER_SIBLING_DID] = laterSibling;
    writeFileSync(sessionFile, JSON.stringify(afterFirst, null, 2) + '\n');

    state.failNextGetSessionWithExpired = true;
    state.nextHandle = 'alice-mid.test';
    const res = await first.agent.com.atproto.server.getSession();
    expect(res.data.did).toBe(DID);

    const afterMid = JSON.parse(readFileSync(sessionFile, 'utf-8'));
    expect(afterMid[SIBLING_DID]).toEqual(siblingEntry);
    expect(afterMid[LATER_SIBLING_DID]).toEqual(laterSibling);
    expect(afterMid[DID].session.accessJwt).toBe('access-3');
    expect(afterMid[DID].session.refreshJwt).toBe('refresh-3');

    // Second restoreAgent reuses refresh-3 cleanly
    state.nextHandle = 'alice-fourth.test';
    const second = await restoreAgent(DID);
    expect(second.session).toEqual({ did: DID, handle: 'alice-fourth.test' });
    const afterSecond = JSON.parse(readFileSync(sessionFile, 'utf-8'));
    expect(afterSecond[DID].session.refreshJwt).toBe('refresh-4');
  });

  test('global persistSession does not clobber a newer OAuth entry for the same DID', async () => {
    const sessionFile = seedGlobal({
      [DID]: {
        type: 'app-password',
        service: origin,
        session: baseSession(),
      },
    });

    const { agent } = await restoreAgent(DID);

    // Replace DID entry on disk with an OAuth session before a mid-session refresh
    const oauthContent = JSON.stringify({
      [DID]: {
        dpopJwk: { kty: 'EC', crv: 'P-256' },
        tokenSet: { sub: DID, access_token: 'oauth-tok', refresh_token: 'oauth-ref' },
      },
    }, null, 2) + '\n';
    writeFileSync(sessionFile, oauthContent);

    const out = captureOutput();
    try {
      state.failNextGetSessionWithExpired = true;
      const res = await agent.com.atproto.server.getSession();
      expect(res.data.did).toBe(DID);
    } finally {
      out.restore();
    }

    expect(readFileSync(sessionFile, 'utf-8')).toBe(oauthContent);
    expect(out.logs).toEqual([]);
    expect(out.warnings.some(w => w.includes('warning: failed to persist session'))).toBe(true);
  });

  test('local 400 ExpiredToken rejects directly without falling through to global or touching login.json', async () => {
    const localPath = seedLocal({
      did: DID,
      handle: 'alice.test',
      type: 'app-password',
      service: origin,
      session: baseSession(),
    }, { compact: true });
    // Seed a valid global session for the same DID to prove we do NOT fall through
    seedGlobal({
      [DID]: {
        type: 'app-password',
        service: origin,
        session: baseSession(),
      },
    });
    const beforeBytes = readFileSync(localPath, 'utf-8');
    const beforeIno = statSync(localPath).ino;
    state.refreshMode = 'expired';

    const out = captureOutput();
    let caught;
    try {
      await restoreAgent(DID);
    } catch (err) {
      caught = err;
    } finally {
      out.restore();
    }

    expect(caught).toBeDefined();
    expect(caught.error || caught.message).toMatch(/ExpiredToken|Token has expired/i);
    expect(caught.message).not.toContain('deleted by another process');
    expect(out.warnings.some(w => w.includes('failed to read'))).toBe(false);
    expect(readFileSync(localPath, 'utf-8')).toBe(beforeBytes);
    expect(statSync(localPath).ino).toBe(beforeIno);
    expect(state.refreshCalls.length).toBe(1);
  });

  test('global 400 ExpiredToken rejects directly without OAuth fallthrough or touching session.json', async () => {
    const sessionFile = seedGlobal({
      [DID]: {
        type: 'app-password',
        service: origin,
        session: baseSession(),
      },
    }, { compact: true });
    const beforeBytes = readFileSync(sessionFile, 'utf-8');
    const beforeIno = statSync(sessionFile).ino;
    state.refreshMode = 'expired';

    const out = captureOutput();
    let caught;
    try {
      await restoreAgent(DID);
    } catch (err) {
      caught = err;
    } finally {
      out.restore();
    }

    expect(caught).toBeDefined();
    expect(caught.error || caught.message).toMatch(/ExpiredToken|Token has expired/i);
    expect(caught.message).not.toContain('deleted by another process');
    expect(out.warnings.some(w => w.includes('failed to read'))).toBe(false);
    expect(readFileSync(sessionFile, 'utf-8')).toBe(beforeBytes);
    expect(statSync(sessionFile).ino).toBe(beforeIno);
  });

  test('HTTP 500 network-error leaves compact local login.json and global session.json bytes and inodes untouched', async () => {
    // Local branch
    const localPath = seedLocal({
      did: DID,
      handle: 'alice.test',
      type: 'app-password',
      service: origin,
      session: baseSession(),
    }, { compact: true });
    const localBytes = readFileSync(localPath, 'utf-8');
    const localIno = statSync(localPath).ino;
    state.refreshMode = 'server-error';

    let out = captureOutput();
    let localErr;
    try {
      await restoreAgent(DID);
    } catch (err) {
      localErr = err;
    } finally {
      out.restore();
    }
    expect(localErr).toBeDefined();
    expect(localErr.message).not.toContain('deleted by another process');
    expect(out.warnings.some(w => w.includes('failed to read'))).toBe(false);
    expect(readFileSync(localPath, 'utf-8')).toBe(localBytes);
    expect(statSync(localPath).ino).toBe(localIno);

    // Global branch (remove local first)
    rmSync(localPath, { force: true });
    const sessionFile = seedGlobal({
      [DID]: {
        type: 'app-password',
        service: origin,
        session: baseSession(),
      },
    }, { compact: true });
    const globalBytes = readFileSync(sessionFile, 'utf-8');
    const globalIno = statSync(sessionFile).ino;

    out = captureOutput();
    let globalErr;
    try {
      await restoreAgent(DID);
    } catch (err) {
      globalErr = err;
    } finally {
      out.restore();
    }
    expect(globalErr).toBeDefined();
    expect(globalErr.message).not.toContain('deleted by another process');
    expect(out.warnings.some(w => w.includes('failed to read'))).toBe(false);
    expect(readFileSync(sessionFile, 'utf-8')).toBe(globalBytes);
    expect(statSync(sessionFile).ino).toBe(globalIno);
  });

  test('malformed or JSON null .vit/login.json warns and falls through to valid global session.json', async () => {
    for (const badContent of ['{not json', 'null']) {
      resetPdsState();
      seedLocal(badContent);
      seedGlobal({
        [DID]: {
          type: 'app-password',
          service: origin,
          session: baseSession(),
        },
      });

      const out = captureOutput();
      let restored;
      try {
        restored = await restoreAgent(DID);
      } finally {
        out.restore();
      }
      expect(restored.session.did).toBe(DID);
      expect(restored.agent.session.accessJwt).toBe('access-2');
      expect(out.warnings.some(w => w.includes('warning: failed to read'))).toBe(true);
    }
  });

  test('corrupt or non-object session.json before mid-session refresh warns on stderr, preserves file, and retried call succeeds', async () => {
    for (const badContent of ['{broken', '[]']) {
      resetPdsState();
      const sessionFile = seedGlobal({
        [DID]: {
          type: 'app-password',
          service: origin,
          session: baseSession(),
        },
      });
      const { agent } = await restoreAgent(DID);
      writeFileSync(sessionFile, badContent);

      const out = captureOutput();
      let res;
      try {
        state.failNextGetSessionWithExpired = true;
        res = await agent.com.atproto.server.getSession();
      } finally {
        out.restore();
      }

      expect(res.data.did).toBe(DID);
      expect(readFileSync(sessionFile, 'utf-8')).toBe(badContent);
      expect(out.logs).toEqual([]);
      expect(out.warnings.some(w => w.includes('warning: failed to persist session'))).toBe(true);
    }
  });

  test('read-only .vit directory logs real write error without masking as ENOENT and still resolves restored session', async () => {
    if (process.platform === 'win32' || process.getuid?.() === 0) return;

    const localPath = seedLocal({
      did: DID,
      handle: 'alice.test',
      type: 'app-password',
      service: origin,
      session: baseSession(),
    });
    const dotVit = join(workDir, '.vit');
    chmodSync(dotVit, 0o555);
    chmodDirs.push(dotVit);

    const out = captureOutput();
    let restored;
    try {
      restored = await restoreAgent(DID);
    } finally {
      out.restore();
    }

    expect(restored.agent.session.accessJwt).toBe('access-2');
    expect(out.logs).toEqual([]);
    const persistWarn = out.warnings.find(w => w.includes('warning: failed to persist session'));
    expect(persistWarn).toBeDefined();
    expect(persistWarn).not.toContain('ENOENT');
    expect(readdirSync(dotVit).filter(f => f.includes('.tmp.'))).toEqual([]);
    expect(JSON.parse(readFileSync(localPath, 'utf-8')).session.refreshJwt).toBe('refresh-1');
  });

  test('writeJsonAtomic unlinks created temp file and preserves rename error when target is a non-empty directory', () => {
    const parent = join(workDir, 'atomic-test');
    const targetDir = join(parent, 'target.json');
    mkdirSync(targetDir, { recursive: true });
    writeFileSync(join(targetDir, 'keep.txt'), 'non-empty');

    let caught;
    try {
      writeJsonAtomic(targetDir, { hello: 'world' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeDefined();
    expect(['EISDIR', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES']).toContain(caught.code);
    expect(readdirSync(parent).filter(f => f.includes('.tmp.'))).toEqual([]);
  });
});
