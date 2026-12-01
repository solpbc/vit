// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

const DEFAULT_TIMEOUT_MS = 15_000;

function toUint8Array(part) {
  if (part instanceof Uint8Array) return part;
  if (typeof part === 'string') return new TextEncoder().encode(part);
  if (ArrayBuffer.isView(part)) {
    return new Uint8Array(part.buffer, part.byteOffset, part.byteLength);
  }
  return new Uint8Array(part);
}

async function collectBody(body) {
  if (!body) return undefined;
  if (body instanceof Uint8Array || typeof body === 'string' || ArrayBuffer.isView(body)) {
    return toUint8Array(body);
  }

  const chunks = [];
  let total = 0;
  if (typeof body[Symbol.asyncIterator] === 'function') {
    for await (const part of body) {
      const bytes = toUint8Array(part);
      chunks.push(bytes);
      total += bytes.byteLength;
    }
  } else if (typeof body[Symbol.iterator] === 'function') {
    for (const part of body) {
      const bytes = toUint8Array(part);
      chunks.push(bytes);
      total += bytes.byteLength;
    }
  } else {
    return body;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function* readStreamChunks(stream) {
  if (!stream) return;
  const reader = stream.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) yield value;
    }
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new Error('Request timed out', { cause: err });
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export function createGitHttpClient({ fetchImpl = fetch, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  return {
    async request({ url, method = 'GET', headers = {}, body }) {
      const payload = await collectBody(body);
      let res;
      try {
        res = await fetchImpl(url, {
          method,
          headers,
          body: payload,
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (err) {
        if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
          throw new Error('Request timed out', { cause: err });
        }
        throw err;
      }

      const responseHeaders = {};
      for (const [key, value] of res.headers.entries()) {
        responseHeaders[key.toLowerCase()] = value;
      }

      return {
        url: res.url || url,
        method,
        statusCode: res.status,
        statusMessage: res.statusText,
        headers: responseHeaders,
        body: readStreamChunks(res.body),
      };
    },
  };
}

const gitHttp = createGitHttpClient();
export default gitHttp;
