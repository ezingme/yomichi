import { test } from "node:test";
import assert from "node:assert/strict";
import { buildApp } from "../packages/server/src/app.js";
import { replayEngine } from "./helpers-ichiran.js";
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
  let markActive!: () => void;
  let release!: () => void;
  const active = new Promise<void>((resolve) => { markActive = resolve; });
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const metadata = dictionary.metadata.bind(dictionary);
  dictionary.metadata = async () => {
    markActive();
    await hold;
    return metadata();
  };
  const app = await buildApp({ repository: () => dictionary, maxConcurrentAnalysis: 1 });
  t.after(() => app.close());
  const analyze = () =>
    app.inject({
      method: "POST",
      url: "/v1/analyze",
      payload: { text: "食べる" },
    });
  const pending = analyze();
  try {
    await active;
    const busy = await app.inject({
      method: "POST",
      url: "/v1/analyze/batch",
      payload: { items: [{ text: "食べる" }] },
    });
    assert.equal(busy.statusCode, 429);
    assert.equal(busy.json().error.code, "BUSY");
    assert.equal(busy.headers["retry-after"], "1");
  } finally {
    release();
    assert.equal((await pending).statusCode, 200);
  }
});

test("analysis limits apply to OpenAPI, both engines, and the HTTP body", async (t) => {
  const engine = replayEngine();
  const dictionary = Object.assign(new MemoryDictionary(repo.words), { ichiran: async () => engine });
  const app = await buildApp({
    repository: () => dictionary,
  });
  t.after(() => app.close());
  const text = "べんきょう しています。".repeat(100);
  assert.ok(Array.from(text).length > 1000);
  for (const [url, payload] of [
    ["/v1/analyze", { text, engine: "legacy", segmentationHints: Array.from({ length: 601 }, (_, i) => i) }],
    ["/v1/analyze", { text, engine: "ichiran" }],
    ["/v1/ichiran/analyze", { text, limit: 1 }],
    ["/v1/ichiran/segment", { text }],
    ["/v1/ichiran/romanize", { text }],
    ["/v1/reading", { text, mode: "kana" }],
  ] as const) {
    const response = await app.inject({ method: "POST", url, payload });
    assert.equal(response.statusCode, 200, response.body.slice(0, 300));
  }
  const max = "。".repeat(1999) + "𠮷";
  const accepted = await app.inject({
    method: "POST",
    url: "/v1/analyze",
    payload: { text: max, engine: "legacy" },
  });
  assert.equal(accepted.statusCode, 200);
  const rejected = await app.inject({
    method: "POST",
    url: "/v1/analyze",
    payload: { text: max + "猫" },
  });
  assert.equal(rejected.statusCode, 400);
  assert.equal(rejected.json().error.code, "INVALID_TEXT");
  assert.match(rejected.json().error.message, /2000/);
  const api = (await app.inject("/openapi.json")).json();
  assert.equal(api.paths["/v1/analyze"].post.requestBody.content["application/json"].schema.properties.text.maxLength, 2000);
  assert.equal((await app.inject("/readyz")).json().limits.maxTextLength, 2000);

  const smaller = await buildApp({ repository: () => new MemoryDictionary(repo.words), bodyLimit: 96 });
  t.after(() => smaller.close());
  const tooLarge = await smaller.inject({
    method: "POST",
    url: "/v1/analyze",
    payload: { text: "猫".repeat(35) },
  });
  assert.equal(tooLarge.statusCode, 413);
});

test("batch analysis reports failures per item in input order", async (t) => {
  const app = await buildApp({ repository: () => repo, maxTextLength: 5, apiKey: "batch-test-key" });
  t.after(() => app.close());
  const request = {
    method: "POST" as const,
    url: "/v1/analyze/batch",
    payload: {
      items: [{ text: "食べる" }, null, { text: "食べる。猫。" }, { text: "猫", segmentationHints: [2] }, { text: "猫" }],
    },
  };
  assert.equal((await app.inject(request)).statusCode, 401);
  const headers = { "x-api-key": "batch-test-key" };
  const result = await app.inject({ ...request, headers });
  assert.equal(result.statusCode, 200);
  const items = result.json().items;
  assert.equal(items[0].analysis.text, "食べる");
  assert.deepEqual(items.slice(1, 4).map((item: { status: number; error: { code: string } }) => [
    item.status, item.error.code,
  ]), [[400, "INVALID_REQUEST"], [400, "INVALID_TEXT"], [400, "INVALID_HINTS"]]);
  assert.equal(items[4].analysis.text, "猫");
  assert.equal((await app.inject({
    ...request, headers,
    payload: { items: Array.from({ length: 17 }, () => ({ text: "猫" })) },
  })).statusCode, 400);
});
