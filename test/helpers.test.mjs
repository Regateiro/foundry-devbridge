import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { isLocalHost, serializeValue } from "../dev-bridge.mjs";
import {
  extractSessionCookie,
  formatClients,
  formatTestEnvironment,
  parseArgs,
  resolveUserId,
  selectClient
} from "../cli.mjs";

test("parseArgs accepts options before and after the command", () => {
  const before = parseArgs(["--json", "--client", "Player1", "eval", "game.user.name"]);
  assert.equal(before.command, "eval");
  assert.deepEqual(before.positionals, ["game.user.name"]);
  assert.equal(before.options.json, true);
  assert.equal(before.options.client, "Player1");

  const after = parseArgs(["test", "actor", "ruler", "--timeout=60"]);
  assert.equal(after.command, "test");
  assert.deepEqual(after.positionals, ["actor", "ruler"]);
  assert.equal(after.options.timeout, "60");
});

test("parseArgs defaults to help when no command is present", () => {
  assert.equal(parseArgs([]).command, "help");
  assert.equal(parseArgs(["--help"]).options.help, true);
});

test("extractSessionCookie finds the session value among Set-Cookie headers", () => {
  const cookies = [
    "other=value; Path=/",
    "session=abc123%2Fxyz; Max-Age=86400; Path=/; SameSite=Strict"
  ];
  assert.equal(extractSessionCookie(cookies), "abc123/xyz");
  assert.equal(extractSessionCookie(["other=value"]), null);
});

test("resolveUserId reads names from a world users.db", () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "dev-bridge-"));
  try {
    const dataDir = path.join(temp, "Data");
    const worldDir = path.join(dataDir, "worlds", "development", "data");
    fs.mkdirSync(worldDir, { recursive: true });
    fs.writeFileSync(path.join(worldDir, "users.db"), [
      JSON.stringify({ _id: "gm-id", name: "Gamemaster", role: 4 }),
      JSON.stringify({ _id: "player-id", name: "Player1", role: 1 }),
      ""
    ].join("\n"));

    assert.equal(resolveUserId({ "data-dir": dataDir, world: "development", user: "Gamemaster" }), "gm-id");
    assert.equal(resolveUserId({ "data-dir": dataDir, world: "development", user: "Player1" }), "player-id");
    assert.equal(resolveUserId({ "user-id": "explicit-id" }), "explicit-id");
    assert.throws(
      () => resolveUserId({ "data-dir": dataDir, world: "development", user: "Missing" }),
      /was not found/
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("selectClient picks a unique client or the single GM among multiple clients", () => {
  const gm = { clientId: "gm-111", userName: "Gamemaster", userId: "u1", isGM: true, ready: true };
  const player = { clientId: "pl-222", userName: "Player1", userId: "u2", isGM: false, ready: true };

  assert.equal(selectClient([gm], undefined), gm);
  assert.equal(selectClient([player, gm], undefined), gm);
  assert.equal(selectClient([player, gm], "Player1"), player);
  assert.equal(selectClient([player, gm], "gm-1"), gm);
  assert.throws(() => selectClient([], undefined), /No Foundry client/);
  assert.throws(
    () => selectClient([gm, { ...gm, clientId: "gm-333" }], undefined),
    /Multiple dev-bridge clients/
  );
  assert.throws(() => selectClient([player], "Nobody"), /matches "Nobody"/);
});

test("isLocalHost accepts loopback and private network hosts", () => {
  for ( const host of [
    "localhost", "app.localhost", "foundry.local", "127.0.0.1", "127.10.0.2", "::1", "[::1]",
    "10.0.0.2", "172.16.5.4", "172.31.255.1", "192.168.100.1", "169.254.1.2"
  ] ) {
    assert.equal(isLocalHost(host), true, host);
  }
  for ( const host of ["example.com", "8.8.8.8", "172.32.0.1", "192.169.0.1", "", null] ) {
    assert.equal(isLocalHost(host), false, String(host));
  }
});

test("formatClients summarizes client state", () => {
  const text = formatClients([
    { clientId: "abcdefgh123", userName: "Gamemaster", isGM: true, ready: true, sceneName: "Main", systemId: "dnd5e", systemVersion: "2.4.40" }
  ]);
  assert.match(text, /abcdefgh Gamemaster \[GM,ready\]/);
  assert.equal(formatClients([]), "(none)");
});

test("formatTestEnvironment renders the failure report environment block", () => {
  const text = formatTestEnvironment({
    time: "2026-12-27T00:00:00.000Z",
    foundry: "10.303",
    system: "dnd5e 2.4.40",
    world: "development (Development)",
    user: "Gamemaster",
    modules: ["dev-bridge@0.1.0", "morby-active-effects@0.7.0"]
  });
  assert.match(text, /^Test environment/m);
  assert.match(text, /Foundry: 10\.303/);
  assert.match(text, /System: dnd5e 2\.4\.40/);
  assert.match(text, /Active modules: dev-bridge@0\.1\.0, morby-active-effects@0\.7\.0/);
  assert.equal(formatTestEnvironment(null), "");
});

test("serializeValue handles common values, cycles and errors", () => {
  assert.equal(serializeValue(5), 5);
  assert.equal(serializeValue(Number.POSITIVE_INFINITY), "Infinity");
  assert.equal(serializeValue(10n), "10");
  assert.equal(serializeValue(undefined), undefined);
  assert.equal(serializeValue(() => {}), "[Function anonymous]");

  const circular = { name: "loop" };
  circular.self = circular;
  assert.deepEqual(serializeValue(circular), { name: "loop", self: "[Circular]" });

  const err = new Error("boom");
  const serializedError = serializeValue(err);
  assert.equal(serializedError.message, "boom");
  assert.equal(serializedError.name, "Error");

  assert.deepEqual(serializeValue(new Set([1, 2])), [1, 2]);
  assert.deepEqual(serializeValue(new Map([["a", 1]])), { a: 1 });
  assert.equal(serializeValue(new Date("2020-01-02T03:04:05.000Z")), "2020-01-02T03:04:05.000Z");
});
