// SPDX-License-Identifier: MIT
// Loaded with `bun --preload` by space.test.js: sends vit's PLC lookups to the
// test's mock host (SPACE_TEST_PLC). Everything else goes out unchanged.

const target = process.env.SPACE_TEST_PLC;
const PLC = 'https://plc.directory';
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (target && url.startsWith(PLC + '/')) return realFetch(target + url.slice(PLC.length), init);
  return realFetch(input, init);
};
