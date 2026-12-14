// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

// Executed in an isolated subprocess by test/skim-failures.test.js with temp HOME/XDG_CONFIG_HOME.
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from 'bun:test';
import { Command } from 'commander';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const BEACON = 'vit:github.com/solpbc/vit';

let handleToDid = new Map();
let describeRepoResponses = new Map();
let plcHandlers = new Map();
let pdsHandlers = new Map();
let pdsRequests = [];
let didCounter = 0;

function nextDid(label) {
  didCounter += 1;
  return `did:plc:skimtest-${label}-${didCounter}`;
}

const fakeAgent = {
  resolveHandle: async ({ handle }) => {
    const did = handleToDid.get(handle);
    if (!did) throw new Error(`handle not found: ${handle}`);
    return { data: { did } };
  },
  com: {
    atproto: {
      repo: {
        describeRepo: async ({ repo }) => {
          const entry = describeRepoResponses.get(repo);
          if (entry instanceof Error) throw entry;
          if (!entry) throw new Error(`describeRepo failed for ${repo}`);
          return { data: { handle: entry } };
        },
      },
    },
  },
};

mock.module('../../src/lib/oauth.js', () => ({
  restoreAgent: async () => ({
    agent: fakeAgent,
    session: { serverMetadata: { issuer: 'http://127.0.0.1' } },
  }),
}));

const { default: registerSkim } = await import('../../src/cmd/skim.js');

function writeConfig(dir, config) {
  mkdirSync(join(dir, '.vit'), { recursive: true });
  writeFileSync(join(dir, '.vit', 'config.json'), JSON.stringify(config, null, 2) + '\n');
}

function writeFollowing(dir, list) {
  mkdirSync(join(dir, '.vit'), { recursive: true });
  writeFileSync(join(dir, '.vit', 'following.json'), JSON.stringify(list, null, 2) + '\n');
}

function makeCap(did, ref, title = 'Sample Cap') {
  return {
    uri: `at://${did}/org.v-it.cap/3ktest`,
    cid: `bafy-${ref}`,
    value: {
      $type: 'org.v-it.cap',
      ref,
      title,
      description: `Description for ${ref}`,
      text: 'body',
      beacon: BEACON,
      createdAt: '2026-12-13T00:00:00.000Z',
    },
  };
}

async function runSkim(args) {
  const program = new Command();
  program.exitOverride();
  registerSkim(program);
  await program.parseAsync(['skim', ...args], { from: 'user' });
}

describe('vit skim failure surfacing', () => {
  let server;
  let pdsUrl;
  let originalFetch;
  let testDir;
  let cwdSpy;
  let logSpy;
  let errorSpy;
  let savedEnv;

  beforeAll(() => {
    server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === '/xrpc/com.atproto.repo.listRecords') {
          const repo = url.searchParams.get('repo');
          const collection = url.searchParams.get('collection');
          pdsRequests.push({ repo, collection });
          const handler = pdsHandlers.get(repo);
          if (!handler) {
            return new Response(JSON.stringify({ error: 'RepoNotFound' }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            });
          }
          const result = handler(collection);
          return new Response(JSON.stringify(result.body ?? {}), {
            status: result.status ?? 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        return new Response('not found', { status: 404 });
      },
    });
    pdsUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server?.stop(true);
  });

  beforeEach(() => {
    testDir = join(tmpdir(), '.test-skim-failures-' + Math.random().toString(36).slice(2));
    mkdirSync(testDir, { recursive: true });
    writeConfig(testDir, { beacon: BEACON });

    cwdSpy = spyOn(process, 'cwd').mockReturnValue(testDir);
    logSpy = spyOn(console, 'log').mockImplementation(() => {});
    errorSpy = spyOn(console, 'error').mockImplementation(() => {});

    savedEnv = {
      CLAUDECODE: process.env.CLAUDECODE,
      GEMINI_CLI: process.env.GEMINI_CLI,
      CODEX_CI: process.env.CODEX_CI,
      OPENCODE: process.env.OPENCODE,
      AI_AGENT: process.env.AI_AGENT,
      PI_CODING_AGENT: process.env.PI_CODING_AGENT,
    };
    process.env.CLAUDECODE = '1';
    process.env.GEMINI_CLI = '';
    process.env.CODEX_CI = '';
    process.env.OPENCODE = '';
    process.env.AI_AGENT = '';
    process.env.PI_CODING_AGENT = '';
    process.exitCode = 0;

    handleToDid = new Map();
    describeRepoResponses = new Map();
    plcHandlers = new Map();
    pdsHandlers = new Map();
    pdsRequests = [];

    originalFetch = global.fetch;
    global.fetch = async (input, init) => {
      const urlStr = String(input);
      if (urlStr.startsWith('https://plc.directory/')) {
        const did = urlStr.slice('https://plc.directory/'.length);
        const handler = plcHandlers.get(did);
        if (!handler) {
          throw new Error(`unmapped fake plc.directory lookup for ${did}`);
        }
        return handler();
      }
      if (urlStr.startsWith(`http://127.0.0.1:${server.port}/`)) {
        return originalFetch(input, init);
      }
      throw new Error(`blocked live HTTP request in test: ${urlStr}`);
    };
  });

  afterEach(() => {
    global.fetch = originalFetch;
    cwdSpy.mockRestore();
    logSpy.mockRestore();
    errorSpy.mockRestore();
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    process.exitCode = 0;
    rmSync(testDir, { recursive: true, force: true });
  });

  function stdoutText() {
    return logSpy.mock.calls.map(c => c.join(' ')).join('\n');
  }

  function stderrText() {
    return errorSpy.mock.calls.map(c => c.join(' ')).join('\n');
  }

  function registerPdsDid(did, handler) {
    plcHandlers.set(did, async () => ({
      ok: true,
      status: 200,
      async json() {
        return {
          service: [{ type: 'AtprotoPersonalDataServer', serviceEndpoint: pdsUrl }],
        };
      },
    }));
    pdsHandlers.set(did, handler);
  }

  function registerPlcFailure(did, { status = 404, noPds = false } = {}) {
    plcHandlers.set(did, async () => {
      if (noPds) {
        return { ok: true, status: 200, async json() { return { service: [] }; } };
      }
      return { ok: false, status, async json() { return {}; } };
    });
  }

  test('zero-failure empty accounts exit 0 with empty stderr and no failed key in JSON', async () => {
    const selfDid = nextDid('empty-self');
    describeRepoResponses.set(selfDid, 'self.test');
    registerPdsDid(selfDid, () => ({ status: 200, body: { records: [] } }));

    await runSkim(['--did', selfDid]);
    expect(process.exitCode).toBe(0);
    expect(stderrText()).toBe('');
    expect(stdoutText()).toContain('no caps');

    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', selfDid, '--json']);
    expect(process.exitCode).toBe(0);
    expect(stderrText()).toBe('');
    const parsed = JSON.parse(stdoutText());
    expect(parsed.ok).toBe(true);
    expect(parsed.items).toEqual([]);
    expect(parsed).not.toHaveProperty('failed');

    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', selfDid, '--skills']);
    expect(process.exitCode).toBe(0);
    expect(stderrText()).toBe('');
    expect(stdoutText()).toContain('no skills found');
  });

  test('zero-failure healthy cap read exits 0 with empty stderr and bare JSON array', async () => {
    const selfDid = nextDid('ok-self');
    describeRepoResponses.set(selfDid, 'self.test');
    registerPdsDid(selfDid, (col) => ({
      status: 200,
      body: { records: col === 'org.v-it.cap' ? [makeCap(selfDid, 'healthy-cap-one')] : [] },
    }));

    await runSkim(['--did', selfDid]);
    expect(process.exitCode).toBe(0);
    expect(stderrText()).toBe('');
    expect(stdoutText()).toContain('healthy-cap-one');

    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', selfDid, '--json']);
    expect(process.exitCode).toBe(0);
    expect(stderrText()).toBe('');
    const parsed = JSON.parse(stdoutText());
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].value.ref).toBe('healthy-cap-one');
  });

  test('--caps --skills together with zero failures does not misclassify as total failure', async () => {
    const selfDid = nextDid('both-flags');
    describeRepoResponses.set(selfDid, 'self.test');
    registerPdsDid(selfDid, () => ({ status: 200, body: { records: [] } }));

    await runSkim(['--did', selfDid, '--caps', '--skills']);
    expect(process.exitCode).toBe(0);
    expect(stderrText()).toBe('');
  });

  test('total failure for single --handle exits 1 with empty stdout in text mode and empty stderr in JSON mode', async () => {
    const selfDid = nextDid('self-h');
    const targetDid = nextDid('target-h');
    handleToDid.set('alice.test', targetDid);
    registerPdsDid(targetDid, () => ({ status: 500, body: { error: 'InternalServerError' } }));

    await runSkim(['--did', selfDid, '--handle', 'alice.test']);
    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    expect(stderrText()).toContain('@alice.test');
    expect(stderrText()).toContain('500');
    expect(stderrText()).toContain('hint:');

    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', selfDid, '--handle', 'alice.test', '--json']);
    expect(process.exitCode).toBe(1);
    expect(stderrText()).toBe('');
    const parsed = JSON.parse(stdoutText());
    expect(parsed.ok).toBe(false);
    expect(parsed.error).toContain('@alice.test');
    expect(parsed.failed).toHaveLength(1);
    expect(parsed.failed[0].did).toBe(targetDid);
    expect(parsed.failed[0].handle).toBe('alice.test');
    expect(parsed.failed[0].error).toContain('500');
  });

  test('total failure across multiple accounts covers resolvePds failure, PDS 500, and bare DID fallback without @', async () => {
    const selfDid = nextDid('multi-self');
    const missingPdsDid = nextDid('no-pds');
    // Self describeRepo fails so handle falls back to bare DID
    describeRepoResponses.set(selfDid, new Error('describeRepo unavailable'));
    registerPdsDid(selfDid, () => ({ status: 500, body: {} }));
    registerPlcFailure(missingPdsDid, { noPds: true });
    writeFollowing(testDir, [{ did: missingPdsDid, handle: 'nopds.test' }]);

    await runSkim(['--did', selfDid]);
    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    const errOut = stderrText();
    expect(errOut).toContain('2 accounts');
    expect(errOut).toContain('@nopds.test');
    expect(errOut).toContain('no PDS found');
    expect(errOut).toContain(`  ${selfDid}:`);
    expect(errOut).not.toContain(`@${selfDid}`);

    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', selfDid, '--json']);
    expect(process.exitCode).toBe(1);
    expect(stderrText()).toBe('');
    const parsed = JSON.parse(stdoutText());
    expect(parsed.ok).toBe(false);
    expect(parsed.failed).toHaveLength(2);
    expect(parsed.failed.map(f => f.did).sort()).toEqual([missingPdsDid, selfDid].sort());
  });

  test('vit skim --skills exits 1 on total failure in text and JSON modes', async () => {
    const selfDid = nextDid('skills-fail');
    describeRepoResponses.set(selfDid, 'skills.test');
    registerPdsDid(selfDid, () => ({ status: 500, body: {} }));

    await runSkim(['--did', selfDid, '--skills']);
    expect(process.exitCode).toBe(1);
    expect(stdoutText()).toBe('');
    expect(stderrText()).toContain('@skills.test');
    expect(stderrText()).toContain('500');

    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', selfDid, '--skills', '--json']);
    expect(process.exitCode).toBe(1);
    expect(stderrText()).toBe('');
    const parsed = JSON.parse(stdoutText());
    expect(parsed.ok).toBe(false);
    expect(parsed.failed).toHaveLength(1);
  });

  test('within-account mixed failure (caps 200, skills 500) preserves caps and warns on stderr for both --handle and multi-account', async () => {
    const selfDid = nextDid('mix-self');
    const peerDid = nextDid('mix-peer');
    handleToDid.set('mixed.test', peerDid);
    describeRepoResponses.set(selfDid, 'self.test');
    registerPdsDid(peerDid, (col) => {
      if (col === 'org.v-it.cap') {
        return { status: 200, body: { records: [makeCap(peerDid, 'preserved-cap-one')] } };
      }
      return { status: 500, body: {} };
    });
    registerPdsDid(selfDid, () => ({ status: 200, body: { records: [] } }));

    // Single-account --handle
    await runSkim(['--did', selfDid, '--handle', 'mixed.test', '--json']);
    expect(process.exitCode).toBe(0);
    const singleOut = JSON.parse(stdoutText());
    expect(Array.isArray(singleOut)).toBe(true);
    expect(singleOut).toHaveLength(1);
    expect(singleOut[0].value.ref).toBe('preserved-cap-one');
    expect(stderrText()).toContain('1 of 1');
    expect(stderrText()).toContain('@mixed.test');
    expect(stderrText()).toContain('skills:');

    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    // Multi-account
    writeFollowing(testDir, [{ did: peerDid, handle: 'mixed.test' }]);
    await runSkim(['--did', selfDid]);
    expect(process.exitCode).toBe(0);
    expect(stdoutText()).toContain('preserved-cap-one');
    expect(stderrText()).toContain('1 of 2');
    expect(stderrText()).toContain('@mixed.test');
    expect(stderrText()).toContain('skills:');
  });

  test('across-account partial failure returns readable caps and warns on stderr; empty readable accounts include failed in JSON', async () => {
    const selfDid = nextDid('part-self');
    const badDid = nextDid('part-bad');
    describeRepoResponses.set(selfDid, 'good.test');
    registerPdsDid(selfDid, (col) => ({
      status: 200,
      body: { records: col === 'org.v-it.cap' ? [makeCap(selfDid, 'readable-cap-one')] : [] },
    }));
    registerPlcFailure(badDid, { status: 404 });
    writeFollowing(testDir, [{ did: badDid, handle: 'down.test' }]);

    await runSkim(['--did', selfDid, '--json']);
    expect(process.exitCode).toBe(0);
    const parsedArr = JSON.parse(stdoutText());
    expect(Array.isArray(parsedArr)).toBe(true);
    expect(parsedArr).toHaveLength(1);
    expect(parsedArr[0].value.ref).toBe('readable-cap-one');
    expect(stderrText()).toContain('1 of 2');
    expect(stderrText()).toContain('@down.test');

    // Now readable account has 0 matching caps
    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;
    pdsHandlers.set(selfDid, () => ({ status: 200, body: { records: [] } }));

    await runSkim(['--did', selfDid, '--json']);
    expect(process.exitCode).toBe(0);
    const parsedObj = JSON.parse(stdoutText());
    expect(parsedObj.ok).toBe(true);
    expect(parsedObj.items).toEqual([]);
    expect(parsedObj.failed).toHaveLength(1);
    expect(parsedObj.failed[0].did).toBe(badDid);
    expect(stderrText()).toContain('1 of 2');
    expect(stderrText()).toContain('@down.test');
  });

  test('truncates stderr failure lines past 5, does not truncate at exactly 5, expands under --verbose, and never truncates JSON failed', async () => {
    // Exactly 5 failing accounts
    const fiveSelf = nextDid('trunc5-self');
    describeRepoResponses.set(fiveSelf, 'self5.test');
    registerPlcFailure(fiveSelf, { status: 404 });
    const fourPeers = Array.from({ length: 4 }, (_, i) => {
      const d = nextDid(`trunc5-p${i}`);
      registerPlcFailure(d, { status: 404 });
      return { did: d, handle: `p5-${i}.test` };
    });
    writeFollowing(testDir, fourPeers);

    await runSkim(['--did', fiveSelf]);
    expect(process.exitCode).toBe(1);
    const err5 = stderrText();
    expect(err5).toContain('@self5.test');
    for (let i = 0; i < 4; i++) expect(err5).toContain(`@p5-${i}.test`);
    expect(err5).not.toContain('... and');

    // 6 failing accounts
    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    const sixSelf = nextDid('trunc6-self');
    describeRepoResponses.set(sixSelf, 'self6.test');
    registerPlcFailure(sixSelf, { status: 404 });
    const fivePeers = Array.from({ length: 5 }, (_, i) => {
      const d = nextDid(`trunc6-p${i}`);
      registerPlcFailure(d, { status: 404 });
      return { did: d, handle: `p6-${i}.test` };
    });
    writeFollowing(testDir, fivePeers);

    await runSkim(['--did', sixSelf]);
    expect(process.exitCode).toBe(1);
    const err6 = stderrText();
    const failureDetailLines = err6.split('\n').filter(l => l.startsWith('  @'));
    expect(failureDetailLines).toHaveLength(5);
    expect(err6).toContain('... and 1 more');

    // 6 failing accounts with --json (untruncated failed array, empty stderr)
    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', sixSelf, '--json']);
    expect(process.exitCode).toBe(1);
    expect(stderrText()).toBe('');
    const parsed6 = JSON.parse(stdoutText());
    expect(parsed6.ok).toBe(false);
    expect(parsed6.failed).toHaveLength(6);

    // 6 failing accounts with --verbose (all 6 printed on stderr, no truncation line)
    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;

    await runSkim(['--did', sixSelf, '--verbose']);
    expect(process.exitCode).toBe(1);
    const err6v = stderrText();
    const verboseDetailLines = err6v.split('\n').filter(l => l.startsWith('  @'));
    expect(verboseDetailLines).toHaveLength(6);
    expect(err6v).not.toContain('... and');
  });

  test('deduplicates own DID when also present in following.json', async () => {
    const selfDid = nextDid('dedup-self');
    registerPdsDid(selfDid, (col) => ({
      status: 200,
      body: { records: col === 'org.v-it.cap' ? [makeCap(selfDid, 'dedup-cap-one')] : [] },
    }));
    writeFollowing(testDir, [{ did: selfDid, handle: 'self.test' }]);

    await runSkim(['--did', selfDid, '--json']);
    expect(process.exitCode).toBe(0);
    const parsed = JSON.parse(stdoutText());
    expect(parsed).toHaveLength(1);
    expect(pdsRequests.filter(r => r.repo === selfDid && r.collection === 'org.v-it.cap')).toHaveLength(1);
    expect(pdsRequests.filter(r => r.repo === selfDid && r.collection === 'org.v-it.skill')).toHaveLength(1);

    // Also verify failure count does not double-count self
    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;
    pdsHandlers.set(selfDid, () => ({ status: 500, body: {} }));

    await runSkim(['--did', selfDid, '--json']);
    expect(process.exitCode).toBe(1);
    const failJson = JSON.parse(stdoutText());
    expect(failJson.failed).toHaveLength(1);
  });

  test('--json --verbose keeps stdout parseable JSON and routes all verbose lines to stderr', async () => {
    const selfDid = nextDid('jv-self');
    const badDid = nextDid('jv-bad');
    // Force describeRepo fallback path
    describeRepoResponses.set(selfDid, new Error('describeRepo down'));
    registerPdsDid(selfDid, (col) => {
      if (col === 'org.v-it.cap') {
        return { status: 200, body: { records: [makeCap(selfDid, 'verbose-cap-one')] } };
      }
      return { status: 500, body: {} };
    });
    registerPlcFailure(badDid, { status: 404 });
    writeFollowing(testDir, [{ did: badDid, handle: 'bad.test' }]);

    await runSkim(['--did', selfDid, '--json', '--verbose']);
    expect(process.exitCode).toBe(0);
    const parsed = JSON.parse(stdoutText());
    expect(Array.isArray(parsed)).toBe(true);
    expect(parsed).toHaveLength(1);

    const err = stderrText();
    expect(err).toContain('[verbose] could not resolve handle');
    expect(err).toContain('[verbose] querying 2 accounts');
    expect(err).toContain(`[verbose] ${badDid}: error:`);
    expect(err).toContain('[verbose]');
    expect(err).toContain('error fetching skills:');

    // Also exercise --handle verbose branch under --json --verbose
    logSpy.mockClear();
    errorSpy.mockClear();
    process.exitCode = 0;
    handleToDid.set('okhandle.test', selfDid);
    pdsHandlers.set(selfDid, () => ({ status: 200, body: { records: [] } }));

    await runSkim(['--did', selfDid, '--handle', 'okhandle.test', '--json', '--verbose']);
    expect(process.exitCode).toBe(0);
    const parsedHandle = JSON.parse(stdoutText());
    expect(parsedHandle.ok).toBe(true);
    expect(stderrText()).toContain('[verbose] resolved okhandle.test');
    expect(stderrText()).toContain('0 skills');
  });
});
