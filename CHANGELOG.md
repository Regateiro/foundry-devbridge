# Changelog

Release notes for the local-only Dev Bridge Foundry VTT module and CLI.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.1] - 2026-12-27

### Added

- `make test` and `make check` shortcuts for running the automated checks.
- Developer and agent documentation for setup, architecture and safety.

## [0.1.0] - 2026-12-27

### Added

- Local-only Foundry VTT development helper and command-line tool for inspecting
  and controlling an already-running development client without repeating the
  browser join flow.
- Commands to list connected clients, execute scripts in a chosen client,
  run runtime tests, and reload a client.
- On-demand runtime test runner supporting all Sieg5e suites or selected suites:
  actor, ruler, system features and personal modules. Running without suite
  names executes everything, including infrastructure checks.
- Test results include failure details and an environment summary (Foundry,
  system and module versions, world, user and active modules). The command exits
  with a failure status when any assertion fails.
- Sign-in using a Foundry password or an existing browser session, with optional
  client selection by name or identifier and an option to wait for a client to
  reconnect.
- Automated checks for command-line helpers and client communication.

### Security

- The module refuses to activate outside localhost or private/local networks.
- Commands are accepted only when sent by a GM or Assistant GM and addressed to
  the receiving client.
- Intended for local development only; never enable it in a production world or
  ship it with the system.
