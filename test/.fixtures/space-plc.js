// SPDX-License-Identifier: MIT
// Loaded with `bun --preload` by space.test.js: sends vit's PLC lookups to the
// test's mock host (SPACE_TEST_PLC), and handle lookups to it too
// (SPACE_TEST_APPVIEW). Everything else goes out unchanged.

const target = process.env.SPACE_TEST_PLC;
const PLC = 'https://plc.directory';
const appview = process.env.SPACE_TEST_APPVIEW;
const APPVIEW = 'https://public.api.bsky.app';
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (target && url.startsWith(PLC + '/')) return realFetch(target + url.slice(PLC.length), init);
  if (appview && url.startsWith(APPVIEW + '/')) return realFetch(appview + url.slice(APPVIEW.length), init);
  return realFetch(input, init);
};
