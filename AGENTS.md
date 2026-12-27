# Dev Bridge - Agent Guide

## Project Type
Local-only Foundry VTT development module plus Node CLI, checked out as the
`personal_modules/DevBridge` git submodule of the Sieg5e system. It executes
commands and the system runtime test suite in an already-running Foundry client.

- Target platform: FoundryVTT 10.303+; the module has no hard system
  dependency. `test` assumes the active system exposes `tests/tests.mjs` and
  the suite paths listed in `SUITE_RUNNERS`.

## Safety
- Never enable or ship this module in a production world or release package.
- The client half refuses to register on non-loopback/non-private hosts and
  accepts commands only from GM/Assistant GM senders.
- Keep the CLI socket protocol aligned between `dev-bridge.mjs` and `cli.mjs`.
- The module does not create a browser client; a live Foundry client with the
  module enabled is required to answer requests.

## Key Commands

```bash
npm ci                  # install socket.io-client and dev tooling
npm test                # Node unit tests (node --test test/*.test.mjs)
make test               # same unit tests through Makefile
make check              # Makefile check target (runs tests)
make install            # copy module.json + dev-bridge.mjs to Foundry modules dir

# From the repository root after installing/enabling the module:
make test                               # all suites; uses GM credentials from PrivateRules.mak
make test SUITES="actor ruler"          # selected suites
npm test                                # direct CLI invocation
npm test -- actor ruler                 # selected suites without Make
npm run test:manual -- --mode suite
npm run test:manual -- --mode harness
```

CLI usage is `node cli.mjs [options] <command> [args]`:

```bash
node cli.mjs clients
node cli.mjs eval '({ user: game.user.name })'
node cli.mjs eval --file /tmp/check.js
node cli.mjs test [suite ...]
node cli.mjs reload
```

Common options: `--client <id|user>`, `--wait <seconds>`, `--timeout <seconds>`,
`--session <cookie>`, `--url`, `--user`, `--user-id`, `--password`, `--world`,
`--data-dir`, `--json`, `--verbose`. In the root `manual-smoke.mjs`, `--session`
is the browser automation session name and `--bridge-session` is the Foundry
cookie forwarded here.

## Architecture

### Client module (`dev-bridge.mjs`)
- Registers a `ready` hook, checks `isLocalHost(location.hostname)`, then listens
  on `game.socket` for `module.dev-bridge`.
- Generates a per-page `clientId` and responds to `ping` with client info
  (`userId`, `userName`, `isGM`, `ready`, scene, system, world, URL).
- Rejects commands whose `target` is another client and commands from non-GM
  senders.
- Handles:
  - `ping` — discovery/client metadata
  - `eval` — evaluates a string with Foundry globals in scope via `AsyncFunction`
  - `tests` — imports the system tests and runs either `runAllTests()` or a
    selected suite runner, then collects failures and environment metadata
  - `reload` — acknowledges, then reloads the page
- `SUITE_RUNNERS` maps suite names to test files and exported runners:
  `actor`, `ruler`, `system-features`, `personal-modules`.
- `serializeValue()` converts arbitrary results/errors to socket-safe JSON with
  depth/key limits and cycle handling.

### CLI (`cli.mjs`)
- `parseArgs()` handles options before/after the command.
- Authentication: `resolveUserId()` reads the world's `users.db`; `login()` posts
  to `/join`; `connectSocket()` opens Socket.IO using the `session` cookie.
- `createBridgeClient()` discovers clients with `ping` and sends targeted requests
  filtered by request id and client id.
- `selectClient()` prefers a unique ready GM when no `--client` is given and
  rejects ambiguous matches.
- `test` output prints failure blocks plus `formatTestEnvironment()`; exits `1`
  on failures or errors. `--json` prints the full result payload.

### Foundry transport
- `module.json` declares `"socket": true`, enabling the
  `module.dev-bridge` namespace on Foundry's socket relay.
- Request: `{ id, type: "ping"|"eval"|"tests"|"reload", target?, code?, suites? }`
- Response: `{ id, type: "response", ok, result?|error?, client: {...} }`

## Tests
- Unit tests live in `test/` (`helpers.test.mjs`, `module.test.mjs`) and stub
  Foundry globals/`game.socket`; run with `npm test` from this directory.
- Runtime tests run inside Foundry against the base system's `tests/` directory;
  suite names and result aggregation must stay in sync with `tests/tests.mjs`.

## Related Documentation
- `README.md` — setup, CLI examples, protocol and limitations.
- `CHANGELOG.md` — user-facing release notes.
- Root `TESTS.md` and `AGENTS.md` — runtime test suite and system workflow.
