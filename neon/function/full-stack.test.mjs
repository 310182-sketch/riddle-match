import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import vm from "node:vm";
import { PGlite } from "@electric-sql/pglite";
import { createHandler } from "./api.mjs";

test("browser client interoperates with API and database for two separate players", async (t) => {
  const db = new PGlite();
  t.after(() => db.close());
  const dir = new URL("../migrations/", import.meta.url);
  const migrations = (await readdir(dir)).filter((name) => /^\d+_.+\.sql$/.test(name)).sort();
  assert.ok(migrations.includes("20261126010000_player_blocks.sql"));
  for (const name of migrations) await db.exec(await readFile(new URL(name, dir), "utf8"));
  const pool = {
    query: (sql, args) => db.query(sql, args),
    connect: async () => ({ query: (sql, args) => db.query(sql, args), release() {} }),
  };
  const api = createHandler({ pool, cleanupSample: () => false });
  const source = await readFile(new URL("../../site/neon-client.js", import.meta.url), "utf8");
  function browser(storage = new Map()) {
    const window = {
      RIDDLE_MATCH_NEON_CONFIG: { functionUrl: "https://function.example.test/" },
      sessionStorage: {
        getItem: (key) => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
      dispatchEvent() {},
    };
    const fetch = (url, options) => {
      const headers = new Headers(options.headers);
      headers.set("Origin", "https://310182-sketch.github.io");
      return api(new Request(url, { ...options, headers }));
    };
    vm.runInNewContext(source, { window, URL, AbortController, Event, fetch, setTimeout, clearTimeout });
    return { client: window.RiddleMatchNeon, storage };
  }
  const a = browser();
  const b = browser();
  const outsider = browser();
  const identityA = await a.client.initialize();
  const identityB = await b.client.initialize();
  const identityOutsider = await outsider.client.initialize();
  assert.notEqual(identityA.user.id, identityB.user.id);
  const restoredA = browser(a.storage);
  assert.equal((await restoredA.client.initialize()).user.id, identityA.user.id);
  let result = await a.client.rpc("join_matchmaking", { p_nickname: "甲" });
  assert.equal(result.data.state, "waiting");
  result = await b.client.rpc("join_matchmaking", { p_nickname: "乙" });
  const roomId = result.data.room_id;
  result = await a.client.rpc("get_room", { p_room_id: roomId });
  const setter = result.data.setter_id === identityA.user.id ? a.client : b.client;
  const guesser = setter === a.client ? b.client : a.client;
  result = await outsider.client.rpc("get_room", { p_room_id: roomId });
  assert.equal(result.error.code, "forbidden");
  result = await setter.rpc("submit_riddle", {
    p_room_id: roomId, p_round_number: 1, p_riddle: "下雨時用", p_answer: "雨傘", p_hint: "遮雨", p_accepted_answers: [],
  });
  assert.equal(result.error, null);
  result = await guesser.rpc("get_room", { p_room_id: roomId });
  assert.equal(result.data.riddle, "下雨時用");
  assert.equal(Object.hasOwn(result.data, "answer"), false);
  assert.equal(Object.hasOwn(result.data, "hint"), false);
  const round1 = { p_room_id: roomId, p_round_number: 1 };
  result = await guesser.rpc("request_room_hint", round1);
  assert.equal(result.data, "遮雨");
  result = await guesser.rpc("request_room_hint", round1);
  assert.equal(result.data, "遮雨");
  result = await guesser.rpc("submit_guess", { ...round1, p_guess: "雨衣" });
  assert.equal(result.data.correct, false);
  assert.equal(result.data.state, "active");
  assert.equal(Object.hasOwn(result.data, "answer"), false);
  result = await guesser.rpc("submit_guess", { p_room_id: roomId, p_round_number: 1, p_guess: "雨傘" });
  assert.equal(result.data.correct, true);
  result = await guesser.rpc("start_next_round", { p_room_id: roomId, p_round_number: 1 });
  assert.equal(result.error, null);

  // The new setter is the first round's guesser. Test expiry without waiting
  // five minutes by moving only the isolated test database's deadline.
  const round2 = { p_room_id: roomId, p_round_number: 2 };
  result = await guesser.rpc("submit_riddle", {
    ...round2, p_riddle: "晚上的光", p_answer: "月亮", p_hint: "在天空", p_accepted_answers: [],
  });
  assert.equal(result.error, null);
  await db.query("update riddle_match.match_rooms set expires_at = clock_timestamp() - interval '1 second' where id = $1", [roomId]);
  result = await setter.rpc("submit_guess", { ...round2, p_guess: "月亮" });
  assert.equal(result.data.state, "timed_out");
  assert.equal(result.data.correct, false);
  assert.equal(result.data.answer, "月亮");

  // A block survives leaving and prevents the original pair from matching.
  result = await a.client.rpc("block_opponent", { p_room_id: roomId });
  assert.equal(result.data.state, "blocked");
  assert.equal((await b.client.rpc("get_room", { p_room_id: roomId })).data.status, "abandoned");
  assert.equal((await a.client.rpc("join_matchmaking", { p_nickname: "甲" })).data.state, "waiting");
  assert.equal((await b.client.rpc("join_matchmaking", { p_nickname: "乙" })).data.state, "waiting");
  assert.equal((await b.client.rpc("cancel_matchmaking", {})).error, null);
  result = await outsider.client.rpc("join_matchmaking", { p_nickname: "丙" });
  assert.equal(result.data.state, "matched");
  const nextRoom = result.data.room_id;
  result = await outsider.client.rpc("get_room", { p_room_id: nextRoom });
  assert.ok([result.data.player_one_id, result.data.player_two_id].includes(identityA.user.id));
  assert.ok(![result.data.player_one_id, result.data.player_two_id].includes(identityB.user.id));

  // Simulate a disconnected peer by aging its heartbeat in the test database.
  await db.query("update riddle_match.room_presence set last_seen_at = clock_timestamp() - interval '31 seconds' where room_id = $1 and player_id = $2", [nextRoom, identityOutsider.user.id]);
  result = await a.client.rpc("get_room", { p_room_id: nextRoom });
  assert.equal(result.data.status, "abandoned");
  assert.equal((await a.client.rpc("join_matchmaking", { p_nickname: "甲" })).data.state, "waiting");
  result = await outsider.client.rpc("join_matchmaking", { p_nickname: "丙" });
  assert.equal(result.data.state, "matched");
  assert.notEqual(result.data.room_id, nextRoom);
  assert.equal((await outsider.client.rpc("leave_room", { p_room_id: result.data.room_id })).error, null);
});
