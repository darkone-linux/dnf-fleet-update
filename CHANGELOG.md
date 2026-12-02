# Changelog

All notable changes to dnf-fleet-update are documented here.  
Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Versioning: [SemVer](https://semver.org/). While in `0.x`, **MINOR carries the
breaking changes** — command-line options, exit codes, the event stream
(`src/model/events.ts`) and the layout of `var/deployments/`.

## [Unreleased]

## [0.9.0] - 2026-12-02

### Added

- **engine**: Read flake.lock direct inputs and what an update moves
- **cli**: Add --ai-commit-message, update commit subjects written by the AI
- **cli**: Add --ai-full, shortcut for active analysis, repair and AI commits

### Fixed

- **ai**: No error and no closed gate for an answer cut by an abort now
- **model**: Raise the flakeUpdate timeout to 300s, three nixpkgs outgrew 120s
- **engine**: A timeout and its bound end the command log, the AI reads only it
- **ai**: A run stopped before any host is no longer summarised as all deployed

### Dependencies

- bump ws to 8.23.0 and 7.5.14 (GHSA-37g9-w4hg-h9qr)

## [0.8.5] - 2026-11-30

### Added

- **engine**: Roaming builder election from the zone cache a host resolves
- **engine**: Build a roaming host on the harmonia of the zone it sits in

### Fixed

- **engine**: Resume asks the store that built a path, not the elected one

## [0.8.4] - 2026-11-13

### Fixed

- **engine**: Fall back on a missed fetch, never fail other hosts with it

## [0.8.3] - 2026-11-03

### Added

- **ai**: Commit versioned suggestion files after the review

### Fixed

- **release**: Restore the tree on a stopped bump, gate just release on audit

## [0.8.2] - 2026-10-30

### Security

- bump zod to 4.6.7 (GHSA-mrhx-c7xc-m3w5)

## [0.8.1] - 2026-10-29

### Added

- **ai**: Count the edits of one fix, up to validate, as one repair attempt
- **ai**: Show each AI session only the tools it may use
- **ai**: Hand what the repair sessions left undone to the end-of-run review
- **ai**: Keep a repair left uncommitted as a patch before discarding it
- **ai**: Double the repair bounds: six attempts, two hours, four dollars

### Fixed

- **ai**: Validate repairs from the working trees, say an unchanged derivation
- **ai**: Scope repair series and guards to the acting session, harden discard

## [0.8.0] - 2026-10-29

### Added

- **ai**: Repairs commit before redeploying, amend a fix, run one at a time
- **ai**: Analyse failed builds once per group, before their decision
- **ai**: Repair a failed build once per group, through its own build
- **engine**: Align the fleet on HEAD once a build repair is committed
- **engine**: Realign the waves after a repair commit, serve hosts again
- **report**: Say whether the fleet is aligned after a repair commit

### Fixed

- **ai**: Repair sessions get their own bound, validate ends with its session
- **report**: Give hosts an unreachable step left behind their reason

### Documentation

- **deploy**: Repair a failed build, align the fleet on a repair commit

## [0.7.5] - 2026-10-24

### Fixed

- **engine**: MicroVM guests left to their hypervisor, never deployed alone

### Security

- bump shell-quote to 1.11.0 (GHSA-pqg4-j6r4-53mv)

## [0.7.4] - 2026-10-05

### Added

- **engine**: Presence probe over the deploy ssh connection
- **engine**: Searching state, offline after 3 failed probes in a row
- **engine**: Report says who aborted the run and where hosts were left
- **engine**: Roaming hosts build themselves, feed announces a push

### Fixed

- **engine**: Presence probe session bounded by the ssh delay
- **engine**: Failed build reason names the derivation that failed
- **engine**: No local fallback when a derivation failed on its builder
- **engine**: Serve the deployment host a closure built by another store
- **engine**: Space presence probes and retries, ping answered hosts less often

### Security

- **ai**: Mask the MCP bearer token in the run log

### Changed

- **engine**: A derivation failed by itself fails every host holding it

## [0.7.3] - 2026-09-25

### Added

- **ui**: Copy mouse selection to the clipboard
- **ai**: Search and list the deployment sources
- **ai**: Read the journal of a user unit
- **ai**: Dig to the first cause, and offer the code path to a repair
- **ai**: Edit by exact replacement, commit a repair under its own scope
- **ai**: Group the warnings of a run for the model
- **ai**: Review the run's warnings and file improvement suggestions
- **cli**: Default --ai-context from /etc/fleet-update/ai-context

### Fixed

- **ui**: Show closed AI answers in full instead of folding them

## [0.7.2] - 2026-09-25

### Changed

- **engine**: Builders fetch locked flake sources from GitHub

## [0.7.1] - 2026-09-23

### Added

- **release**: Idempotent ordered release train

## [0.7.0] - 2026-09-23

### Added

- **ai**: Format responses as Markdown
- **ui**: Render Markdown and color AI labels
- **ai**: Add operator prompt context
- **ui**: Color footer run segments

### Fixed

- **ai-context**: Updated ai prompt context

## [0.6.1] - 2026-09-22

### Added

- **model**: Count what the AI does with an ai.action event
- **ai**: A guarded service action, three attempts per host
- **ai**: A second session that may act on the failed units
- **engine**: Report what the AI repaired, document the service action
- **adapters**: A bounded write port for the trees the AI may repair
- **ai**: Let the repair session rewrite a file, diff logged
- **engine**: Rebuild a single host to validate an AI repair
- **ai**: Commit a repair, dnf first then the realigned consumer
- **engine**: Serve a repaired host once more in its own wave
- **engine**: Say when a repair left the fleet on two revisions

## [0.6.0] - 2026-09-22

### ⚠ Breaking

- **model**: Default --ai-error-action to none, hide the AI segment

### Added

- **ai**: Build the argv of the claude and opencode tools
- **ai**: Stream a tool answer into the feed
- **ui**: Send the free question to the real tool
- **engine**: Read the fleet AI model from the generator
- **fleet-update**: Optional AI tools on the unattended run PATH
- **adapters**: Bounded reads of run logs and readable sources
- **ai**: A level-filtered registry of guarded tools
- **ai**: Serve the tools over MCP on the loopback
- **ai**: Point both executables at the run's MCP server
- **ai**: Analyse a failure where the engine decides
- **engine**: Carry the AI analysis into the report and the rooms

### Documentation

- **ai**: Document the AI analysis, record an analysis-only scenario

## [0.5.0] - 2026-09-22

### ⚠ Breaking

- **model**: Add the repair states to the host progress
- **cli**: Rename the commit-message and flake options

### Added

- **ui**: Name the publication in the build question
- **engine**: Carry a deterministic action on each known error
- **engine**: Collect units and journals of a failed host
- **engine**: Restart the failed units of a host in error
- **engine**: Obey the action of a known error signature
- **ui**: Paint the running step yellow

### Fixed

- **engine**: Skip delegation to an offline auto-build host
- **engine**: Confirm a lost ping with a second probe

## [0.4.0] - 2026-09-19

### ⚠ Breaking

- **model**: Name the substituter behind each pulled path
- **model**: Publication step, hosts ready before their wave
- **engine**: --skip-test --skip-switch now publishes to the fleet

### Added

- **engine**: Copy counters in the report, copy retried twice
- **engine**: Elect a builder per host from the fleet topology
- **engine**: Delegate each build to its elected builder
- **model**: Carry the elected builder, report builders and zones left out

### Fixed

- **engine**: A resumed host that holds its closure is deployable
- **engine**: Elect a builder on the cpu, not on the board

## [0.3.1] - 2026-09-19

### Added

- **engine**: --resume picks up the last unfinished deployment
- **ui**: Footer drops the segments a narrow window cannot hold
- **ui**: Chronometer on the Update row, magenta, top right
- **ui**: Running step drops its band, the spinner marks it
- **engine**: Take a busy lock from its holder, then offer its run
- **engine**: Incidents message for critical hosts and hosts in test
- **engine**: Send the report to the Matrix alert rooms
- **engine**: Readable report header, UTC start date and options
- **engine**: Name the deployed hosts in the report summary

### Fixed

- **icon**: Revert icon updated
- **engine**: Bound the Matrix send by the matrix timeout
- **alerts**: Render the report markdown as Matrix HTML

### Changed

- **engine**: Send the report through just send-msg

## [0.3.0] - 2026-09-18

### Added

- **engine**: Switch tested hosts at once, --skip-test for waves
- **cli**: --skip-switch stops the run after the test

### Fixed

- **engine**: Nix copy sends unsigned paths, like just apply
- **ui**: Wave numbering, active columns, eval warnings

## [0.2.0] - 2026-09-17

### ⚠ Breaking

- **model**: Separate host presence, add error and reverted states
- **cli**: Entry point runs the engine, scenario replay leaves it

### Added

- **fleet-update**: Interface mockup
- **fleet-update**: Opencode-style interface rev 2
- **fleet-update**: Opencode-style interface rev 3
- **fleet-update**: Opencode-style interface rev 4
- **fleet-update**: Opencode-style interface rev 5
- **fleet-update**: Interface alpha validée + spec
- **model**: Legal host state transitions, scenarios made to follow them
- **model**: State.json fold with per-host status
- **engine**: Fleet data schemas for hosts, zones and fleet defaults
- **engine**: --on host query, deployment waves and current zone
- **cli**: Option parsing, validation, resolution order and resume rules
- **engine**: Nix-eval-jobs and internal-json output parsers
- **engine**: Argv builders for workspace, build and host commands
- **adapters**: Process runner killing the whole group, and system clock
- **engine**: Run store, run lock and local host ports, with fakes
- **adapters**: Run lock by flock(2) on a file opened with O_CLOEXEC
- **adapters**: Deployments store with atomic state.json, and local host
- **engine**: Stream recorder: events, state.json on change, host logs
- **engine**: Update and select steps on a shared run context
- **engine**: Build step with evaluation, presence pings, failed host decisions
- **engine**: Test and switch waves, activation result, lost hosts, rollback
- **engine**: Run orchestration: lock, prerequisites, report, exit codes
- **model**: Run end writes the report to the feed and closes a pending question
- **ui**: Abort, ping and quit go through the run control
- **output**: --no-ui text output, the feed without colours
- **engine**: An abort request is logged before commands are killed
- **adapters**: Live event channel between the engine and its consumer
- **engine**: Forced rollback keeps its result, read after a dropped session
- **engine**: Failed activation, host reachable: revert, keep, stop, rollback
- **engine**: Evaluation error trace written to the host build log
- **ui**: Host logs reachable from the table while a question is pending
- **ui**: Unknown presence shown until the first ping answers
- **ui**: S stops now and stays open; abort now quits once the run ended
- **cli**: Run directory printed on exit, once it exists
- **model**: Build-only rules out test and switch, failures not decided
- **ui**: Omitted step name as dim as its cross
- **engine**: Known error signatures said in plain language

### Fixed

- **engine**: Abort now also ends the read of network.nix, exit 5
- **engine**: Report.md steps table no longer lists the report step running
- **engine**: No build confirmation once an abort after the step is requested
- **engine**: One stop on a failed evaluation, rollback offered only when useful
- **engine**: Nix error reason is the last error line of its trace
- **engine**: Nothing built stops once; build failures decided by shared reason
- **model**: Step cut by an abort now closed as aborted, cut hosts interrupted
- **engine**: Commands as nix run in the login shell of nix, for its PATH
- **engine**: Consumer flake updated before dnf, every input refreshed

### Changed

- **engine**: Every command spec carries its deadline and kill grace
- **model**: Built-in defaults in params, network.nix parsed on its own
- **testing**: Scenario replay moves to its own development entry point

### Documentation

- **readme**: Rewrite - alpha
- **release**: Framework packaging contract and release train
- **testing**: Whole runs on the simulated fleet in AGENTS.md

[Unreleased]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.9.0...HEAD
[0.9.0]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.8.5...v0.9.0
[0.8.5]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.8.4...v0.8.5
[0.8.4]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.8.3...v0.8.4
[0.8.3]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.8.2...v0.8.3
[0.8.2]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.8.1...v0.8.2
[0.8.1]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.8.0...v0.8.1
[0.8.0]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.7.5...v0.8.0
[0.7.5]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.7.4...v0.7.5
[0.7.4]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.7.3...v0.7.4
[0.7.3]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.7.2...v0.7.3
[0.7.2]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.3.1...v0.4.0
[0.3.1]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.3.0...v0.3.1
[0.3.0]: https://github.com/darkone-linux/dnf-fleet-update/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/darkone-linux/dnf-fleet-update/releases/tag/v0.2.0
