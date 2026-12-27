#!/usr/bin/env node
/**
 * Dev Bridge CLI.
 *
 * Logs into the local Foundry server over HTTP, opens an authenticated socket connection, and
 * exchanges commands with connected clients running the Dev Bridge module (`module.dev-bridge`).
 *
 * The CLI still requires at least one live Foundry client with the module enabled. It does not
 * launch or log in a browser client.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { pathToFileURL } from "node:url";
import { io } from "socket.io-client";

const MODULE_ID = "dev-bridge";
const SOCKET_EVENT = `module.${MODULE_ID}`;
const DEFAULT_URL = process.env.FOUNDRY_URL ?? "http://localhost:30000";
const DEFAULT_USER = process.env.FOUNDRY_GM_USER ?? process.env.FOUNDRY_USER ?? "Gamemaster";
const DEFAULT_DATA_DIR = process.env.FOUNDRY_DATA_DIR
  ?? path.join(os.homedir(), ".local", "share", "FoundryVTT", "Data");
const DEFAULT_WORLD = process.env.FOUNDRY_WORLD ?? "development";
const SUITE_NAMES = ["actor", "ruler", "system-features", "personal-modules"];
const DEFAULT_DISCOVERY_MS = 2000;
const DEFAULT_TIMEOUTS = {
  clients: 2000,
  eval: 30000,
  tests: 300000,
  reload: 10000
};

/* -------------------------------------------- */
/*  Argument parsing                            */
/* -------------------------------------------- */

/**
 * Parse CLI arguments.
 * @param {string[]} argv Raw process arguments (without node and script path).
 * @returns {{command: string, positionals: string[], options: object}}
 */
export function parseArgs(argv) {
  let command = null;
  const positionals = [];
  const options = {};
  const booleanOptions = new Set(["json", "help", "verbose", "h", "?"]);

  for ( let i = 0; i < argv.length; i++ ) {
    const arg = argv[i];
    if ( arg === "--" ) {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if ( !arg.startsWith("--") ) {
      if ( command === null ) command = arg;
      else positionals.push(arg);
      continue;
    }

    const eqIndex = arg.indexOf("=");
    const key = eqIndex === -1 ? arg.slice(2) : arg.slice(2, eqIndex);
    if ( booleanOptions.has(key) ) {
      options[key] = true;
      continue;
    }
    if ( eqIndex !== -1 ) {
      options[key] = arg.slice(eqIndex + 1);
      continue;
    }
    const next = argv[i + 1];
    if ( (next === undefined) || next.startsWith("--") ) options[key] = true;
    else {
      options[key] = next;
      i++;
    }
  }

  if ( options.h || options["?"] ) options.help = true;
  return { command: command ?? "help", positionals, options };
}

/* -------------------------------------------- */
/*  Inputs and authentication                   */
/* -------------------------------------------- */

/**
 * Resolve a Foundry user id by name from the local world's users.db.
 * @param {object} options CLI options.
 * @returns {string} The user id.
 */
export function resolveUserId(options = {}) {
  if ( options["user-id"] ) return String(options["user-id"]);

  const userName = String(options.user ?? DEFAULT_USER);
  const dataDir = String(options["data-dir"] ?? DEFAULT_DATA_DIR);
  const world = String(options.world ?? DEFAULT_WORLD);
  const usersFile = path.join(dataDir, "worlds", world, "data", "users.db");
  if ( !fs.existsSync(usersFile) ) {
    throw new Error(`Users database not found at ${usersFile}. Pass --user-id or check --data-dir/--world.`);
  }

  const lines = fs.readFileSync(usersFile, "utf8").split(/\r?\n/).filter(Boolean);
  for ( const line of lines ) {
    try {
      const user = JSON.parse(line);
      if ( user.name === userName ) return user._id;
    } catch(err) {
      // Ignore malformed NeDB lines.
    }
  }
  throw new Error(`Foundry user "${userName}" was not found in ${usersFile}. `
    + "Pass --user-id or use --user with an existing account.");
}

/**
 * Obtain the password from CLI options or environment.
 * @param {object} options CLI options.
 * @returns {string} The password.
 */
export function resolvePassword(options = {}) {
  if ( options.password !== undefined ) return String(options.password);
  if ( process.env.FOUNDRY_GM_PASSWORD !== undefined ) return process.env.FOUNDRY_GM_PASSWORD;
  if ( process.env.FOUNDRY_PASSWORD !== undefined ) return process.env.FOUNDRY_PASSWORD;
  throw new Error("A Foundry password is required for the CLI socket session. "
    + "Set FOUNDRY_GM_PASSWORD or FOUNDRY_PASSWORD, or pass --password "
    + "(use single quotes if it contains shell characters).");
}

/**
 * Extract the Foundry session cookie from a Set-Cookie header value.
 * @param {string[]} cookies Set-Cookie header values.
 * @returns {string|null} The session id.
 */
export function extractSessionCookie(cookies) {
  for ( const header of cookies ) {
    for ( const part of String(header).split(";") ) {
      const match = /^\s*session=([^;]+)\s*$/.exec(part);
      if ( match ) return decodeURIComponent(match[1]);
    }
  }
  return null;
}

/**
 * Log into the Foundry world and return the server session id.
 * @param {object} config Login configuration.
 * @param {string} config.url Foundry base URL.
 * @param {string} config.userId Foundry user id.
 * @param {string} config.password Foundry user password.
 * @returns {Promise<string>} Session id.
 */
export async function login({ url, userId, password }) {
  const baseUrl = String(url).replace(/\/+$/, "");
  const joinUrl = `${baseUrl}/join`;
  let response;
  try {
    response = await fetch(joinUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "join", userid: userId, password })
    });
  } catch(err) {
    throw new Error(`Could not reach Foundry at ${joinUrl}: ${err.message}`);
  }

  const text = await response.text();
  if ( !response.ok ) {
    throw new Error(`Foundry join failed (${response.status}): ${text || response.statusText}`);
  }

  let data;
  try {
    data = JSON.parse(text);
  } catch(err) {
    throw new Error(`Foundry join returned an unexpected response: ${text.slice(0, 200)}`);
  }
  if ( data.status !== "success" ) {
    throw new Error(`Foundry join failed: ${data.message ?? data.error ?? text}`);
  }

  const cookies = response.headers.getSetCookie?.()
    ?? [response.headers.get("set-cookie")].filter(Boolean);
  const session = extractSessionCookie(cookies);
  if ( !session ) {
    throw new Error("Foundry join succeeded but no session cookie was returned.");
  }
  return session;
}

/* -------------------------------------------- */
/*  Socket transport                            */
/* -------------------------------------------- */

/**
 * Open an authenticated Foundry socket.io connection.
 * @param {object} config Socket configuration.
 * @param {string} config.url Foundry base URL.
 * @param {string} config.session Server session id.
 * @returns {Promise<import("socket.io-client").Socket>}
 */
export function connectSocket({ url, session }) {
  const baseUrl = String(url).replace(/\/+$/, "");
  return new Promise((resolve, reject) => {
    const socket = io(baseUrl, {
      path: "/socket.io",
      transports: ["websocket"],
      upgrade: false,
      reconnection: false,
      timeout: 10000,
      query: { session }
    });
    const timer = setTimeout(() => {
      cleanup();
      socket.close();
      reject(new Error("Timed out waiting for the Foundry socket session."));
    }, 10000);

    const fail = err => {
      cleanup();
      socket.close();
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const cleanup = () => {
      clearTimeout(timer);
      socket.off("session", onSession);
      socket.off("connect_error", onConnectError);
    };
    const onSession = data => {
      if ( !data?.sessionId ) return fail(new Error("Foundry rejected the session (not logged in)."));
      if ( !data.userId ) return fail(new Error("The Foundry session is not joined to the active world."));
      cleanup();
      resolve(socket);
    };
    const onConnectError = err => fail(new Error(`Socket connection failed: ${err.message}`));

    socket.once("session", onSession);
    socket.once("connect_error", onConnectError);
  });
}

/**
 * Create a request helper bound to an authenticated socket.
 * @param {import("socket.io-client").Socket} socket Connected Foundry socket.
 * @returns {object} Bridge client helper.
 */
export function createBridgeClient(socket) {
  let sequence = 0;
  const nextId = () => `${process.pid}-${++sequence}-${crypto.randomUUID()}`;

  const discoverClients = (waitMs = DEFAULT_DISCOVERY_MS) => new Promise(resolve => {
    const id = nextId();
    const clients = new Map();
    const handler = message => {
      if ( (message?.type !== "response") || (message.id !== id) || !message.ok ) return;
      const info = message.result;
      if ( info?.clientId ) clients.set(info.clientId, info);
    };
    socket.on(SOCKET_EVENT, handler);
    socket.emit(SOCKET_EVENT, { id, type: "ping" });
    setTimeout(() => {
      socket.off(SOCKET_EVENT, handler);
      resolve(Array.from(clients.values()).sort((a, b) => a.clientId.localeCompare(b.clientId)));
    }, waitMs);
  });

  const request = (command, timeoutMs) => new Promise((resolve, reject) => {
    const id = nextId();
    let settled = false;
    const timer = setTimeout(() => {
      finish();
      reject(new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for a response `
        + `from client ${command.target}. Is the target client still connected and the world ready?`));
    }, timeoutMs);

    const finish = () => {
      if ( settled ) return;
      settled = true;
      clearTimeout(timer);
      socket.off(SOCKET_EVENT, handler);
    };
    const handler = message => {
      if ( (message?.type !== "response") || (message.id !== id) ) return;
      if ( message.client?.clientId && (message.client.clientId !== command.target) ) return;
      finish();
      if ( message.ok ) resolve(message);
      else {
        const error = new Error(message.error?.message ?? "Remote command failed.");
        error.remoteStack = message.error?.stack ?? null;
        error.client = message.client;
        reject(error);
      }
    };

    socket.on(SOCKET_EVENT, handler);
    socket.emit(SOCKET_EVENT, { id, ...command });
  });

  return { discoverClients, request };
}

/**
 * Wait for a matching client, optionally retrying for a little while.
 * @param {object} bridge Bridge client helper.
 * @param {string|undefined} selector Client id prefix, exact id or user name.
 * @param {object} [options]
 * @param {number} [options.waitMs=0] Time to wait for a client to appear.
 * @returns {Promise<object>} Selected client info.
 */
export async function resolveClient(bridge, selector, { waitMs = 0 } = {}) {
  const deadline = Date.now() + waitMs;
  let lastClients = [];
  while ( true ) {
    const remaining = Math.max(0, deadline - Date.now());
    const scanMs = waitMs > 0 ? Math.min(DEFAULT_DISCOVERY_MS, Math.max(500, remaining)) : DEFAULT_DISCOVERY_MS;
    lastClients = await bridge.discoverClients(scanMs);
    try {
      return selectClient(lastClients, selector);
    } catch(err) {
      if ( Date.now() >= deadline ) throw err;
      await sleep(300);
    }
  }
}

/**
 * Choose one client from a discovered list.
 * @param {object[]} clients Discovered clients.
 * @param {string|undefined} selector Optional id prefix or user name.
 * @returns {object} The selected client.
 */
export function selectClient(clients, selector) {
  const list = formatClients(clients);
  if ( selector ) {
    const value = String(selector);
    const matches = clients.filter(client =>
      (client.clientId === value)
      || (client.userName === value)
      || (client.userId === value)
      || client.clientId.startsWith(value)
    );
    if ( !matches.length ) {
      throw new Error(`No connected dev-bridge client matches "${value}". `
        + `Connected clients: ${list}`);
    }
    if ( matches.length > 1 ) {
      throw new Error(`Multiple dev-bridge clients match "${value}": ${formatClients(matches)}. `
        + "Use the full clientId.");
    }
    return matches[0];
  }

  if ( !clients.length ) {
    throw new Error("No Foundry client is connected to the dev bridge. Open the world in a browser "
      + "with the Dev Bridge module enabled, and wait for the world to be ready.");
  }

  const readyClients = clients.filter(client => client.ready);
  const pool = readyClients.length ? readyClients : clients;
  if ( pool.length === 1 ) return pool[0];

  const gms = pool.filter(client => client.isGM);
  if ( gms.length === 1 ) return gms[0];

  throw new Error(`Multiple dev-bridge clients are connected (${formatClients(pool)}). `
    + "Pass --client <clientId|userName> to choose one.");
}

/* -------------------------------------------- */
/*  Formatting and helpers                      */
/* -------------------------------------------- */

/**
 * Render clients as a compact human-readable table.
 * @param {object[]} clients Discovered clients.
 * @returns {string}
 */
export function formatClients(clients) {
  if ( !clients.length ) return "(none)";
  return clients.map(client => {
    const flags = [client.isGM ? "GM" : "player", client.ready ? "ready" : "not-ready"].join(",");
    return `${client.clientId.slice(0, 8)} ${client.userName ?? "?"} [${flags}] `
      + `scene=${client.sceneName ?? "none"} system=${client.systemId ?? "?"}@${client.systemVersion ?? "?"}`;
  }).join("; ");
}

/**
 * Print clients in a column-aligned table.
 * @param {object[]} clients Discovered clients.
 */
function printClients(clients) {
  if ( !clients.length ) {
    process.stdout.write("No dev-bridge clients connected.\n");
    return;
  }
  const rows = clients.map(client => ({
    clientId: client.clientId,
    user: client.userName ?? "?",
    gm: client.isGM ? "yes" : "no",
    ready: client.ready ? "yes" : "no",
    scene: client.sceneName ?? "-",
    system: `${client.systemId ?? "?"}@${client.systemVersion ?? "?"}`,
    url: client.url ?? ""
  }));
  const columns = ["clientId", "user", "gm", "ready", "scene", "system", "url"];
  const widths = columns.map(column =>
    Math.max(column.length, ...rows.map(row => String(row[column]).length))
  );
  const line = row => columns.map((column, i) => String(row[column]).padEnd(widths[i])).join("  ");
  process.stdout.write(`${line(Object.fromEntries(columns.map(column => [column, column.toUpperCase()])))}\n`);
  for ( const row of rows ) process.stdout.write(`${line(row)}\n`);
}

/**
 * Sleep for a number of milliseconds.
 * @param {number} ms Milliseconds.
 * @returns {Promise<void>}
 */
function sleep(ms) {
  return new Promise(resolve => { setTimeout(resolve, ms); });
}

/**
 * Format the test environment summary for failure output.
 * @param {object} environment Environment summary from DevBridge.
 * @returns {string}
 */
export function formatTestEnvironment(environment) {
  if ( !environment ) return "";
  const lines = [
    "Test environment",
    "================",
    `Time: ${environment.time}`,
    `Foundry: ${environment.foundry}`,
    `System: ${environment.system}`,
    `World: ${environment.world}`,
    `User: ${environment.user}`,
    `Active modules: ${environment.modules?.length ? environment.modules.join(", ") : "none"}`
  ];
  return lines.join("\n");
}

/**
 * Parse a timeout option in seconds.
 * @param {*} value Option value.
 * @param {number} fallbackMs Default timeout.
 * @returns {number} Timeout in milliseconds.
 */
function parseTimeout(value, fallbackMs) {
  if ( value === undefined ) return fallbackMs;
  const seconds = Number(value);
  if ( !Number.isFinite(seconds) || (seconds <= 0) ) throw new Error("--timeout must be a positive number of seconds.");
  return seconds * 1000;
}

/**
 * Print usage information.
 */
function printHelp() {
  process.stdout.write(`Dev Bridge CLI

Usage:
  node cli.mjs [options] <command> [args]

Commands:
  clients                 List connected clients running the Dev Bridge module.
  eval <code>             Evaluate JavaScript in the selected client. Use --file to read a file.
  test [suite ...]        Run the runtime test suite (or selected suites) and report failures.
  reload                  Reload the selected client (used after deploying JS changes).

Available test suites:
  ${SUITE_NAMES.join(", ")} (omit to run everything, including infrastructure)

Options:
  --client <id|user>      Target a client by clientId, unique prefix, userId or userName.
  --wait <seconds>        Wait up to this long for a matching client before failing.
  --timeout <seconds>     Command response timeout (defaults: eval 30s, test 300s, reload 10s).
  --file <path>           Read eval code from a file instead of the positional argument.
  --json                  Print raw JSON output where applicable.
  --verbose               Print extra details (e.g. full test results).
  --url <url>             Foundry base URL (default: ${DEFAULT_URL}).
  --user <name>           Foundry user for the CLI session (default: ${DEFAULT_USER}).
  --user-id <id>          Foundry user id (alternative to looking up --user in users.db).
  --world <id>            World directory used to find users.db (default: ${DEFAULT_WORLD}).
  --data-dir <path>       Foundry Data directory (default: ${DEFAULT_DATA_DIR}).
  --password <pw>         Foundry password (or set FOUNDRY_GM_PASSWORD / FOUNDRY_PASSWORD).
  --session <id>          Reuse an existing Foundry session id (the "session" cookie value)
                          instead of logging in with --user/--password.
  --help                  Show this help.

Environment:
  FOUNDRY_URL, FOUNDRY_GM_USER (or FOUNDRY_USER), FOUNDRY_GM_PASSWORD (or FOUNDRY_PASSWORD),
  FOUNDRY_DATA_DIR, FOUNDRY_WORLD
`);
}

/* -------------------------------------------- */
/*  Entry point                                 */
/* -------------------------------------------- */

/**
 * Open an authenticated bridge session.
 * @param {object} options Parsed CLI options.
 * @returns {Promise<{socket: import("socket.io-client").Socket, bridge: object}>}
 */
async function openBridge(options) {
  const url = String(options.url ?? DEFAULT_URL);
  let session;
  if ( options.session !== undefined ) {
    session = String(options.session).replace(/^session=/i, "").trim();
    if ( !session ) throw new Error("--session requires a Foundry session cookie value.");
  }
  else {
    const userId = resolveUserId(options);
    const password = resolvePassword(options);
    session = await login({ url, userId, password });
  }
  const socket = await connectSocket({ url, session });
  return { socket, bridge: createBridgeClient(socket) };
}

/**
 * Run the CLI command.
 * @param {string[]} argv Raw arguments.
 * @returns {Promise<number>} Exit code.
 */
export async function main(argv = process.argv.slice(2)) {
  const { command, positionals, options } = parseArgs(argv);
  if ( options.help ) {
    printHelp();
    return 0;
  }
  if ( command === "help" ) {
    printHelp();
    return 0;
  }
  if ( !["clients", "eval", "test", "reload"].includes(command) ) {
    process.stderr.write(`Unknown command "${command}".\n\n`);
    printHelp();
    return 1;
  }

  let opened;
  try {
    opened = await openBridge(options);
    const { socket, bridge } = opened;
    const waitMs = options.wait !== undefined ? parseTimeout(options.wait, 0) : 0;
    const selector = options.client ? String(options.client) : undefined;

    if ( command === "clients" ) {
      const timeout = parseTimeout(options.timeout, DEFAULT_TIMEOUTS.clients);
      const clients = await bridge.discoverClients(timeout);
      if ( options.json ) process.stdout.write(`${JSON.stringify(clients, null, 2)}\n`);
      else printClients(clients);
      return 0;
    }

    const client = await resolveClient(bridge, selector, { waitMs });

    if ( command === "eval" ) {
      let code;
      if ( options.file ) code = fs.readFileSync(String(options.file), "utf8");
      else if ( positionals.length ) code = positionals.join(" ");
      else throw new Error("eval requires code or --file <path>.");
      const timeout = parseTimeout(options.timeout, DEFAULT_TIMEOUTS.eval);
      const response = await bridge.request({ type: "eval", target: client.clientId, code }, timeout);
      const result = response.result;
      if ( options.json ) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      else if ( typeof result === "string" ) process.stdout.write(`${result}\n`);
      else if ( result === undefined ) process.stdout.write("undefined\n");
      else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return 0;
    }

    if ( command === "test" ) {
      const suites = positionals.filter(arg => !arg.startsWith("-"));
      const timeout = parseTimeout(options.timeout, DEFAULT_TIMEOUTS.tests);
      const response = await bridge.request({ type: "tests", target: client.clientId, suites }, timeout);
      const result = response.result;
      if ( options.json ) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      }
      else {
        if ( result.failureText ) {
          const environment = formatTestEnvironment(result.environment);
          if ( environment ) process.stdout.write(`${environment}\n\n`);
          process.stdout.write(`${result.failureText}\n`);
        }
        if ( result.failures?.length ) {
          process.stdout.write(`Total failures: ${result.failures.length}\n`);
        }
        else {
          process.stdout.write(`All tests passed (${result.suites?.join(", ") ?? "all suites"}).\n`);
        }
        if ( options.verbose ) {
          const environment = formatTestEnvironment(result.environment);
          if ( environment ) process.stdout.write(`${environment}\n\n`);
          process.stdout.write(`${JSON.stringify(result.results, null, 2)}\n`);
        }
      }
      return result.failures?.length ? 1 : 0;
    }

    if ( command === "reload" ) {
      const timeout = parseTimeout(options.timeout, DEFAULT_TIMEOUTS.reload);
      await bridge.request({ type: "reload", target: client.clientId }, timeout);
      if ( options.json ) {
        process.stdout.write(`${JSON.stringify({ client, reloaded: true }, null, 2)}\n`);
      }
      else {
        process.stdout.write(`Reload requested on ${client.userName ?? "?"} `
          + `(${client.clientId.slice(0, 8)}, ${client.sceneName ?? "no scene"}).\n`);
      }
      return 0;
    }
  } catch(err) {
    process.stderr.write(`Error: ${err?.message ?? err}\n`);
    if ( err?.remoteStack ) process.stderr.write(`${err.remoteStack}\n`);
    return 1;
  } finally {
    opened?.socket?.close();
  }
  return 1;
}

if ( process.argv[1] && (import.meta.url === pathToFileURL(process.argv[1]).href) ) {
  main().then(code => { process.exitCode = code; }).catch(err => {
    process.stderr.write(`${err?.stack ?? err}\n`);
    process.exitCode = 1;
  });
}
