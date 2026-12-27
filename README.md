# Dev Bridge

A local-only Foundry VTT module plus Node CLI for executing commands and running the D&D 5e system's runtime test suite in an already-running client without driving the join page with `agent_browser` every time.

Requires Foundry VTT 10.303+. Client discovery, evaluation and reloading work with any active system; the `test` command additionally requires the active system to provide the expected `tests/tests.mjs` entry point and suite layout.

> **Local development only.** The module exposes arbitrary JavaScript execution in a browser client. It refuses to activate on non-loopback hosts and should never be enabled in a production world or shipped with the system.

## How it works

- `dev-bridge.mjs` runs inside the Foundry client. On `ready` it listens for `module.dev-bridge` socket messages when loaded from localhost or a private/local network host (`localhost`, `127/8`, `::1`, `.local`, `10/8`, `172.16/12`, `192.168/16`, `169.254/16`).
- The CLI logs into the local Foundry server over HTTP (`POST /join`), opens a Socket.IO connection with that session, discovers connected bridge clients, and sends commands to one target client.
- Sending a command broadcast to a single client; the client evaluates/executes it and replies over the same Foundry socket relay.
- Commands are only accepted from a sender whose Foundry user is a GM/Assistant GM.

### Important limitation

The module does **not** create a browser client. At least one live Foundry client (normally a GM/Assistant GM browser window or tab) must be open with the module enabled. The Foundry server has no server-side module runtime, and the test suite requires client state (`canvas`, `game`, `ui`, hooks). The system no longer auto-runs tests on `TestRunner` login; tests are only started by an explicit CLI request.

The CLI itself handles login automatically using credentials, so it does not require an interactive browser login. If the Foundry server restarts, its in-memory sessions are invalidated and the browser client must log in again; the CLI can then reconnect to that client.

## Setup

1. Install the module (or run the root `make install`, which builds the system and deploys all personal modules):

   ```bash
   cd personal_modules/DevBridge
   npm ci
   make install
   ```

   The module is copied to `~/.local/share/FoundryVTT/Data/modules/dev-bridge`. The system's root `make test` and `npm test` invoke this CLI's `test` command against a connected client.

2. Start Foundry, open the **development** world, and enable **Dev Bridge** once in **Manage Modules**. Reload the client.

3. Tell the CLI how to authenticate. Prefer the environment variable so the password is not in shell history:

   ```bash
   export FOUNDRY_GM_PASSWORD='your-foundry-password'
   # Optional overrides:
   # export FOUNDRY_URL=http://localhost:30000
   # export FOUNDRY_GM_USER=Gamemaster
   # export FOUNDRY_DATA_DIR=~/.local/share/FoundryVTT/Data
   # export FOUNDRY_WORLD=development
   ```

   `FOUNDRY_USER` and `FOUNDRY_PASSWORD` are also accepted for backwards compatibility.

   The CLI looks up the user id for `FOUNDRY_GM_USER`/`FOUNDRY_USER` in the world's `users.db`. Use `--user-id <id>` to skip the lookup, or `--password` instead of the environment variable.

   Alternatively, reuse an existing logged-in browser session with `--session <cookie-value>` (for example the `session` cookie from the local Foundry browser profile). This skips the HTTP login entirely; `--user`/`--password` are then not required.

   When running tests through the system's root `make test` target, set `FOUNDRY_GM_USER` and `FOUNDRY_GM_PASSWORD` (plus `FOUNDRY_PLAYER_USER` and `FOUNDRY_PLAYER_PASSWORD` for socket checks) in the ignored `PrivateRules.mak` file. That file exports those variables to the Make environment, and the CLI accepts `FOUNDRY_GM_USER`/`FOUNDRY_GM_PASSWORD` as aliases for `FOUNDRY_USER`/`FOUNDRY_PASSWORD`.

## Commands

Run from `personal_modules/DevBridge`:

```bash
# Discover clients connected to the bridge
node cli.mjs clients

# Evaluate JavaScript in the selected client (Foundry globals are in scope)
node cli.mjs eval '({ user: game.user.name, actors: game.actors.size })'

# Read JS from a file
node cli.mjs eval --file /tmp/check.js

# Run all runtime tests
node cli.mjs test

# Run selected suites
node cli.mjs test actor ruler
node cli.mjs test system-features

# Target a specific client/user when several are connected
node cli.mjs --client Player1 eval 'game.user.name'
node cli.mjs --client TestRunner test

# Wait up to 10s for a client to reconnect after a reload, then run tests
node cli.mjs --wait 10 test

# Reuse an existing logged-in session instead of logging in with a password
node cli.mjs --session '<session-cookie-value>' clients

# Reload a client after deploying JavaScript changes
node cli.mjs reload

# Machine-readable output and verbose test results
node cli.mjs clients --json
node cli.mjs eval --json 'game.combat?.round ?? null'
node cli.mjs test --json
node cli.mjs test --verbose
```

From the system repository root, use `make test` (or `make test SUITES="actor ruler"`), `npm test`, or `npm test -- actor ruler`.

If only one client is connected, or one GM client is available, `--client` can be omitted. With multiple eligible GM clients, target one with `--client <clientId|userName>`.

### Test suites

`actor`, `ruler`, `system-features`, and `personal-modules`. Omitting suite names runs `runAllTests()` from `tests/tests.mjs` (which also includes the infrastructure self-tests).

The CLI exits with status `1` when any assertion fails. Failure output includes expected/actual values and the test environment (Foundry/system versions, world, user, and active modules); `--verbose` also prints the full result tree.

### Multi-client checks

The module can be installed in player clients too. The CLI authenticates as a GM user and can target a player client by user name:

```bash
node cli.mjs --client Player1 eval 'game.user.name'
```

This requires a second logged-in browser/client for `Player1`; the module cannot create or log in clients. Use `manual-smoke.mjs --mode sockets` (or two persistent browser profiles) for real two-client socket tests.

## Protocol

All messages are sent on `module.dev-bridge` (Foundry's module socket relay, enabled by `"socket": true` in `module.json`):

- Request: `{ id, type: "ping" | "eval" | "tests" | "reload", target?, code?, suites? }`
- Response: `{ id, type: "response", ok, result? | error?, client: {...} }`

The client includes `clientId` (per page load), `userId`, `userName`, `isGM`, `ready`, scene, system, and world information. The CLI filters responses by request id and `clientId`.

## Files

| File | Purpose |
|------|---------|
| `module.json` | Foundry v10 module manifest (`socket: true`) |
| `dev-bridge.mjs` | Client-side bridge: eval, test runner, reload, ping |
| `cli.mjs` | Node CLI: login, socket transport, client selection, output |
| `Makefile` | `make install` copies module files to the local Foundry modules directory; `make test`/`make check` run unit tests |
| `test/` | Node unit tests for CLI helpers, serialization, and module handling |
| `CHANGELOG.md` | Release history |
| `AGENTS.md` | Agent/developer architecture and safety notes |

The module is exposed as the `personal_modules/DevBridge` git submodule of the
Sieg5e system. Root `npm run test:manual -- --mode suite|harness` delegates to
this CLI; the root script's `--bridge-session <cookie>` option maps to this CLI's
`--session <cookie>` option, while root `--session` remains the browser session
name for `visual`/`sockets` modes.
