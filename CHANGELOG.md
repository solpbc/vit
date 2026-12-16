# changelog

## [0.6.12] - 2026-12-16

### Fixed

- `vit explore` with an invalid `--explore-url` or `VIT_EXPLORE_URL` now says which value it could not use (`invalid explore URL: <value>`). on Node.js and Bun 1.4 it used to say only `Invalid URL`.
- the `vit explore` tests no longer depend on Bun's error wording, so the suite passes on Bun 1.4 as well as 1.3. thanks @dvanduzer for narrowing it down (#4).

## [0.6.11] - 2026-12-14

### Fixed

- app-password sessions did not save refreshed tokens back to disk, so the next command could fail when a server rotated refresh tokens. refreshed app-password tokens are now persisted to `.vit/login.json` and `session.json`, and failed app-password refreshes now surface directly instead of falling through to another session or OAuth. thanks @dvanduzer for the report (#3).
- `vit ship` could treat piped input as empty when run over a socket-backed stdin on linux. it now reads cap bodies from `process.stdin` instead of `/dev/stdin`.

## [0.6.10] - 2026-12-13

### Fixed

- `vit skim` used to report no caps or skills found and exit cleanly when accounts could not be read. it now warns on stderr when some accounts fail to read and exits with an error when none can be read. thanks @dvanduzer for the report (#3).

## [0.6.9] - 2026-12-01

### Fixed

- `vit beacon` timed out when probing repositories on Tangled or other git hosts that redirect smart-HTTP upload-pack requests with 307 or 308. this resolves it.

## [0.6.8] - 2026-11-09

### Fixed

- security fix: `learn skill-{name}`, `remix`, and endorsement with `vouch` now refuse records changed since vetting. trust is tied to the record's URI and CID; older trust entries need re-vetting. the explicit `dangerous-accept` bypass is unchanged.

## [0.6.7] - 2026-11-04

### Fixed

- install messages now say `global`, and review instructions say `operator`. command flags and JSON fields keep their existing names.

## [0.6.6] - 2026-10-07

### Fixed

- Security fix: under Pi, `adopt` and `vet --dangerous-accept` now refuse agent execution. Regular `vet` uses the same review gate as other recognised agents.

### Added

- Pi can now run `init`, `skim`, `ship`, `remix`, and `learn` using its normal environment markers.

### Known limitations

- Pi-specific skill installation, doctor integration, and the Pi launcher for `vet --sandbox` remain unavailable.
