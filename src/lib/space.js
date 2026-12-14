// SPDX-License-Identifier: MIT
// Caps and vouches inside an atproto space (the Spaces beta) instead of the
// account's public repo. Off unless the project names a space in
// .vit/config.json:
//
//   "space": "at:space/<authority did>/<type>/<key>"
//
// Skills are not affected: they stay in the public repo.

import { generateKeyPairSync, createPrivateKey, sign } from 'node:crypto';
import { CAP_COLLECTION, VOUCH_COLLECTION } from './constants.js';
import { readProjectConfig } from './vit-dir.js';

const SPACE_RE = /^at:space\/(did:[a-z]+:[A-Za-z0-9._:%-]+)\/([A-Za-z0-9.-]+)\/([A-Za-z0-9._~:-]+)$/;
const WRITER_TYPE = 'com.atproto.space.defs#repoWrite';
const SPACE_COLLECTIONS = new Set([CAP_COLLECTION, VOUCH_COLLECTION]);

// The project's space, or null.
export function activeSpace(dir) {
  const { space } = readProjectConfig(dir);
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

// Stands in for agent.com.atproto.repo.putRecord at the cap and vouch write sites.
export async function putRecord(agent, args) {
  const space = spaceFor(args.collection);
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
    do {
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
      cursor = repos.length ? body.cursor : undefined;
    } while (cursor);
    return { cred, writers };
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
  do {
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
    cursor = body.cursor;
  } while (cursor);
  return { records };
}
