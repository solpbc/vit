// SPDX-License-Identifier: MIT
// Caps and vouches inside an atproto space (the Spaces beta) instead of the
// account's public repo. Off unless the project names a space in
// .vit/config.json:
//
//   "space": "at:space/<authority did>/<type>/<key>"
//
// Skills are not affected: they stay in the public repo.

import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CAP_COLLECTION, VOUCH_COLLECTION } from './constants.js';

const SPACE_RE = /^at:space\/(did:[a-z]+:[A-Za-z0-9._:%-]+)\/([A-Za-z0-9.-]+)\/([A-Za-z0-9._~:-]+)$/;
const WRITER_TYPE = 'com.atproto.space.defs#repoWrite';
const SPACE_COLLECTIONS = new Set([CAP_COLLECTION, VOUCH_COLLECTION]);

// The OAuth scope vit asks for in a project that names a space. transition:generic
// never reaches a space, so space writes need their own scope. The authorization
// server only grants scopes the client metadata (https://v-it.org/client-metadata.json)
// declares word for word, so this is one fixed string, not one per space: read,
// create and update of vit's two collections in any space the account is in. It
// must stay in the canonical form @atproto/oauth-scopes formats it in.
export const SPACE_SCOPE = `space:*?authority=*&collection=${CAP_COLLECTION}&collection=${VOUCH_COLLECTION}&action=read&action=create&action=update`;
const BASE_SCOPE = 'atproto transition:generic';

// The scope vit login requests: the space scope only when the project names a
// space, so other projects ask for exactly what they did before.
export function loginScope(dir) {
  return activeSpace(dir) ? `${BASE_SCOPE} ${SPACE_SCOPE}` : BASE_SCOPE;
}

const MAX_WRITER_PAGES = 100;
const MAX_RECORD_PAGES = 1000;

// The project's space, or null. Fails closed: when .vit/config.json exists but
// can't be read, whether the project uses a space is unknown, so this throws
// instead of answering "no space" (readProjectConfig warns and returns {}, which
// would send a space project's writes to the public repo).
export function activeSpace(dir) {
  const p = join(dir || process.cwd(), '.vit', 'config.json');
  if (!existsSync(p)) return null;
  let config;
  try {
    config = JSON.parse(readFileSync(p, 'utf-8'));
  } catch {
    throw new Error(`${p} can't be read, so whether this project uses a space is unknown`);
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error(`${p} is not a JSON object, so whether this project uses a space is unknown`);
  }
  const { space } = config;
  if (space == null) return null;
  if (typeof space !== 'string' || !SPACE_RE.test(space)) {
    throw new Error('.vit/config.json "space" is not a space address (at:space/<did>/<type>/<key>)');
  }
  return space;
}

// The space a collection's records live in, or null for the public repo.
export function spaceFor(collection) {
  return SPACE_COLLECTIONS.has(collection) ? activeSpace() : null;
}

// The repo a record address belongs to: at://<did>/... or at:space/.../<did>/...
export function uriAuthor(uri) {
  if (typeof uri !== 'string') return undefined;
  const parts = uri.split('/');
  return uri.startsWith('at:space/') ? parts[4] : parts[2];
}

// The session's agent, registered by restoreAgent; space reads authenticate with it.
let registered = null;
export function registerAgent(agent) {
  registered = agent;
}

async function sessionFetch(agent, path, init) {
  const handler = agent?.sessionManager?.fetchHandler;
  if (typeof handler !== 'function') throw new Error('no session to reach the space with');
  return handler.call(agent.sessionManager, path, init);
}

async function readError(res) {
  let body;
  try { body = await res.json(); } catch { body = undefined; }
  const name = body?.error ? ` ${body.error}` : '';
  const msg = body?.message ? `: ${body.message}` : '';
  return `${res.status}${name}${msg}`;
}

// --- writes ---

// A record address vit writes into a cap's recap.uri or a vouch's subject.uri.
// The lexicons give these the at-uri format, which an at:space/... address is
// not, and vit writes with validate: false, so no one else checks them: vit does.
const AT_CAP_URI_RE = /^at:\/\/(did:[a-z]+:[A-Za-z0-9._:%-]+)\/([A-Za-z0-9.-]+)\/([A-Za-z0-9._~:-]{1,512})$/;
const RKEY_RE = /^[A-Za-z0-9._~:-]{1,512}$/;
const DID_RE = /^did:[a-z]+:[A-Za-z0-9._:%-]+$/;

// Throws unless uri names a cap that a record in this place may point at:
// - in a space: a cap in the public repo (at://<did>/org.v-it.cap/<rkey>) or a
//   cap in the same space (<space>/<did>/org.v-it.cap/<rkey>);
// - outside a space: never an at:space address, which would publish a space's
//   address in the public repo and point at something its readers can't read.
export function checkLinkedUri(uri, space, field) {
  if (typeof uri !== 'string') throw new Error(`${field} is not a record address`);
  if (uri.startsWith('at:space/')) {
    if (!space) throw new Error(`${field} is a space address (${uri}); a record in the public repo can't point into a space`);
    if (!uri.startsWith(space + '/')) throw new Error(`${field} points into another space (${uri}); a record here can only point into ${space}`);
    const [did, collection, rkey, ...rest] = uri.slice(space.length + 1).split('/');
    if (rest.length || !DID_RE.test(did || '') || collection !== CAP_COLLECTION || !RKEY_RE.test(rkey || '') || rkey === '.' || rkey === '..') {
      throw new Error(`${field} is not the address of a cap in this space (${uri})`);
    }
    return;
  }
  if (!space) return; // public records keep the checks they always had
  const m = AT_CAP_URI_RE.exec(uri);
  if (!m || m[2] !== CAP_COLLECTION || m[3] === '.' || m[3] === '..') {
    throw new Error(`${field} is not the address of a cap (${uri})`);
  }
}

function checkLinks(args, space) {
  const { record } = args;
  if (record?.recap?.uri !== undefined) checkLinkedUri(record.recap.uri, space, 'recap.uri');
  if (args.collection === VOUCH_COLLECTION && record?.subject !== undefined) {
    checkLinkedUri(record.subject?.uri, space, 'subject.uri');
  }
}

// Stands in for agent.com.atproto.repo.putRecord at the cap and vouch write sites.
export async function putRecord(agent, args) {
  const space = spaceFor(args.collection);
  checkLinks(args, space);
  if (!space) return agent.com.atproto.repo.putRecord(args);
  if (args.swapRecord != null || args.swapCommit != null) {
    throw new Error('a swap is not available in a space');
  }
  const res = await sessionFetch(agent, '/xrpc/com.atproto.space.putRecord', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      space,
      repo: args.repo,
      collection: args.collection,
      rkey: args.rkey,
      validate: args.validate,
      record: args.record,
    }),
  });
  if (!res.ok) throw new Error(`the space refused the write (${await readError(res)})`);
  return { data: await res.json() };
}

// --- reads ---

// P-256 did:key and the space credential's request signature (RFC 9421 over
// the authorization and audience headers), as the space host checks them.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function base58(buf) {
  let n = BigInt('0x' + (buf.toString('hex') || '0'));
  let s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  for (const b of buf) { if (b !== 0) break; s = '1' + s; }
  return s;
}
function didKeyOf(jwk) {
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  const point = Buffer.concat([Buffer.from([y[y.length - 1] & 1 ? 0x03 : 0x02]), x]);
  return 'did:key:z' + base58(Buffer.concat([Buffer.from([0x80, 0x24]), point]));
}
const SIG_PARAMS = '("authorization" "atproto-space-audience");tag="atproto-space-credential"';
function credentialHeaders(cred, audience) {
  const authorization = 'Atproto-Space-Credential ' + cred.credential;
  const base = `"authorization": ${authorization}\n"atproto-space-audience": ${audience}\n"@signature-params": ${SIG_PARAMS}`;
  const sig = sign('sha256', Buffer.from(base), {
    key: createPrivateKey({ key: cred.jwk, format: 'jwk' }),
    dsaEncoding: 'ieee-p1363',
  });
  return {
    authorization,
    'atproto-space-audience': audience,
    'signature-input': 'sig=' + SIG_PARAMS,
    signature: `sig=:${sig.toString('base64')}:`,
  };
}

// One credential and one writer list per space per command.
const cache = new Map();

async function spaceAccess(space, resolvePds) {
  if (cache.has(space)) return cache.get(space);
  const promise = (async () => {
    if (!registered) throw new Error('no session to reach the space with');
    const authority = SPACE_RE.exec(space)[1];
    const host = await resolvePds(authority);

    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const kid = didKeyOf(publicKey.export({ format: 'jwk' }));
    const dt = await sessionFetch(
      registered,
      '/xrpc/com.atproto.space.getDelegationToken?' + new URLSearchParams({ space }),
      { method: 'GET' },
    );
    if (!dt.ok) throw new Error(`no delegation token for the space (${await readError(dt)})`);
    const { token } = await dt.json();
    const ac = await fetch(new URL('/xrpc/com.atproto.space.authorizeSpaceSync', host), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ space, credentialKey: kid, delegationToken: token }),
    });
    if (!ac.ok) throw new Error(`the space gave no credential (${await readError(ac)})`);
    const cred = { credential: (await ac.json()).credential, jwk: privateKey.export({ format: 'jwk' }) };

    const writers = new Set();
    let cursor;
    for (let page = 0; page < MAX_WRITER_PAGES; page++) {
      const url = new URL('/xrpc/com.atproto.space.listWriters', host);
      url.searchParams.set('space', space);
      if (cursor) url.searchParams.set('cursor', cursor);
      const lw = await fetch(url, { headers: credentialHeaders(cred, authority) });
      if (!lw.ok) throw new Error(`the space's writer list was refused (${await readError(lw)})`);
      const body = await lw.json();
      const repos = body.repos || [];
      for (const r of repos) {
        if (r.$type === WRITER_TYPE) writers.add(r.repo);
        else writers.delete(r.repo);
      }
      if (repos.length === 0 || !body.cursor || body.cursor === cursor) return { cred, writers };
      cursor = body.cursor;
    }
    throw new Error(`the space's writer list did not end after ${MAX_WRITER_PAGES} pages; nothing is read from a cut list`);
  })();
  cache.set(space, promise);
  return promise;
}

// Stands in for the public listRecords for caps and vouches in a space. An
// account that is not on the space's writer list has no records here.
export async function listSpaceRecords(space, pdsUrl, repo, collection, limit, resolvePds) {
  const { cred, writers } = await spaceAccess(space, resolvePds);
  if (!writers.has(repo)) return { records: [] };
  const records = [];
  let cursor;
  for (let page = 0; page < MAX_RECORD_PAGES; page++) {
    const url = new URL('/xrpc/com.atproto.space.listRecords', pdsUrl);
    url.searchParams.set('space', space);
    url.searchParams.set('repo', repo);
    url.searchParams.set('collection', collection);
    if (limit) url.searchParams.set('limit', String(limit));
    if (cursor) url.searchParams.set('cursor', cursor);
    const res = await fetch(url, { headers: credentialHeaders(cred, repo) });
    if (!res.ok) throw new Error(`the space read of ${repo} was refused (${await readError(res)})`);
    const body = await res.json();
    for (const r of body.records || []) {
      records.push({
        uri: `${space}/${repo}/${r.collection}/${r.rkey}`,
        cid: r.cid,
        value: r.value,
      });
    }
    if (!body.cursor || body.cursor === cursor) return { records };
    cursor = body.cursor;
  }
  throw new Error(`the space read of ${repo} did not end after ${MAX_RECORD_PAGES} pages; nothing is read from a cut list`);
}
