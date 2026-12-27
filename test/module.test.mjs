import assert from "node:assert/strict";
import test from "node:test";

let readyHandler = null;
const socketHandlers = new Map();
const emitted = [];
let reloaded = false;

const users = new Map([
  ["gm-id", { id: "gm-id", name: "Gamemaster", isGM: true }],
  ["cli-gm-id", { id: "cli-gm-id", name: "CLI GM", isGM: true }],
  ["player-id", { id: "player-id", name: "Player1", isGM: false }]
]);

globalThis.location = {
  hostname: "localhost",
  origin: "http://localhost:30000",
  href: "http://localhost:30000/game",
  reload() {
    reloaded = true;
  }
};
globalThis.canvas = { scene: { id: "scene-id", name: "Test Scene" } };
globalThis.ui = {};
globalThis.CONFIG = {};
globalThis.foundry = {};
globalThis.Hooks = {
  once(event, callback) {
    assert.equal(event, "ready");
    readyHandler = callback;
  }
};
globalThis.game = {
  ready: true,
  user: users.get("gm-id"),
  users,
  system: { id: "dnd5e", version: "2.4.41" },
  world: { title: "Development" },
  socket: {
    on(event, handler) {
      socketHandlers.set(event, handler);
    },
    emit(event, payload) {
      emitted.push({ event, payload });
    }
  }
};

await import("../dev-bridge.mjs");
assert.ok(readyHandler, "module registered a ready hook");
readyHandler();

const handler = socketHandlers.get("module.dev-bridge");
assert.ok(handler, "module registered a socket handler");

const waitForResponse = async id => {
  for ( let i = 0; i < 50; i++ ) {
    const found = emitted.find(entry => entry.payload?.id === id);
    if ( found ) return found.payload;
    await new Promise(resolve => { setTimeout(resolve, 5); });
  }
  throw new Error(`No response emitted for message ${id}`);
};

test("ping returns client information", async () => {
  await handler({ id: "ping-1", type: "ping" }, "cli-gm-id");
  const response = await waitForResponse("ping-1");
  assert.equal(response.ok, true);
  assert.equal(response.result.userName, "Gamemaster");
  assert.equal(response.result.sceneName, "Test Scene");
  assert.equal(response.result.systemVersion, "2.4.41");
  assert.ok(response.result.clientId);
});

test("eval executes code with Foundry globals in scope", async () => {
  const clientId = (await waitForResponse("ping-1")).client.clientId;
  await handler({
    id: "eval-1",
    type: "eval",
    target: clientId,
    code: "({ user: game.user.name, scene: canvas.scene.name, sum: 20 + 22 })"
  }, "cli-gm-id");
  const response = await waitForResponse("eval-1");
  assert.equal(response.ok, true);
  assert.deepEqual(response.result, { user: "Gamemaster", scene: "Test Scene", sum: 42 });
});

test("eval errors are returned as a failed response", async () => {
  const clientId = (await waitForResponse("ping-1")).client.clientId;
  await handler({
    id: "eval-err",
    type: "eval",
    target: clientId,
    code: "throw new Error('kaboom')"
  }, "cli-gm-id");
  const response = await waitForResponse("eval-err");
  assert.equal(response.ok, false);
  assert.match(response.error.message, /kaboom/);
});

test("commands from non-GM senders are rejected", async () => {
  const clientId = (await waitForResponse("ping-1")).client.clientId;
  await handler({
    id: "eval-player",
    type: "eval",
    target: clientId,
    code: "1 + 1"
  }, "player-id");
  const response = await waitForResponse("eval-player");
  assert.equal(response.ok, false);
  assert.match(response.error.message, /not a GM/);
});

test("commands for another target are ignored", async () => {
  const count = emitted.length;
  await handler({
    id: "eval-other",
    type: "eval",
    target: "another-client",
    code: "1 + 1"
  }, "cli-gm-id");
  await new Promise(resolve => { setTimeout(resolve, 20); });
  assert.equal(emitted.length, count);
});

test("reload acknowledges and schedules a reload", async () => {
  const clientId = (await waitForResponse("ping-1")).client.clientId;
  await handler({ id: "reload-1", type: "reload", target: clientId }, "cli-gm-id");
  const response = await waitForResponse("reload-1");
  assert.equal(response.ok, true);
  assert.equal(response.result, "reloading");
  await new Promise(resolve => { setTimeout(resolve, 250); });
  assert.equal(reloaded, true);
});
