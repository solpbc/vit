// SPDX-License-Identifier: MIT
// vit reading and writing inside a space, against a local mock
// of the space host. The mock checks each credential signature for real (RFC 9421,
// P-256), so the request shape is tested, not just that a request was made.

import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { mkdirSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicKey, verify } from 'node:crypto';

const vitBin = join(import.meta.dir, '..', 'bin', 'vit.js');
const pathsJs = join(import.meta.dir, '..', 'src', 'lib', 'paths.js');
const plcPreload = join(import.meta.dir, '.fixtures', 'space-plc.js');
const AGENT_VARS = { CLAUDECODE: '', GEMINI_CLI: '', CODEX_CI: '', OPENCODE: '', AI_AGENT: '', PI_CODING_AGENT: '' };

const AUTH = 'did:plc:authorityaaaaaaaaaaaaaaa';
const SPACE = `at:space/${AUTH}/org.example.space/3test`;
const CAP = 'org.v-it.cap';
const VOUCH = 'org.v-it.vouch';
const BEACON = 'vit:example.org/test/space';
const ACCOUNTS = {
  person: 'did:plc:personaaaaaaaaaaaaaaaaaa',
  alice: 'did:plc:aliceaaaaaaaaaaaaaaaaaaa',
  bob: 'did:plc:bobaaaaaaaaaaaaaaaaaaaaa',
  gone: 'did:plc:goneaaaaaaaaaaaaaaaaaaaa', // holds a record in the space but is off the writer list
  refused: 'did:plc:refusedaaaaaaaaaaaaaaaaa', // the host refuses its space writes
};

// --- the mock host: PLC, sessions, the space calls, and the public repo calls ---
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function b58decode(s) {
  let n = 0n;
  for (const ch of s) n = n * 58n + BigInt(B58.indexOf(ch));
  let hex = n.toString(16);
  if (hex.length % 2) hex = '0' + hex;
  return Buffer.from(hex, 'hex');
}
const P = 0xffffffff00000001000000000000000000000000ffffffffffffffffffffffffn;
const B = 0x5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604bn;
function modpow(b, e, m) {
  let r = 1n;
  b %= m;
  while (e > 0n) { if (e & 1n) r = (r * b) % m; b = (b * b) % m; e >>= 1n; }
  return r;
}
function jwkFromDidKey(didKey) {
  const raw = b58decode(didKey.slice('did:key:z'.length));
  if (raw[0] !== 0x80 || raw[1] !== 0x24) throw new Error('not a P-256 did:key');
  const sign = raw[2];
  const x = BigInt('0x' + raw.subarray(3).toString('hex'));
  let y = modpow((x * x * x - 3n * x + B) % P + P, (P + 1n) / 4n, P);
  if ((y & 1n) !== BigInt(sign & 1)) y = P - y;
  const b64 = (v) => Buffer.from(v.toString(16).padStart(64, '0'), 'hex').toString('base64url');
  return { kty: 'EC', crv: 'P-256', x: b64(x), y: b64(y) };
}

let server;
let origin;
let state;

function resetState() {
  state = {
    hits: [], // every xrpc method called, in order
    records: new Map(), // repo did -> [{ collection, rkey, cid, value }]
    writers: new Set([ACCOUNTS.person, ACCOUNTS.alice, ACCOUNTS.bob]),
    credentials: new Map(), // credential -> did:key
    seq: 0,
    endlessWriters: false, // listWriters hands out a fresh cursor every page and never ends
  };
  state.records.set(ACCOUNTS.gone, [{
    collection: CAP, rkey: '3gone', cid: 'bafygone',
    value: { $type: CAP, title: 'Gone Cap', description: 'from a removed member', ref: 'gone-member-cap', text: 'x', beacon: BEACON, createdAt: '2026-01-01T00:00:00.000Z' },
  }]);
}

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const nameOf = (did) => Object.keys(ACCOUNTS).find((k) => ACCOUNTS[k] === did);
function bearerDid(req) {
  const m = /^Bearer access-(\w+)$/.exec(req.headers.get('authorization') || '');
  return m ? ACCOUNTS[m[1]] : null;
}
function checkCredential(req, audience) {
  const authorization = req.headers.get('authorization') || '';
  const credential = authorization.replace(/^Atproto-Space-Credential /, '');
  const kid = state.credentials.get(credential);
  if (!kid) return 'unknown credential';
  if (req.headers.get('atproto-space-audience') !== audience) return 'BadSpaceAudience';
  const params = '("authorization" "atproto-space-audience");tag="atproto-space-credential"';
  if (req.headers.get('signature-input') !== 'sig=' + params) return 'bad signature-input';
  const sig = /^sig=:(.+):$/.exec(req.headers.get('signature') || '');
  if (!sig) return 'no signature';
  const base = `"authorization": ${authorization}\n"atproto-space-audience": ${audience}\n"@signature-params": ${params}`;
  const ok = verify('sha256', Buffer.from(base), {
    key: createPublicKey({ key: jwkFromDidKey(kid), format: 'jwk' }), dsaEncoding: 'ieee-p1363',
  }, Buffer.from(sig[1], 'base64'));
  return ok ? null : 'BadSpaceSignature';
}

async function handle(req) {
  const url = new URL(req.url);
  if (url.pathname.startsWith('/plc/')) {
    const did = decodeURIComponent(url.pathname.slice(5));
    return json({ id: did, alsoKnownAs: [`at://${nameOf(did) || 'authority'}.test`], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: origin }] });
  }
  const nsid = url.pathname.replace('/xrpc/', '');
  state.hits.push(nsid);
  const q = url.searchParams;
  switch (nsid) {
    case 'com.atproto.server.createSession': {
      const { identifier, password } = await req.json();
      const name = nameOf(identifier) || identifier.replace('.test', '');
      if (!ACCOUNTS[name] || password !== `pw-${name}`) return json({ error: 'AuthenticationRequired' }, 401);
      return json({ did: ACCOUNTS[name], handle: `${name}.test`, accessJwt: `access-${name}`, refreshJwt: `refresh-${name}` });
    }
    case 'com.atproto.identity.resolveHandle': {
      const name = (q.get('handle') || '').replace('.test', '');
      if (!ACCOUNTS[name]) return json({ error: 'InvalidRequest', message: 'Unable to resolve handle' }, 400);
      return json({ did: ACCOUNTS[name] });
    }
    case 'com.atproto.server.refreshSession': {
      const m = /^Bearer refresh-(\w+)$/.exec(req.headers.get('authorization') || '');
      if (!m || !ACCOUNTS[m[1]]) return json({ error: 'ExpiredToken' }, 400);
      return json({ did: ACCOUNTS[m[1]], handle: `${m[1]}.test`, accessJwt: `access-${m[1]}`, refreshJwt: `refresh-${m[1]}`, active: true });
    }
    case 'com.atproto.server.getSession': {
      const did = bearerDid(req);
      if (!did) return json({ error: 'AuthenticationRequired' }, 401);
      return json({ did, handle: `${nameOf(did)}.test`, active: true });
    }
    case 'com.atproto.repo.describeRepo':
      return json({ did: q.get('repo'), handle: `${nameOf(q.get('repo'))}.test`, didDoc: {}, collections: [], handleIsCorrect: true });
    case 'com.atproto.space.putRecord': {
      const did = bearerDid(req);
      const body = await req.json();
      if (!did) return json({ error: 'AuthenticationRequired' }, 401);
      if (body.repo !== did) return json({ error: 'Forbidden', message: 'repo must match authenticated user' }, 403);
      if (did === ACCOUNTS.refused) return json({ error: 'Forbidden', message: 'not a member' }, 403);
      if (body.space !== SPACE) return json({ error: 'InvalidSpaceUri' }, 400);
      const cid = `bafymock${++state.seq}`;
      const list = state.records.get(did) || [];
      list.push({ collection: body.collection, rkey: body.rkey, cid, value: body.record });
      state.records.set(did, list);
      return json({ uri: `${SPACE}/${did}/${body.collection}/${body.rkey}`, cid });
    }
    case 'com.atproto.space.getDelegationToken': {
      const did = bearerDid(req);
      if (!did || q.get('space') !== SPACE) return json({ error: 'AuthenticationRequired' }, 401);
      return json({ token: `delegation-${nameOf(did)}` });
    }
    case 'com.atproto.space.authorizeSpaceSync': {
      const body = await req.json();
      if (body.space !== SPACE || !/^delegation-\w+$/.test(body.delegationToken || '')) return json({ error: 'InvalidDelegationToken' }, 400);
      const credential = `credential-${++state.seq}`;
      state.credentials.set(credential, body.credentialKey);
      return json({ credential, spaceRev: '3rev' });
    }
    case 'com.atproto.space.listWriters': {
      const bad = checkCredential(req, AUTH);
      if (bad) return json({ error: bad }, 401);
      if (state.endlessWriters) {
        const n = Number(q.get('cursor') || 0) + 1;
        return json({ cursor: String(n), repos: [{ $type: 'com.atproto.space.defs#repoWrite', repo: ACCOUNTS.alice, repoRev: '3r', spaceRev: '3s' }] });
      }
      if (q.get('cursor')) return json({ repos: [] });
      const repos = [...state.writers].map((repo) => ({ $type: 'com.atproto.space.defs#repoWrite', repo, repoRev: '3r', spaceRev: '3s' }));
      if (!state.writers.has(ACCOUNTS.gone)) repos.push({ $type: 'com.atproto.space.defs#repoRemoved', repo: ACCOUNTS.gone, spaceRev: '3t' });
      return json({ cursor: '3t', repos });
    }
    case 'com.atproto.space.listRecords': {
      const repo = q.get('repo');
      const bad = checkCredential(req, repo);
      if (bad) return json({ error: bad }, 401);
      const records = (state.records.get(repo) || []).filter((r) => r.collection === q.get('collection'));
      return json({ records });
    }
    case 'com.atproto.repo.listRecords':
      // the public read, answered empty (it is counted in hits like the rest)
      return json({ records: [] });
    default:
      // the other public repo calls land here and are counted by name
      return json({ error: 'MethodNotImplemented', message: nsid }, 501);
  }
}

// --- running vit ---
let root;
function home(name) {
  return join(root, name);
}
async function run(cmd, args, name, env = {}) {
  const proc = Bun.spawn(['bun', '--preload', plcPreload, cmd, ...args], {
    cwd: join(home(name), 'project'),
    env: {
      ...process.env, ...AGENT_VARS,
      HOME: home(name), XDG_CONFIG_HOME: join(home(name), 'config'),
      SPACE_TEST_PLC: `${origin}/plc`,
      SPACE_TEST_APPVIEW: origin,
      ...env,
    },
    stdin: 'pipe', stdout: 'pipe', stderr: 'pipe',
  });
  if (env.STDIN) proc.stdin.write(env.STDIN);
  proc.stdin.end();
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited,
  ]);
  return { stdout: stdout.trim(), stderr: stderr.trim(), exitCode };
}
const vit = (args, name, env) => run(vitBin, args, name, env);
const asAgent = { CLAUDECODE: '1' };

// Signs an account in by writing the saved password session vit resumes
// (vit login only reaches bsky.social), and names the space in the project.
async function account(name, { space = SPACE, follow = [] } = {}) {
  const project = join(home(name), 'project', '.vit');
  mkdirSync(project, { recursive: true });
  const config = { beacon: BEACON };
  if (space) config.space = space;
  writeFileSync(join(project, 'config.json'), JSON.stringify(config) + '\n');
  writeFileSync(join(project, 'following.json'), JSON.stringify(follow.map((n) => ({ handle: `${n}.test`, did: ACCOUNTS[n] }))) + '\n');
  const res = await fetch(`${origin}/xrpc/com.atproto.server.createSession`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: `${name}.test`, password: `pw-${name}` }),
  });
  expect(res.ok).toBe(true);
  const s = await res.json();
  const session = { [s.did]: { type: 'app-password', service: origin, session: { accessJwt: s.accessJwt, refreshJwt: s.refreshJwt, handle: s.handle, did: s.did, active: true } } };
  const script = `import { configDir, configPath } from ${JSON.stringify(pathsJs)};
    import { mkdirSync, writeFileSync } from 'node:fs';
    mkdirSync(configDir, { recursive: true });
    writeFileSync(configPath('session.json'), process.env.SESSION, { mode: 0o600 });
    writeFileSync(configPath('vit.json'), JSON.stringify({ did: ${JSON.stringify(s.did)} }));`;
  const proc = Bun.spawn(['bun', '-e', script], {
    env: { ...process.env, HOME: home(name), XDG_CONFIG_HOME: join(home(name), 'config'), SESSION: JSON.stringify(session) },
    stdout: 'pipe', stderr: 'pipe',
  });
  expect(await proc.exited).toBe(0);
  state.hits = [];
}
const publicHits = () => state.hits.filter((h) => /^com\.atproto\.repo\.(putRecord|createRecord|applyWrites|listRecords|getRecord|uploadBlob)$/.test(h));

beforeAll(() => {
  server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: handle });
  origin = `http://127.0.0.1:${server.port}`;
});
afterAll(() => {
  server.stop(true);
});
beforeEach(() => {
  resetState();
  if (root) rmSync(root, { recursive: true, force: true });
  root = join(tmpdir(), '.test-space-' + Math.random().toString(36).slice(2));
  mkdirSync(root, { recursive: true });
});
afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

describe('vit in a space', () => {
  test('the loop: request, skim, cap, vet, vouch, all in the space', async () => {
    await account('person', { follow: ['alice', 'bob', 'gone'] });
    await account('alice', { follow: ['person', 'bob', 'gone'] });

    const req = await vit(['ship', '--kind', 'request', '--title', 'Request One', '--description', 'made-up request', '--json'], 'person', { ...asAgent, STDIN: 'made-up body' });
    expect(req.exitCode).toBe(0);
    const reqOut = JSON.parse(req.stdout);
    expect(reqOut.uri.startsWith(`${SPACE}/${ACCOUNTS.person}/${CAP}/`)).toBe(true);

    const skim = await vit(['skim', '--caps', '--json'], 'alice', asAgent);
    expect(skim.exitCode).toBe(0);
    const seen = JSON.parse(skim.stdout);
    expect(seen.map((r) => r.value.title)).toEqual(['Request One']);
    expect(seen[0].uri).toBe(reqOut.uri);

    const cap = await vit(['ship', '--kind', 'feat', '--title', 'Answer', '--description', 'made-up answer', '--ref', 'made-up-answer', '--recap', reqOut.ref, '--json'], 'alice', { ...asAgent, STDIN: 'made-up answer body' });
    expect(cap.exitCode).toBe(0);
    const capOut = JSON.parse(cap.stdout);

    // vet is the person's, with no agent variable; an agent is refused as upstream
    const refusedVet = await vit(['vet', 'made-up-answer', '--trust'], 'person', asAgent);
    expect(refusedVet.exitCode).not.toBe(0);
    const look = await vit(['vet', 'made-up-answer', '--json'], 'person');
    expect(look.exitCode).toBe(0);
    expect(JSON.parse(look.stdout).author).toBe(ACCOUNTS.alice);
    const trust = await vit(['vet', 'made-up-answer', '--trust', '--json'], 'person');
    expect(JSON.parse(trust.stdout).trusted).toBe(true);

    const remix = await vit(['remix', 'made-up-answer'], 'person', asAgent);
    expect(remix.exitCode).toBe(0);
    expect(remix.stdout).toContain('made-up answer body');

    const vouch = await vit(['vouch', 'made-up-answer', '--json'], 'person');
    expect(vouch.exitCode).toBe(0);
    expect(JSON.parse(vouch.stdout).vouchUri.startsWith(`${SPACE}/${ACCOUNTS.person}/${VOUCH}/`)).toBe(true);

    const mine = state.records.get(ACCOUNTS.person);
    expect(mine.map((r) => r.collection)).toEqual([CAP, VOUCH]);
    expect(mine[1].value.subject).toEqual({ uri: capOut.uri, cid: state.records.get(ACCOUNTS.alice)[0].cid });
    expect(mine[1].value.$type).toBe(VOUCH);
    expect(state.records.get(ACCOUNTS.alice)[0].value.recap).toEqual({ uri: reqOut.uri, ref: reqOut.ref });
    expect(publicHits()).toEqual([]);
  });

  test('a followed account that is off the writer list is not shown', async () => {
    await account('alice', { follow: ['gone'] });
    const skim = await vit(['skim', '--caps', '--json'], 'alice', asAgent);
    expect(skim.exitCode).toBe(0);
    expect(skim.stdout).not.toContain('Gone Cap');
    // and it is shown once the list has it, so the filter is what hid it
    state.writers.add(ACCOUNTS.gone);
    const again = await vit(['skim', '--caps', '--json'], 'alice', asAgent);
    expect(again.stdout).toContain('Gone Cap');
    expect(publicHits()).toEqual([]);
  });

  test('a write the space refuses stops; nothing goes to the public repo', async () => {
    await account('refused');
    const res = await vit(['ship', '--kind', 'feat', '--title', 'Refused Cap', '--description', 'x', '--ref', 'refused-space-cap', '--json'], 'refused', { ...asAgent, STDIN: 'body' });
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout + res.stderr).toContain('the space refused the write');
    expect(state.hits).toContain('com.atproto.space.putRecord');
    expect(publicHits()).toEqual([]);
    expect(existsSync(join(home('refused'), 'project', '.vit', 'caps.jsonl'))).toBe(false);
  });

  test('a config that cannot be read stops a write that needs no config beacon; nothing goes to the public repo', async () => {
    await account('person');
    writeFileSync(join(home('person'), 'project', '.vit', 'config.json'), '{ "space": "at:space/' + AUTH + '/org.example.space/3test", \n');
    const res = await vit(['ship', '--kind', 'request', '--beacon', BEACON, '--title', 'Request Two', '--description', 'made-up request', '--json'], 'person', { ...asAgent, STDIN: 'made-up body' });
    expect(res.exitCode).not.toBe(0);
    expect(res.stdout + res.stderr).toContain('whether this project uses a space is unknown');
    expect(publicHits()).toEqual([]);
    expect(state.hits.some((h) => h.startsWith('com.atproto.space.'))).toBe(false);
  });

  test('a writer list that never ends is refused, not read in part', async () => {
    await account('alice', { follow: ['person'] });
    state.endlessWriters = true;
    const skim = await vit(['skim', '--caps', '--json'], 'alice', asAgent);
    expect(skim.exitCode).not.toBe(0);
    expect(skim.stdout + skim.stderr).toContain('did not end after 100 pages');
    expect(state.hits.filter((h) => h === 'com.atproto.space.listWriters').length).toBe(100);
    expect(state.hits).not.toContain('com.atproto.space.listRecords');
    expect(publicHits()).toEqual([]);
  });

  test('--app-password signs in at the account\'s own PDS, not a fixed host', async () => {
    for (const [who, id] of [['alice', 'alice.test'], ['bob', ACCOUNTS.bob]]) {
      mkdirSync(join(home(who), 'project', '.vit'), { recursive: true });
      const res = await vit(['login', id, '--app-password', `pw-${who}`], who, asAgent);
      expect(res.exitCode).toBe(0);
      expect(res.stdout).toContain(`Logged in as ${ACCOUNTS[who]}`);
      const proc = Bun.spawn(['bun', '-e', `import { configPath } from ${JSON.stringify(pathsJs)}; console.log(require('node:fs').readFileSync(configPath('session.json'), 'utf-8'))`], {
        env: { ...process.env, HOME: home(who), XDG_CONFIG_HOME: join(home(who), 'config') }, stdout: 'pipe',
      });
      const saved = JSON.parse(await new Response(proc.stdout).text());
      expect(saved[ACCOUNTS[who]].service).toBe(origin);
    }
    expect(state.hits).toContain('com.atproto.server.createSession');
  });

  test('vit login asks for the space scope only in a project that names a space', async () => {
    const { loginScope, SPACE_SCOPE } = await import('../src/lib/space.js');
    expect(SPACE_SCOPE).toBe('space:*?authority=*&collection=org.v-it.cap&collection=org.v-it.vouch&action=read&action=create&action=update');
    await account('alice');
    await account('bob', { space: null });
    expect(loginScope(join(home('alice'), 'project'))).toBe(`atproto transition:generic ${SPACE_SCOPE}`);
    expect(loginScope(join(home('bob'), 'project'))).toBe('atproto transition:generic');
    expect(loginScope(join(root, 'no-project-here'))).toBe('atproto transition:generic');
  });

  test('a recap into another space, or a space address in a public cap, is refused before any write', async () => {
    const other = `at:space/${AUTH}/org.example.space/3other/${ACCOUNTS.alice}/${CAP}/3abc`;
    const cases = [
      ['alice', SPACE, other, 'points into another space'],
      ['alice', SPACE, `${SPACE}/${ACCOUNTS.alice}/${VOUCH}/3abc`, 'is not the address of a cap in this space'],
      ['alice', SPACE, `at://${ACCOUNTS.alice}/${CAP}/a/b`, 'is not the address of a cap'],
      ['bob', null, `${SPACE}/${ACCOUNTS.alice}/${CAP}/3abc`, "can't point into a space"],
    ];
    for (const [who, space, uri, msg] of cases) {
      await account(who, { space });
      writeFileSync(join(home(who), 'project', '.vit', 'caps.jsonl'), JSON.stringify({ ref: 'planted-parent-cap', uri, cid: 'bafyplanted' }) + '\n');
      const res = await vit(['ship', '--kind', 'feat', '--title', 'Child', '--description', 'x', '--ref', 'planted-child-cap', '--recap', 'planted-parent-cap', '--json'], who, { ...asAgent, STDIN: 'body' });
      expect(res.exitCode).not.toBe(0);
      expect(res.stdout + res.stderr).toContain(msg);
      expect(state.hits).not.toContain('com.atproto.space.putRecord');
      expect(state.hits).not.toContain('com.atproto.repo.putRecord');
    }
  });

  test('a recap to a cap in the same space, or to a public cap, is written in the space', async () => {
    for (const uri of [`${SPACE}/${ACCOUNTS.person}/${CAP}/3abc`, `at://${ACCOUNTS.person}/${CAP}/3abc`]) {
      await account('alice');
      writeFileSync(join(home('alice'), 'project', '.vit', 'caps.jsonl'), JSON.stringify({ ref: 'planted-parent-cap', uri, cid: 'bafyplanted' }) + '\n');
      const res = await vit(['ship', '--kind', 'feat', '--title', 'Child', '--description', 'x', '--ref', 'planted-child-cap', '--recap', 'planted-parent-cap', '--json'], 'alice', { ...asAgent, STDIN: 'body' });
      expect(res.exitCode).toBe(0);
      const written = state.records.get(ACCOUNTS.alice).find((r) => r.value.ref === 'planted-child-cap');
      expect(written.value.recap.uri).toBe(uri);
      expect(publicHits()).toEqual([]);
      state.records.set(ACCOUNTS.alice, []);
    }
  });

  test('with no settings a project is an ordinary vit and asks the public calls', async () => {
    await account('bob', { space: null });
    state.hits = [];
    const res = await vit(['skim', '--caps', '--json'], 'bob', asAgent);
    expect(res.exitCode).toBe(0);
    expect(state.hits).toContain('com.atproto.repo.listRecords');
    expect(state.hits.some((h) => h.startsWith('com.atproto.space.'))).toBe(false);
  });
});
