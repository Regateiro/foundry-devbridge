/* Dev Bridge
 *
 * Local-only development helper module. It exposes a `module.dev-bridge` socket channel that a
 * local CLI can use to evaluate snippets, run the system's runtime test suites and reload a
 * connected client.
 *
 * This module intentionally does nothing on non-loopback hosts and never ships with the system.
 */

const MODULE_ID = "dev-bridge";
const SOCKET_EVENT = `module.${MODULE_ID}`;
const MAX_SERIALIZE_DEPTH = 12;
const MAX_SERIALIZE_KEYS = 200;

/** Stable per-page identifier used to target commands at one browser tab. */
const clientId = globalThis.crypto?.randomUUID?.()
  ?? `dev-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;

/** Map of CLI suite names to test module files and exported runners. */
const SUITE_RUNNERS = {
  actor: { path: "tests/actor/tests.mjs", exportName: "runActorTests", resultKey: "actor" },
  ruler: { path: "tests/ruler/tests.mjs", exportName: "runRulerElevationTests", resultKey: "ruler" },
  "system-features": {
    path: "tests/system-features/tests.mjs",
    exportName: "runSystemFeatureTests",
    resultKey: "system-features"
  },
  "personal-modules": {
    path: "tests/personal-modules/tests.mjs",
    exportName: "runPersonalModuleTests",
    resultKey: "personal-modules"
  }
};

/**
 * Convert an arbitrary value into a JSON-safe value suitable for sending over a socket.
 * @param {*} value The value to convert.
 * @param {WeakSet<object>} [seen] Objects already visited on the current path.
 * @param {number} [depth] Current recursion depth.
 * @returns {*} A JSON-safe representation.
 */
export function serializeValue(value, seen = new WeakSet(), depth = 0) {
  if ( value === null ) return null;

  const type = typeof value;
  if ( type === "undefined" ) return undefined;
  if ( type === "string" || type === "boolean" ) return value;
  if ( type === "number" ) return Number.isFinite(value) ? value : String(value);
  if ( type === "bigint" ) return value.toString();
  if ( type === "function" ) return `[Function ${value.name || "anonymous"}]`;
  if ( type === "symbol" ) return String(value);

  if ( value instanceof Error ) {
    return { name: value.name, message: value.message, stack: value.stack };
  }
  if ( value instanceof Date ) return value.toISOString();

  if ( depth >= MAX_SERIALIZE_DEPTH ) return "[Max Depth]";
  if ( seen.has(value) ) return "[Circular]";

  seen.add(value);
  try {
    if ( Array.isArray(value) ) {
      return value.map(entry => serializeValue(entry, seen, depth + 1));
    }
    if ( value instanceof Map ) {
      return Object.fromEntries(Array.from(value, ([key, entry]) => [
        String(key),
        serializeValue(entry, seen, depth + 1)
      ]));
    }
    if ( value instanceof Set ) {
      return Array.from(value, entry => serializeValue(entry, seen, depth + 1));
    }
    if ( (typeof Node !== "undefined") && (value instanceof Node) ) {
      return `[DOM ${value.nodeName}]`;
    }
    if ( typeof value.toJSON === "function" ) {
      try {
        return serializeValue(value.toJSON(), seen, depth + 1);
      } catch(err) {
        // Fall through to plain property serialization.
      }
    }

    const entries = Object.entries(value);
    const result = {};
    for ( const [key, entry] of entries.slice(0, MAX_SERIALIZE_KEYS) ) {
      try {
        result[key] = serializeValue(entry, seen, depth + 1);
      } catch(err) {
        result[key] = "[Throws]";
      }
    }
    if ( entries.length > MAX_SERIALIZE_KEYS ) {
      result.__truncatedKeys = entries.length - MAX_SERIALIZE_KEYS;
    }
    return result;
  } catch(err) {
    return "[Unserializable]";
  } finally {
    seen.delete(value);
  }
}

/**
 * Check whether a hostname is loopback or a private/local network address.
 * @param {string} hostname Hostname from location.hostname.
 * @returns {boolean}
 */
export function isLocalHost(hostname) {
  if ( !hostname ) return false;
  const host = String(hostname).toLowerCase().replace(/^\[|\]$/g, "");
  if ( host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") ) return true;
  if ( host === "::1" ) return true;
  if ( /^127(?:\.\d{1,3}){3}$/.test(host) ) return true;
  if ( /^10(?:\.\d{1,3}){3}$/.test(host) ) return true;
  if ( /^192\.168(?:\.\d{1,3}){2}$/.test(host) ) return true;
  if ( /^172\.(?:1[6-9]|2\d|3[01])(?:\.\d{1,3}){2}$/.test(host) ) return true;
  if ( /^169\.254(?:\.\d{1,3}){2}$/.test(host) ) return true;
  return false;
}

/**
 * Gather descriptive information about this client for ping responses.
 * @returns {object}
 */
function getClientInfo() {
  return {
    clientId,
    userId: game.user?.id ?? null,
    userName: game.user?.name ?? null,
    isGM: Boolean(game.user?.isGM),
    ready: Boolean(game.ready),
    sceneId: canvas?.scene?.id ?? null,
    sceneName: canvas?.scene?.name ?? null,
    systemId: game.system?.id ?? null,
    systemVersion: game.system?.version ?? null,
    worldTitle: game.world?.title ?? null,
    url: location.href
  };
}

/**
 * Build and run an async snippet with Foundry globals in scope.
 * @param {string} code JavaScript source to execute.
 * @returns {Promise<*>} The snippet's return value.
 */
async function evaluateCode(code) {
  const AsyncFunction = Object.getPrototypeOf(async function() {}).constructor;
  const params = ["game", "canvas", "ui", "Hooks", "CONFIG", "foundry", "importModule"];
  const args = [game, canvas, ui, Hooks, CONFIG, foundry, path => import(path)];

  // Prefer expression form so snippets like `game.actors.size` or `({ ok: true })` work without
  // an explicit return. Fall back to statement form for multi-statement snippets that use return.
  let fn;
  try {
    fn = new AsyncFunction(...params, `"use strict";\nreturn await (\n${code}\n);`);
  } catch(expressionError) {
    fn = new AsyncFunction(...params, `"use strict";\n${code}`);
  }
  return await fn(...args);
}

/**
 * Read the version from a package manifest on disk.
 * @param {string} path Manifest URL.
 * @param {string} fallback Version used when the manifest cannot be read.
 * @returns {Promise<string>} Version string.
 */
async function readManifestVersion(path, fallback) {
  try {
    const response = await fetch(path, { cache: "no-store" });
    if ( !response.ok ) return fallback;
    const data = await response.json();
    return data.version ?? fallback;
  } catch(err) {
    return fallback;
  }
}

/**
 * Describe the environment in which the test suite ran.
 * @returns {Promise<object>} Environment summary.
 */
async function getTestEnvironment() {
  const activeModules = [...game.modules.values()].filter(module => module.active);
  const [systemVersion, ...moduleVersions] = await Promise.all([
    readManifestVersion(`/systems/${game.system.id}/system.json`, game.system.version),
    ...activeModules.map(module => readManifestVersion(`/modules/${module.id}/module.json`, module.version))
  ]);
  return {
    time: new Date().toISOString(),
    foundry: game.version,
    system: `${game.system.id} ${systemVersion}`,
    world: `${game.world.id} (${game.world.title})`,
    user: game.user.name,
    modules: activeModules
      .map((module, index) => `${module.id}@${moduleVersions[index]}`)
      .sort()
  };
}

/**
 * Run the system test suites.
 * @param {string[]} [suites] Optional suite names; empty/omitted runs every suite.
 * @returns {Promise<object>} Serialized test results and failure details.
 */
async function runTests(suites = []) {
  const tests = await import(`/systems/${game.system.id}/tests/tests.mjs`);
  const results = {};

  if ( suites.length ) {
    for ( const suite of suites ) {
      const definition = SUITE_RUNNERS[suite];
      if ( !definition ) {
        throw new Error(`Unknown test suite "${suite}". Available suites: `
          + `${Object.keys(SUITE_RUNNERS).join(", ")}. Omit suite names to run all suites.`);
      }
      const suiteModule = await import(`/systems/${game.system.id}/${definition.path}`);
      const runner = suiteModule[definition.exportName];
      if ( typeof runner !== "function" ) {
        throw new Error(`Test suite runner "${definition.exportName}" is not exported by `
          + `${definition.path}.`);
      }
      results[definition.resultKey] = await runner();
    }
  }
  else {
    Object.assign(results, await tests.runAllTests());
  }

  const failures = [];
  for ( const [moduleName, moduleResult] of Object.entries(results) ) {
    failures.push(...tests.collectFailures(moduleResult, moduleName));
  }

  return {
    environment: await getTestEnvironment(),
    suites: suites.length ? suites : Object.keys(results),
    results,
    failures,
    failureText: tests.formatFailures(failures)
  };
}

/**
 * Send a serialized response back over the module socket channel.
 * @param {object} message Incoming request message.
 * @param {object} payload Response payload.
 */
function sendResponse(message, payload) {
  game.socket.emit(SOCKET_EVENT, serializeValue({
    id: message.id,
    type: "response",
    client: getClientInfo(),
    ...payload
  }));
}

/**
 * Handle a request from the CLI.
 * @param {object} message Request payload.
 * @param {string} senderId User id of the socket sender.
 */
async function handleMessage(message, senderId) {
  if ( !message || (typeof message !== "object") || (typeof message.id !== "string") ) return;
  if ( (message.type === "response") || (message.type === "event") ) return;

  const target = message.target;
  const matchesTarget = !target || (target === clientId);

  if ( message.type === "ping" ) {
    if ( !matchesTarget ) return;
    sendResponse(message, { ok: true, result: getClientInfo() });
    return;
  }

  if ( target && (target !== clientId) ) return;

  const sender = game.users?.get(senderId);
  if ( !sender?.isGM ) {
    sendResponse(message, {
      ok: false,
      error: { message: `Sender "${senderId}" is not a GM and cannot use the dev bridge.` }
    });
    return;
  }

  try {
    switch ( message.type ) {
      case "eval": {
        if ( typeof message.code !== "string" ) throw new Error("Missing eval code.");
        const result = await evaluateCode(message.code);
        sendResponse(message, { ok: true, result });
        break;
      }
      case "tests": {
        const suites = Array.isArray(message.suites) ? message.suites.map(String) : [];
        const result = await runTests(suites);
        sendResponse(message, { ok: true, result });
        break;
      }
      case "reload": {
        sendResponse(message, { ok: true, result: "reloading" });
        setTimeout(() => location.reload(), 200);
        break;
      }
      default:
        throw new Error(`Unknown dev bridge command "${message.type}".`);
    }
  } catch(err) {
    console.error(`${MODULE_ID} | Command "${message.type}" failed`, err);
    sendResponse(message, {
      ok: false,
      error: { message: err?.message ?? String(err), stack: err?.stack ?? null }
    });
  }
}

if ( typeof Hooks !== "undefined" ) {
  Hooks.once("ready", () => {
    if ( !isLocalHost(location.hostname) ) {
      console.warn(`${MODULE_ID} | Dev bridge is only available on localhost/private networks; `
        + `ignoring ${location.hostname}.`);
      return;
    }
    if ( !game.socket ) {
      console.warn(`${MODULE_ID} | No game socket available; dev bridge disabled.`);
      return;
    }
    game.socket.on(SOCKET_EVENT, handleMessage);
    console.info(`${MODULE_ID} | Dev bridge ready on ${location.origin} `
      + `(client ${clientId}, user ${game.user?.name ?? "unknown"}).`);
  });
}
