// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { Agent, AtpAgent } from '@atproto/api';
import { NodeOAuthClient } from '@atproto/oauth-client-node';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { configDir, configPath } from './paths.js';
import { errorMessage } from './error-format.js';
import { registerAgent, SPACE_SCOPE } from './space.js';

const requestLock = async (_name, fn) => await fn();

const noopStore = {
  set: async () => {},
  get: async () => undefined,
  del: async () => {},
};

const clientMetadata = {
  client_id: 'https://v-it.org/client-metadata.json',
  client_name: 'vit CLI',
  application_type: 'native',
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  scope: `atproto transition:generic ${SPACE_SCOPE}`,
  token_endpoint_auth_method: 'none',
  dpop_bound_access_tokens: true,
  client_uri: 'https://v-it.org',
};

export function createStore() {
  const map = new Map();

  return {
    set: async (key, value) => {
      map.set(key, value);
    },
    get: async (key) => map.get(key),
    del: async (key) => {
      map.delete(key);
    },
  };
}

export function createSessionStore() {
  const sessionFile = configPath('session.json');
  let data = {};
  if (existsSync(sessionFile)) {
    try {
      data = JSON.parse(readFileSync(sessionFile, 'utf-8'));
    } catch (err) {
      console.warn(`warning: failed to read ${sessionFile}: ${errorMessage(err)}`);
    }
  }
  return {
    set: async (key, value) => {
      data[key] = value;
      mkdirSync(configDir, { recursive: true });
      writeFileSync(sessionFile, JSON.stringify(data, null, 2) + '\n');
    },
    get: async (key) => data[key],
    del: async (key) => {
      delete data[key];
      mkdirSync(configDir, { recursive: true });
      writeFileSync(sessionFile, JSON.stringify(data, null, 2) + '\n');
    },
  };
}

export function checkSession(did) {
  // Check project-local app-password session
  const localPath = join(process.cwd(), '.vit', 'login.json');
  try {
    if (existsSync(localPath)) {
      const local = JSON.parse(readFileSync(localPath, 'utf-8'));
      if (local.did === did && local.type === 'app-password' && local.session?.accessJwt) {
        return did;
      }
    }
  } catch (err) {
    console.warn(`warning: failed to read ${localPath}: ${errorMessage(err)}`);
  }

  const sessionFile = configPath('session.json');
  if (!existsSync(sessionFile)) return null;
  try {
    const raw = readFileSync(sessionFile, 'utf-8');
    const data = JSON.parse(raw);
    const entry = data[did];
    if (!entry) return null;
    // App-password session in global store
    if (entry.type === 'app-password') {
      return entry.session?.accessJwt ? did : null;
    }
    // OAuth session
    const tokenSet = entry?.tokenSet;
    if (!tokenSet) return null;
    const accessValid = tokenSet.expires_at && new Date(tokenSet.expires_at) > new Date();
    if (accessValid || tokenSet.refresh_token) return did;
    return null;
  } catch (err) {
    console.warn(`warning: failed to read ${sessionFile}: ${errorMessage(err)}`);
    return null;
  }
}

export function createOAuthClient({ stateStore, sessionStore, redirectUri }) {
  return new NodeOAuthClient({
    requestLock,
    clientMetadata: {
      ...clientMetadata,
      redirect_uris: [redirectUri],
    },
    stateStore,
    sessionStore,
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function writeJsonAtomic(filePath, value) {
  const tmpPath = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Preserve the original write or rename error.
    }
    throw err;
  }
}

export async function restoreAgent(did) {
  // Check project-local app-password session
  const localPath = join(process.cwd(), '.vit', 'login.json');
  let local = null;
  try {
    if (existsSync(localPath)) {
      const parsed = JSON.parse(readFileSync(localPath, 'utf-8'));
      if (!isPlainObject(parsed)) {
        throw new Error('expected JSON object');
      }
      local = parsed;
    }
  } catch (err) {
    console.warn(`warning: failed to read ${localPath}: ${errorMessage(err)}`);
  }
  if (local && local.did === did && local.type === 'app-password' && isPlainObject(local.session)) {
    const agent = new AtpAgent({
      service: local.service || 'https://bsky.social',
      persistSession: (evt, sess) => {
        if (!sess || (evt !== 'create' && evt !== 'update')) return;
        try {
          writeJsonAtomic(localPath, {
            ...local,
            handle: sess.handle || local.handle,
            session: sess,
          });
        } catch (err) {
          console.warn(`warning: failed to persist session to ${localPath}: ${errorMessage(err)}`);
        }
      },
    });
    await agent.resumeSession(local.session);
    registerAgent(agent);
    return { agent, session: { did: local.did, handle: agent.session?.handle || local.handle } };
  }

  // Check global app-password session
  const sessionFile = configPath('session.json');
  let entry = null;
  try {
    if (existsSync(sessionFile)) {
      const parsed = JSON.parse(readFileSync(sessionFile, 'utf-8'));
      if (!isPlainObject(parsed)) {
        throw new Error('expected JSON object');
      }
      if (isPlainObject(parsed[did])) {
        entry = parsed[did];
      }
    }
  } catch (err) {
    console.warn(`warning: failed to read ${sessionFile}: ${errorMessage(err)}`);
  }
  if (entry && entry.type === 'app-password' && isPlainObject(entry.session)) {
    const agent = new AtpAgent({
      service: entry.service || 'https://bsky.social',
      persistSession: (evt, sess) => {
        if (!sess || (evt !== 'create' && evt !== 'update')) return;
        try {
          let current = {};
          if (existsSync(sessionFile)) {
            const parsed = JSON.parse(readFileSync(sessionFile, 'utf-8'));
            if (!isPlainObject(parsed)) {
              console.warn(`warning: failed to persist session to ${sessionFile}: expected JSON object`);
              return;
            }
            current = parsed;
          } else {
            mkdirSync(configDir, { recursive: true });
          }
          if (
            Object.hasOwn(current, did)
            && (!isPlainObject(current[did]) || current[did].type !== 'app-password')
          ) {
            console.warn(`warning: failed to persist session to ${sessionFile}: session entry for ${did} is no longer an app-password session`);
            return;
          }
          current[did] = {
            ...entry,
            type: 'app-password',
            service: entry.service || 'https://bsky.social',
            session: sess,
          };
          writeJsonAtomic(sessionFile, current);
        } catch (err) {
          console.warn(`warning: failed to persist session to ${sessionFile}: ${errorMessage(err)}`);
        }
      },
    });
    await agent.resumeSession(entry.session);
    registerAgent(agent);
    return { agent, session: { did, handle: agent.session?.handle || entry.session.handle } };
  }

  // Existing OAuth restore path
  const sessionStore = createSessionStore();
  const client = new NodeOAuthClient({
    handleResolver: { resolve() { throw new Error('handle resolution not needed for restore'); } },
    requestLock,
    clientMetadata: {
      ...clientMetadata,
      redirect_uris: ['http://127.0.0.1'],
    },
    stateStore: noopStore,
    sessionStore,
  });
  const session = await client.restore(did);
  const agent = new Agent(session);
  registerAgent(agent);
  return { agent, session };
}
