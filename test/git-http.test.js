// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { describe, test, expect } from 'bun:test';
import { createGitHttpClient } from '../src/lib/git-http.js';

async function readStreamToBytes(asyncIter) {
  const parts = [];
  let len = 0;
  for await (const chunk of asyncIter) {
    parts.push(chunk);
    len += chunk.byteLength;
  }
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

describe('createGitHttpClient', () => {
  test('replays POST body across cross-origin HTTP 307 and 308 redirects without hanging', async () => {
    const received = [];

    const knotServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const bodyBytes = new Uint8Array(await req.arrayBuffer());
        received.push({
          method: req.method,
          pathname: url.pathname,
          contentType: req.headers.get('content-type'),
          authorization: req.headers.get('authorization'),
          bodyText: new TextDecoder().decode(bodyBytes),
        });
        return new Response(new Uint8Array([0x30, 0x30, 0x30, 0x30]), {
          status: 200,
          headers: { 'content-type': 'application/x-git-upload-pack-result' },
        });
      },
    });

    const frontServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req) {
        const url = new URL(req.url);
        const code = url.pathname.endsWith('/308') ? 308 : 307;
        return new Response(null, {
          status: code,
          headers: {
            location: `http://127.0.0.1:${knotServer.port}/did:plc:demo00000000000000000001/git-upload-pack`,
          },
        });
      },
    });

    try {
      const client = createGitHttpClient({ timeoutMs: 3000 });
      const payload = new TextEncoder().encode('0032want 0123456789abcdef0123456789abcdef01234567\n00000009done\n');

      for (const suffix of ['/git-upload-pack', '/308']) {
        async function* bodyGen() {
          yield payload.subarray(0, 20);
          yield payload.subarray(20);
        }

        const res = await client.request({
          url: `http://127.0.0.1:${frontServer.port}${suffix}`,
          method: 'POST',
          headers: {
            'content-type': 'application/x-git-upload-pack-request',
            accept: 'application/x-git-upload-pack-result',
            authorization: 'Basic dXNlcjpzZWNyZXQ=',
          },
          body: bodyGen(),
        });

        expect(res.statusCode).toBe(200);
        expect(res.headers['content-type']).toBe('application/x-git-upload-pack-result');
        const out = await readStreamToBytes(res.body);
        expect(new TextDecoder().decode(out)).toBe('0000');
      }

      expect(received).toHaveLength(2);
      for (const req of received) {
        expect(req.method).toBe('POST');
        expect(req.pathname).toBe('/did:plc:demo00000000000000000001/git-upload-pack');
        expect(req.contentType).toBe('application/x-git-upload-pack-request');
        expect(req.authorization).toBeNull();
        expect(req.bodyText).toBe('0032want 0123456789abcdef0123456789abcdef01234567\n00000009done\n');
      }
    } finally {
      frontServer.stop(true);
      knotServer.stop(true);
    }
  });

  test('converts hung server requests into Request timed out', async () => {
    const slowServer = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch() {
        await new Promise(resolve => setTimeout(resolve, 1000));
        return new Response('late', { status: 200 });
      },
    });

    try {
      const client = createGitHttpClient({ timeoutMs: 80 });
      await expect(
        client.request({ url: `http://127.0.0.1:${slowServer.port}/info/refs`, method: 'GET' })
      ).rejects.toThrow('Request timed out');
    } finally {
      slowServer.stop(true);
    }
  });
});
