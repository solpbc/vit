// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { requireDid } from '../lib/config.js';
import { CAP_COLLECTION, SKILL_COLLECTION } from '../lib/constants.js';
import { restoreAgent } from '../lib/oauth.js';
import { readBeaconSet, readFollowing } from '../lib/vit-dir.js';
import { requireAgent } from '../lib/agent.js';
import { resolveRef } from '../lib/cap-ref.js';
import { skillRefFromName } from '../lib/skill-ref.js';
import { name } from '../lib/brand.js';
import { resolvePds, listRecordsFromPds, batchQuery } from '../lib/pds.js';
import { jsonError } from '../lib/json-output.js';
import { errorMessage, formatError } from '../lib/error-format.js';
import { tryNormalizeBeacon } from '../lib/beacon.js';

const MAX_FAILURE_LINES = 5;

function formatAccountLabel(failure) {
  return failure.handle && failure.handle !== failure.did
    ? `@${failure.handle}`
    : failure.did;
}

function formatFailureLines(failures, { verbose = false, maxLines = MAX_FAILURE_LINES } = {}) {
  const shown = verbose ? failures : failures.slice(0, maxLines);
  const lines = shown.map(f => `  ${formatAccountLabel(f)}: ${f.error}`);
  if (!verbose && failures.length > maxLines) {
    lines.push(`  ... and ${failures.length - maxLines} more (run with --verbose for all)`);
  }
  return lines;
}

export default function register(program) {
  program
    .command('skim')
    .description('Read caps and skills from followed accounts')
    .option('--did <did>', 'DID to use')
    .option('--handle <handle>', 'Show items from a specific handle only')
    .option('--limit <n>', 'Max items to display', '25')
    .option('--json', 'Output as JSON array')
    .option('--caps', 'Show only caps')
    .option('--skills', 'Show only skills')
    .option('--kind <kind>', 'Filter caps by kind (e.g. request, feat, fix)')
    .option('-v, --verbose', 'Show step-by-step details')
    .action(async (opts) => {
      try {
        const gate = requireAgent();
        if (!gate.ok) {
          console.error(`${name} skim should be run by a coding agent (e.g. claude code, codex, gemini cli, opencode, pi).`);
          console.error(`open your agent and ask it to run '${name} skim' for you.`);
          process.exitCode = 1;
          return;
        }

        const { verbose } = opts;
        const vlog = opts.json ? (...a) => console.error(...a) : console.log;
        const did = requireDid(opts);
        if (!did) return;
        if (verbose) vlog(`[verbose] DID: ${did}`);

        const beaconSet = readBeaconSet();

        const wantCaps = !opts.skills;
        const wantSkills = !opts.caps;
        const skillsOnly = opts.skills && !opts.caps;

        // Beacon required unless --skills only mode
        if (beaconSet.size === 0 && !skillsOnly) {
          console.error(`no beacon set. run '${name} init' in a project directory first.`);
          process.exitCode = 1;
          return;
        }

        if (verbose && beaconSet.size > 0) vlog(`[verbose] beacons: ${[...beaconSet].join(', ')}`);

        const { agent } = await restoreAgent(did);
        if (verbose) vlog('[verbose] session restored');

        // build list of DIDs to query and DID→handle map
        const handleMap = new Map();
        let dids;
        if (opts.handle) {
          const handle = opts.handle.replace(/^@/, '');
          const resolved = await agent.resolveHandle({ handle });
          dids = [resolved.data.did];
          handleMap.set(resolved.data.did, handle);
          if (verbose) vlog(`[verbose] resolved ${handle} to ${resolved.data.did}`);
        } else {
          const following = readFollowing();
          for (const e of following) {
            if (e.did && e.handle) handleMap.set(e.did, e.handle);
          }
          dids = [...new Set([...following.map(e => e.did).filter(Boolean), did])];
        }

        // resolve own handle if not already known
        if (!handleMap.has(did)) {
          try {
            const desc = await agent.com.atproto.repo.describeRepo({ repo: did });
            if (desc.data?.handle) handleMap.set(did, desc.data.handle);
          } catch {
            if (verbose) vlog(`[verbose] could not resolve handle for ${did}`);
          }
        }

        // fetch from each DID
        const allItems = [];
        let succeededAccounts = 0;
        const failures = [];
        const recordFailure = (repoDid, reason) => {
          failures.push({
            did: repoDid,
            handle: handleMap.get(repoDid) || repoDid,
            error: errorMessage(reason),
          });
        };

        const batchResults = await batchQuery(dids, async (repoDid) => {
          const pds = await resolvePds(repoDid);
          if (verbose) vlog(`[verbose] ${repoDid}: resolved PDS ${pds}`);
          const items = [];
          let capsSucceeded = false;

          // Fetch caps (filtered by beacon)
          if (wantCaps && beaconSet.size > 0) {
            const res = await listRecordsFromPds(pds, repoDid, CAP_COLLECTION, 50);
            let caps = res.records.filter(r => beaconSet.has(tryNormalizeBeacon(r.value.beacon)));
            if (opts.kind) {
              caps = caps.filter(r => r.value.kind === opts.kind);
            }
            if (verbose) vlog(`[verbose] ${repoDid}: ${res.records.length} caps, ${caps.length} matching beacon`);
            for (const cap of caps) {
              cap._handle = handleMap.get(repoDid) || repoDid;
              cap._type = 'cap';
            }
            items.push(...caps);
            capsSucceeded = true;
            succeededAccounts += 1;
          }

          // Fetch skills (unfiltered — skills are universal)
          if (wantSkills) {
            if (capsSucceeded) {
              try {
                const res = await listRecordsFromPds(pds, repoDid, SKILL_COLLECTION, 50);
                if (verbose) vlog(`[verbose] ${repoDid}: ${res.records.length} skills`);
                for (const skill of res.records) {
                  skill._handle = handleMap.get(repoDid) || repoDid;
                  skill._type = 'skill';
                }
                items.push(...res.records);
              } catch (err) {
                const msg = errorMessage(err);
                if (verbose) vlog(`[verbose] ${repoDid}: error fetching skills: ${msg}`);
                recordFailure(repoDid, `skills: ${msg}`);
              }
            } else {
              const res = await listRecordsFromPds(pds, repoDid, SKILL_COLLECTION, 50);
              if (verbose) vlog(`[verbose] ${repoDid}: ${res.records.length} skills`);
              for (const skill of res.records) {
                skill._handle = handleMap.get(repoDid) || repoDid;
                skill._type = 'skill';
              }
              items.push(...res.records);
              succeededAccounts += 1;
            }
          }

          return items;
        }, { verbose, log: vlog, onError: recordFailure });

        if (failures.length > 0 && succeededAccounts === 0) {
          const hint = verbose
            ? 'check network connectivity and account status'
            : 'check network connectivity and account status, or run with --verbose for details';
          if (opts.json) {
            const errMsg = failures.length === 1
              ? `could not read ${formatAccountLabel(failures[0])}: ${failures[0].error}`
              : `could not read any of ${dids.length} accounts`;
            console.log(JSON.stringify({
              ok: false,
              error: errMsg,
              failed: failures,
              hint,
            }, null, 2));
            process.exitCode = 1;
            return;
          }
          if (failures.length === 1) {
            console.error(`error: could not read ${formatAccountLabel(failures[0])}: ${failures[0].error}`);
          } else {
            console.error(`error: could not read any of ${dids.length} accounts:`);
            for (const line of formatFailureLines(failures, { verbose })) {
              console.error(line);
            }
          }
          console.error(`hint: ${hint}`);
          process.exitCode = 1;
          return;
        }

        for (const items of batchResults) {
          allItems.push(...items);
        }

        // sort by createdAt descending
        allItems.sort((a, b) => {
          const ta = a.value.createdAt || '';
          const tb = b.value.createdAt || '';
          return tb.localeCompare(ta);
        });

        // apply limit
        const limit = parseInt(opts.limit, 10);
        const capped = allItems.slice(0, limit);

        if (failures.length > 0) {
          console.error(`warning: incomplete read (${failures.length} of ${dids.length} accounts had errors):`);
          for (const line of formatFailureLines(failures, { verbose })) {
            console.error(line);
          }
        }

        if (opts.json) {
          if (capped.length === 0) {
            const following = opts.handle ? [] : readFollowing();
            let hint;
            if (skillsOnly) {
              hint = "no skills found — try 'vit explore skills' or ship your own with 'vit ship --skill'";
            } else if (!opts.handle && following.length === 0) {
              hint = "not following anyone — run 'vit follow <handle>'";
            } else {
              hint = "no matching caps — try 'vit explore caps' or 'vit ship'";
            }
            const out = { ok: true, items: [], hint };
            if (failures.length > 0) {
              out.failed = failures;
              out.hint = `${failures.length} of ${dids.length} accounts had errors; ${hint}`;
            }
            console.log(JSON.stringify(out, null, 2));
          } else {
            console.log(JSON.stringify(capped, null, 2));
          }
        } else {
          if (capped.length === 0) {
            if (skillsOnly) {
              console.log('no skills found from followed accounts.');
              console.log('');
              console.log("try 'vit explore skills' to discover skills network-wide, or ship your own with 'vit ship --skill'.");
            } else if (opts.handle) {
              console.log(`no caps found for this beacon from @${opts.handle.replace(/^@/, '')}.`);
              console.log('');
              console.log("try 'vit explore caps' for network-wide discovery.");
            } else {
              const following = readFollowing();
              if (following.length === 0) {
                console.log("no caps or skills found. you're not following anyone yet and haven't shipped any caps for this beacon.");
                console.log('');
                console.log('next steps:');
                console.log('  vit scan              discover active publishers on the network');
                console.log('  vit follow <handle>   start following someone to see their caps');
                console.log('  vit ship              publish a cap to seed the network');
              } else {
                console.log('no caps found for this beacon from your followed accounts.');
                console.log('');
                console.log("the network grows when people ship. publish a cap with 'vit ship' to get things started for this project.");
                console.log("try 'vit explore caps' for network-wide discovery.");
              }
            }
          }
          for (const rec of capped) {
            if (rec._type === 'skill') {
              const skillRef = skillRefFromName(rec.value.name);
              const skillName = rec.value.name || '';
              const description = rec.value.description || '';
              const version = rec.value.version;
              const tags = rec.value.tags;
              console.log(`ref: ${skillRef}`);
              console.log(`by: @${rec._handle}`);
              console.log(`type: skill${version ? '  v' + version : ''}`);
              if (skillName) console.log(`title: ${skillName}`);
              if (description) console.log(`description: ${description}`);
              if (tags && tags.length > 0) console.log(`tags: ${tags.join(', ')}`);
              console.log();
            } else {
              const ref = resolveRef(rec.value, rec.cid);
              const title = rec.value.title || '';
              const description = rec.value.description || '';
              console.log(`ref: ${ref}`);
              console.log(`by: @${rec._handle}`);
              console.log(`type: cap`);
              if (title) console.log(`title: ${title}`);
              if (description) console.log(`description: ${description}`);
              console.log();
            }
          }
          if (capped.length > 0) {
            console.log('---');
            console.log(`hint: tell your operator to run '${name} vet <ref>' in another terminal for any item they want to review.`);
          }
        }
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
