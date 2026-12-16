// SPDX-License-Identifier: MIT
// Copyright (c) 2026 sol pbc

import { DEFAULT_EXPLORE_URL } from '../lib/constants.js';
import { readProjectConfig } from '../lib/vit-dir.js';
import { brand } from '../lib/brand.js';
import { jsonOk, jsonError } from '../lib/json-output.js';
import { errorMessage, formatError } from '../lib/error-format.js';
import { normalizeBeacon } from '../lib/beacon.js';

function timeAgo(isoString) {
  const seconds = Math.floor((Date.now() - new Date(isoString).getTime()) / 1000);
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months}mo ago`;
  const years = Math.floor(days / 365);
  return `${years}y ago`;
}

function resolveUrl(opts) {
  return opts.exploreUrl || process.env.VIT_EXPLORE_URL || DEFAULT_EXPLORE_URL;
}

function apiUrl(path, baseUrl) {
  try {
    return new URL(path, baseUrl);
  } catch (err) {
    throw new Error(`invalid explore URL: ${baseUrl}`, { cause: err });
  }
}

function requestErrorMessage(method, url, err) {
  const code = err?.cause?.code || err?.code;
  if (code === 'ECONNREFUSED') return `could not connect to ${url} (refused)`;
  if (code === 'ENOTFOUND') return `could not resolve ${url}`;
  if (code === 'ETIMEDOUT' || code === 'UND_ERR_CONNECT_TIMEOUT') {
    return `timed out connecting to ${url}`;
  }
  return `request to ${url} failed: ${errorMessage(err)}`;
}

async function fetchExploreJson(url) {
  const requestUrl = url.toString();
  try {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`GET ${requestUrl} returned ${res.status}`);
    return await res.json();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith(`GET ${requestUrl} returned `)) {
      throw err;
    }
    throw new Error(requestErrorMessage('GET', requestUrl, err), { cause: err });
  }
}

function mergeExploreOpts(opts, command) {
  return {
    ...(command?.parent?.opts?.() || {}),
    ...(command?.opts?.() || opts || {}),
  };
}

async function fetchAndShowStats(opts) {
  const baseUrl = resolveUrl(opts);
  try {
    const url = apiUrl('/api/stats', baseUrl);
    const data = await fetchExploreJson(url);

    if (opts.json) {
      jsonOk(data);
      return;
    }

    console.log(`${brand} explore stats`);
    console.log(`  caps: ${data.total_caps}  skills: ${data.total_skills}`);
    console.log(`  vouches: ${data.total_vouches}  beacons: ${data.total_beacons}`);
    console.log(`  active dids: ${data.active_dids}  skill publishers: ${data.skill_publishers}`);
  } catch (err) {
    if (opts.json) {
      jsonError(err);
      return;
    }
    console.error(formatError(err, { verbose: false }));
    process.exitCode = 1;
  }
}

export default function register(program) {
  const explore = program
    .command('explore')
    .description('Query the explore index for caps, skills, beacons, vouches, and stats')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (opts) => {
      await fetchAndShowStats(opts);
    });

  explore
    .command('cap')
    .argument('<ref>', 'Cap ref to look up')
    .description('Show details for a single cap')
    .option('--beacon <beacon>', 'Scope lookup to a beacon')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (ref, opts, command) => {
      opts = mergeExploreOpts(opts, command);
      const baseUrl = resolveUrl(opts);

      try {
        const beacon = opts.beacon
          ? normalizeBeacon(opts.beacon, '--beacon')
          : null;
        const url = apiUrl('/api/cap', baseUrl);
        url.searchParams.set('ref', ref);
        if (beacon) url.searchParams.set('beacon', beacon);

        const data = await fetchExploreJson(url);

        if (!data.cap) {
          const msg = `no cap found with ref '${ref}'`;
          if (opts.json) {
            jsonError(msg);
            return;
          }
          console.error(msg);
          process.exitCode = 1;
          return;
        }

        if (opts.json) {
          jsonOk(data);
          return;
        }

        const record = JSON.parse(data.cap.record_json);
        console.log(`${brand} explore cap`);
        console.log(`  ${data.cap.title} [${record.kind}]`);
        console.log(`  ${data.cap.description}`);
        console.log();
        console.log(`  beacon:  ${data.cap.beacon}`);
        console.log(`  author:  @${data.cap.handle}`);
        console.log(`  ref:     ${data.cap.ref}`);
        console.log(`  posted:  ${timeAgo(data.cap.created_at)}`);
        if (record.text) {
          console.log();
          console.log(`  ${record.text}`);
        }
        console.log();
        console.log(`  vouches: ${data.cap.vouch_count}`);
        console.log();
        console.log(`  vit vet ${data.cap.ref}     - inspect before adopting`);
        console.log(`  vit remix ${data.cap.ref}   - remix this cap`);
      } catch (err) {
        if (opts.json) {
          jsonError(err);
          return;
        }
        console.error(formatError(err, { verbose: false }));
        process.exitCode = 1;
      }
    });

  explore
    .command('skill')
    .argument('<name>', 'Skill name to look up')
    .description('Show details for a single skill')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (name, opts, command) => {
      opts = mergeExploreOpts(opts, command);
      const baseUrl = resolveUrl(opts);

      try {
        const url = apiUrl('/api/skill', baseUrl);
        url.searchParams.set('name', name);

        const data = await fetchExploreJson(url);

        if (!data.skill) {
          const msg = `no skill found with name '${name}'`;
          if (opts.json) {
            jsonError(msg);
            return;
          }
          console.error(msg);
          process.exitCode = 1;
          return;
        }

        if (opts.json) {
          jsonOk(data);
          return;
        }

        const record = JSON.parse(data.skill.record_json);
        console.log(`${brand} explore skill`);
        console.log(`  /${data.skill.name} v${data.skill.version}`);
        console.log(`  ${data.skill.description}`);
        console.log();
        console.log(`  author:   @${data.skill.handle}`);
        if (record.license) console.log(`  license:  ${record.license}`);
        if (data.skill.tags) console.log(`  tags:     ${data.skill.tags}`);
        console.log(`  vouches:  ${data.skill.vouch_count}`);
        console.log();
        console.log(`  vit learn skill-${data.skill.name}   - install this skill`);
      } catch (err) {
        if (opts.json) {
          jsonError(err);
          return;
        }
        console.error(formatError(err, { verbose: false }));
        process.exitCode = 1;
      }
    });

  explore
    .command('caps')
    .description('List recent caps from the explore index')
    .option('--beacon <beacon>', 'Filter by beacon')
    .option('--kind <kind>', 'Filter by cap kind (e.g. request, feat, fix)')
    .option('--limit <n>', 'Limit number of caps')
    .option('--cursor <id>', 'Pagination cursor')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (opts, command) => {
      opts = mergeExploreOpts(opts, command);
      const baseUrl = resolveUrl(opts);

      try {
        let beacon = opts.beacon;
        if (beacon === '.') {
          const config = readProjectConfig();
          const beacons = [config.beacon, config.secondaryBeacon].filter(Boolean);
          if (beacons.length === 0) {
            const msg = "no beacon set — run 'vit init' first";
            if (opts.json) {
              jsonError(msg);
              return;
            }
            console.error(msg);
            process.exitCode = 1;
            return;
          }
          beacon = beacons.join(',');
        } else if (beacon) {
          beacon = normalizeBeacon(beacon, '--beacon');
        }

        const url = apiUrl('/api/caps', baseUrl);
        if (beacon) url.searchParams.set('beacon', beacon);
        if (opts.kind) url.searchParams.set('kind', opts.kind);
        if (opts.limit) url.searchParams.set('limit', opts.limit);
        if (opts.cursor) url.searchParams.set('cursor', opts.cursor);

        const data = await fetchExploreJson(url);

        if (opts.json) {
          jsonOk({ caps: data.caps, cursor: data.cursor });
          return;
        }

        console.log(`${brand} explore caps`);
        if (!data.caps?.length) {
          console.log('no caps found.');
          console.log('the network is just getting started. ship a cap or skill to be one of the first.');
          console.log("try 'vit scan' for real-time discovery — the explore index may still be catching up.");
          return;
        }

        for (const cap of data.caps) {
          console.log(`  ${cap.title} (${cap.ref})`);
          console.log(`    @${cap.handle}  ${cap.beacon}`);
          console.log(`    ${cap.description}`);
        }
        if (data.cursor) {
          console.log(`\nnext: --cursor ${data.cursor}`);
        }
      } catch (err) {
        if (opts.json) {
          jsonError(err);
          return;
        }
        console.error(formatError(err, { verbose: false }));
        process.exitCode = 1;
      }
    });

  explore
    .command('skills')
    .description('List published skills from the explore index')
    .option('--tag <tag>', 'Filter by tag')
    .option('--limit <n>', 'Limit number of skills')
    .option('--cursor <id>', 'Pagination cursor')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (opts, command) => {
      opts = mergeExploreOpts(opts, command);
      const baseUrl = resolveUrl(opts);

      try {
        const url = apiUrl('/api/skills', baseUrl);
        if (opts.tag) url.searchParams.set('tag', opts.tag);
        if (opts.limit) url.searchParams.set('limit', opts.limit);
        if (opts.cursor) url.searchParams.set('cursor', opts.cursor);

        const data = await fetchExploreJson(url);

        if (opts.json) {
          jsonOk({ skills: data.skills, cursor: data.cursor });
          return;
        }

        console.log(`${brand} explore skills`);
        if (!data.skills?.length) {
          console.log('no skills found.');
          console.log('the network is just getting started. ship a cap or skill to be one of the first.');
          return;
        }

        for (const skill of data.skills) {
          console.log(`  ${skill.name} v${skill.version} (${skill.ref})`);
          console.log(`    @${skill.handle}  ${skill.description}`);
        }
        if (data.cursor) {
          console.log(`\nnext: --cursor ${data.cursor}`);
        }
      } catch (err) {
        if (opts.json) {
          jsonError(err);
          return;
        }
        console.error(formatError(err, { verbose: false }));
        process.exitCode = 1;
      }
    });

  explore
    .command('beacons')
    .description('List active beacons from the explore index')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (opts, command) => {
      opts = mergeExploreOpts(opts, command);
      const baseUrl = resolveUrl(opts);

      try {
        const url = apiUrl('/api/beacons', baseUrl);
        const data = await fetchExploreJson(url);

        if (opts.json) {
          jsonOk({ beacons: data.beacons });
          return;
        }

        console.log(`${brand} explore beacons`);
        if (!data.beacons?.length) {
          console.log('no beacons found.');
          console.log('the network is just getting started. ship a cap or skill to be one of the first.');
          return;
        }

        for (const beacon of data.beacons) {
          console.log(`  ${beacon.name}`);
          console.log(`    caps: ${beacon.cap_count}  vouches: ${beacon.vouch_count}  last active: ${beacon.last_activity}`);
        }
      } catch (err) {
        if (opts.json) {
          jsonError(err);
          return;
        }
        console.error(formatError(err, { verbose: false }));
        process.exitCode = 1;
      }
    });

  explore
    .command('vouches')
    .description('List vouches for a cap from the explore index')
    .option('--cap <uri>', 'Cap URI')
    .option('--ref <ref>', 'Cap ref')
    .option('--beacon <beacon>', 'Filter ref lookup by beacon')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (opts, command) => {
      opts = mergeExploreOpts(opts, command);
      const baseUrl = resolveUrl(opts);

      try {
        if ((!opts.cap && !opts.ref) || (opts.cap && opts.ref)) {
          const msg = 'provide --cap <uri> or --ref <ref>';
          if (opts.json) {
            jsonError(msg);
            return;
          }
          console.error(msg);
          process.exitCode = 1;
          return;
        }

        const beacon = opts.beacon
          ? normalizeBeacon(opts.beacon, '--beacon')
          : null;
        let capUri = opts.cap;
        if (opts.ref) {
          const capsUrl = apiUrl('/api/caps', baseUrl);
          if (beacon) capsUrl.searchParams.set('beacon', beacon);

          const capsData = await fetchExploreJson(capsUrl);
          const match = capsData.caps?.find((cap) => cap.ref === opts.ref);

          if (!match) {
            const msg = `no cap found with ref '${opts.ref}'`;
            if (opts.json) {
              jsonError(msg);
              return;
            }
            console.error(msg);
            process.exitCode = 1;
            return;
          }

          capUri = match.uri;
        }

        const url = apiUrl('/api/vouches', baseUrl);
        url.searchParams.set('cap_uri', capUri);

        const data = await fetchExploreJson(url);

        if (opts.json) {
          jsonOk({ vouches: data.vouches, cap_uri: capUri });
          return;
        }

        console.log(`${brand} explore vouches`);
        if (!data.vouches?.length) {
          console.log('no vouches found for this cap.');
          return;
        }

        for (const vouch of data.vouches) {
          const who = vouch.handle ? `@${vouch.handle}` : (vouch.did || 'unknown');
          const createdAt = vouch.created_at || vouch.createdAt || 'unknown';
          const ref = vouch.ref || vouch.cap_ref || vouch.cap_uri || '';
          console.log(`  ${who}  ${createdAt}`);
          if (ref) console.log(`    ${ref}`);
        }
      } catch (err) {
        if (opts.json) {
          jsonError(err);
          return;
        }
        console.error(formatError(err, { verbose: false }));
        process.exitCode = 1;
      }
    });

  explore
    .command('stats', { isDefault: true })
    .description('Show network-wide stats from the explore index')
    .option('--json', 'Output as JSON')
    .option('--explore-url <url>', 'Explore API base URL')
    .action(async (opts, command) => {
      opts = mergeExploreOpts(opts, command);
      await fetchAndShowStats(opts);
    });
}
