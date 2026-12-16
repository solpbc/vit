// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { requireDid } from '../lib/config.js';
import { CAP_COLLECTION } from '../lib/constants.js';
import { restoreAgent } from '../lib/oauth.js';
import { readBeaconSet, readFollowing, readLog } from '../lib/vit-dir.js';
import { requireAgent, detectCodingAgent } from '../lib/agent.js';
import { shouldBypassVet, requireTrustedRecord } from '../lib/trust-gate.js';
import { resolveRef, REF_PATTERN } from '../lib/cap-ref.js';
import { brand, name } from '../lib/brand.js';
import { resolvePds, listRecordsFromPds, batchQuery } from '../lib/pds.js';
import { uriAuthor } from '../lib/space.js';
import { loadConfig } from '../lib/config.js';
import { jsonOk, jsonError } from '../lib/json-output.js';
import { formatError } from '../lib/error-format.js';
import { tryNormalizeBeacon } from '../lib/beacon.js';

export default function register(program) {
  program
    .command('remix')
    .argument('<ref>', 'Three-word cap reference (e.g. fast-cache-invalidation)')
    .description('Derive a vetted cap into the local codebase')
    .option('--did <did>', 'DID to use')
    .option('--json', 'Output as JSON')
    .option('-v, --verbose', 'Show step-by-step details')
    .action(async (ref, opts) => {
      try {
        const gate = requireAgent();
        if (!gate.ok) {
          if (opts.json) {
            jsonError('agent required', 'run vit remix from a coding agent');
            return;
          }
          console.error(`${name} remix should be run by a coding agent (e.g. claude code, codex, gemini cli, opencode, pi).`);
          console.error(`open your agent and ask it to run '${name} remix' for you.`);
          process.exitCode = 1;
          return;
        }

        const { verbose } = opts;
        const vlog = opts.json ? (...a) => console.error(...a) : console.log;

        if (!REF_PATTERN.test(ref)) {
          if (opts.json) {
            jsonError('invalid ref', 'expected three lowercase words with dashes');
            return;
          }
          console.error('invalid ref. expected three lowercase words with dashes (e.g. fast-cache-invalidation)');
          process.exitCode = 1;
          return;
        }

        if (opts.json && !(opts.did || loadConfig().did)) {
          jsonError('no DID configured', "run 'vit login <handle>' first");
          return;
        }
        const did = requireDid(opts);
        if (!did) return;
        if (verbose) vlog(`[verbose] DID: ${did}`);

        const beaconSet = readBeaconSet();
        if (beaconSet.size === 0) {
          if (opts.json) {
            jsonError('no beacon set', "run 'vit init' first");
            return;
          }
          console.error(`no beacon set. run '${name} init' in a project directory first.`);
          process.exitCode = 1;
          return;
        }
        if (verbose) vlog(`[verbose] beacons: ${[...beaconSet].join(', ')}`);

        // Preflight only; check the selected record's URI and CID before use.
        const trusted = readLog('trusted.jsonl');
        const trustedEntry = trusted.find(e => e.ref === ref);
        const trustGate = shouldBypassVet();
        if (!trustedEntry) {
          if (!trustGate.bypass) {
            if (opts.json) {
              jsonError(`cap '${ref}' is not trusted`, `tell your operator to run 'vit vet ${ref} --trust'`);
              return;
            }
            console.error(`cap '${ref}' is not trusted. tell your operator to vet it first:`);
            console.error('');
            console.error(`  vit vet ${ref}`);
            console.error('');
            console.error('after reviewing, they can trust it with:');
            console.error('');
            console.error(`  vit vet ${ref} --trust`);
            if (detectCodingAgent()) {
              console.error('');
              console.error('or, to trust all items without review:');
              console.error('');
              console.error('  vit vet --dangerous-accept --confirm');
            }
            process.exitCode = 1;
            return;
          }
          if (verbose) vlog(`[verbose] vet gate bypassed: ${trustGate.reason}`);
        }
        if (verbose && trustedEntry) vlog(`[verbose] trusted entry found, uri: ${trustedEntry.uri}`);

        const { agent } = await restoreAgent(did);
        if (verbose) vlog('[verbose] session restored');

        const following = readFollowing();
        const dids = following.map(e => e.did);
        dids.push(did);

        const allRecords = await batchQuery(dids, async (repoDid) => {
          const pds = await resolvePds(repoDid);
          if (verbose) vlog(`[verbose] ${repoDid}: resolved PDS ${pds}`);
          return (await listRecordsFromPds(pds, repoDid, CAP_COLLECTION, 50)).records;
        }, { verbose, log: vlog });

        let match = null;
        for (const records of allRecords) {
          for (const rec of records) {
            const recRef = resolveRef(rec.value, rec.cid);
            if (recRef !== ref) continue;
            // Your own caps are exempt from the project-beacon filter: the beacon
            // scopes which OTHER accounts' caps a project will trust, but you
            // already unconditionally query your own DID regardless of following
            // -- there's no equivalent trust question about your own content, and
            // the error hint below has always promised this ("and your own").
            const isSelf = uriAuthor(rec.uri) === did;
            if (!isSelf && !beaconSet.has(tryNormalizeBeacon(rec.value.beacon))) continue;
            if (!match || (rec.value.createdAt || '') > (match.value.createdAt || '')) {
              match = rec;
            }
          }
        }

        if (!match) {
          if (opts.json) {
            jsonError(`no cap found with ref '${ref}' for this beacon`);
            return;
          }
          console.error(`no cap found with ref '${ref}' for this beacon.`);
          console.error('');
          console.error('hint: caps only appear from accounts you follow and your own.');
          console.error(`  vit following          check who you're following`);
          console.error(`  vit explore cap ${ref}  search the network-wide index`);
          process.exitCode = 1;
          return;
        }

        if (!trustGate.bypass) requireTrustedRecord(ref, match, trusted);

        const record = match.value;
        const author = uriAuthor(match.uri);
        const title = record.title || ref;
        const description = record.description || '';
        const text = record.text || '';

        if (opts.json) {
          jsonOk({ ref, author, title, description, text });
          return;
        }

        console.log(`# ${brand} remix: ${title}`);
        console.log('');
        console.log(`ref: ${ref}`);
        console.log(`author: ${author}`);
        if (description) console.log(`description: ${description}`);
        console.log('');
        console.log('---');
        console.log('');
        console.log('you are remixing a vetted cap into the current codebase.');
        console.log('create a thorough implementation plan that:');
        console.log('');
        console.log('1. adapts the cap to this repo\'s architecture, conventions, and existing code');
        console.log('2. follows local guidelines (CLAUDE.md, project conventions, coding standards)');
        console.log('3. identifies all files to create or modify');
        console.log('4. specifies tests to add or update');
        console.log('5. notes any dependencies or migrations needed');
        console.log('');
        console.log('do not apply the cap blindly. produce a well-researched plan first.');
        console.log('');
        console.log('---');
        console.log('');
        console.log('## cap content');
        console.log('');
        console.log(text);
      } catch (err) {
        if (opts.json) {
          jsonError(err);
          return;
        }
        console.error(formatError(err, { verbose: opts.verbose }));
        process.exitCode = 1;
      }
    });
}
