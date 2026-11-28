import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../packages/server/src/app.js";
import { MemoryDictionary, entry } from "./helpers.js";
const repo = new MemoryDictionary([entry("1", "食べる", "たべる", "v1")]);
test("API analyzes, exposes OpenAPI, validates input and applies projections", async () => {
  const app = await buildApp({ repository: () => repo });
  try {
    const r = await app.inject({
      method: "POST",
      url: "/v1/analyze",
      payload: { text: "食べました", includeGlosses: false },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().candidates[0].tokens[0].lemma, "食べる");
    assert.deepEqual(r.json().candidates[0].tokens[0].senses, []);
    for (const payload of [
      { text: "" },
      { text: "a", limit: 8 },
      { text: "a", includeGlosses: "false" },
      { text: "a", unexpected: true },
    ])
      assert.equal(
        (await app.inject({ method: "POST", url: "/v1/analyze", payload }))
          .statusCode,
        400,
      );
    assert.equal((await app.inject("/openapi.json")).statusCode, 200);
    assert.equal((await app.inject("/v1/words/1")).json().id, "1");
    assert.equal((await app.inject("/v1/words/404")).statusCode, 404);
    assert.equal((await app.inject("/v1/kanji/ab")).statusCode, 400);
    assert.equal(
      (await app.inject("/v1/words/search?q=%25")).json().items.length,
      0,
    );
  } finally {
    await app.close();
  }
});
test("optional API key protects data; CORS does not reflect arbitrary origins", async () => {
  const app = await buildApp({
    repository: () => repo,
    apiKey: "private-test-secret",
    origins: ["https://demo.example"],
  });
  try {
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/analyze",
          payload: { text: "食べる" },
        })
      ).statusCode,
      401,
    );
    const r = await app.inject({
      method: "POST",
      url: "/v1/analyze",
      payload: { text: "食べる" },
      headers: {
        "x-api-key": "private-test-secret",
        origin: "https://evil.example",
      },
    });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers["access-control-allow-origin"], undefined);
    assert.equal((await app.inject("/healthz")).statusCode, 200);
  } finally {
    await app.close();
  }
});
test("missing dictionary is explicit, kana-only conversion still works", async () => {
  const empty = new MemoryDictionary([]);
  const app = await buildApp({ repository: () => empty });
  try {
    assert.equal(
      (
        await app.inject({
          method: "POST",
          url: "/v1/analyze",
          payload: { text: "猫" },
        })
      ).statusCode,
      503,
    );
    assert.equal((await app.inject("/readyz")).statusCode, 503);
    const r = await app.inject({
      method: "POST",
      url: "/v1/reading",
      payload: { text: "ネコ", mode: "kana" },
    });
    assert.equal(r.json().reading, "ねこ");
  } finally {
    await app.close();
  }
});

test("request quota returns HTTP 429 with a browser-readable Retry-After", async (t) => {
  const app = await buildApp({
    repository: () => repo,
    rateMax: 1,
    origins: ["https://demo.example"],
  });
  t.after(() => app.close());
  const request = {
    method: "POST" as const,
    url: "/v1/analyze",
    payload: { text: "食べる" },
    headers: { origin: "https://demo.example" },
  };
  assert.equal((await app.inject(request)).statusCode, 200);
  const limited = await app.inject(request);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.json().error.code, "RATE_LIMITED");
  assert.ok(Number(limited.headers["retry-after"]) > 0);
  assert.equal(limited.headers["access-control-expose-headers"], "retry-after");
});

test("analysis saturation returns HTTP 429 with a short Retry-After", async (t) => {
  const dictionary = new MemoryDictionary([entry("1", "食べる", "たべる", "v1")]);
  let markAllActive!: () => void;
  let release!: () => void;
  const allActive = new Promise<void>((resolve) => { markAllActive = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const metadata = dictionary.metadata.bind(dictionary);
  let active = 0;
  dictionary.metadata = async () => {
    if (++active === 8) markAllActive();
    await hold;
    return metadata();
  };
  const app = await buildApp({ repository: () => dictionary });
  t.after(() => app.close());
  const analyze = () =>
    app.inject({
      method: "POST",
      url: "/v1/analyze",
      payload: { text: "食べる" },
    });
  const pending = Array.from({ length: 8 }, () => analyze());
  try {
    await allActive;
    const busy = await analyze();
    assert.equal(busy.statusCode, 429);
    assert.equal(busy.json().error.code, "BUSY");
    assert.equal(busy.headers["retry-after"], "1");
  } finally {
    release();
    for (const response of await Promise.all(pending))
      assert.equal(response.statusCode, 200);
  }
});
