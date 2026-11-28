import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { buildApp } from "../packages/server/src/app.js";
import {
  YomichiClient,
  YomichiClientError,
} from "../packages/client/src/index.js";
import { MemoryDictionary, entry } from "./helpers.js";

test("SDK and CLI use the live HTTP API including typed failures", async () => {
  const app = await buildApp({
    repository: () =>
      new MemoryDictionary([entry("1", "食べる", "たべる", "v1")]),
    apiKey: "test-key",
  });
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  try {
    const api = new YomichiClient(url, { apiKey: "test-key" });
    assert.equal(
      (await api.analyze({ text: "食べました" })).candidates[0].tokens[0].lemma,
      "食べる",
    );
    assert.equal((await api.search("食")).items[0].id, "1");
    assert.equal((await api.reading("ネコ", "kana")).reading, "ねこ");
    await assert.rejects(
      () => new YomichiClient(url).word("1"),
      (e: unknown) => e instanceof YomichiClientError && e.status === 401,
    );
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ["--import", "tsx", "packages/cli/src/main.ts", "analyze", "食べました"],
      {
        env: {
          ...process.env,
          YOMICHI_API_URL: url,
          YOMICHI_API_KEY: "test-key",
        },
      },
    );
    assert.equal(
      JSON.parse(stdout).candidates[0].tokens[0].reading,
      "たべました",
    );
  } finally {
    await app.close();
  }
});

test("SDK retries a rate-limited analysis with the same request", async () => {
  const requests: RequestInit[] = [];
  const fetch: typeof globalThis.fetch = async (_url, request) => {
    requests.push(request!);
    if (requests.length === 1)
      return new Response("Too many requests", {
        status: 429,
        headers: { "retry-after": "0" },
      });
    return Response.json({ candidates: [] });
  };
  const api = new YomichiClient("http://local", { fetch, apiKey: "test-key" });
  assert.deepEqual(await api.analyze({ text: "猫" }), { candidates: [] });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0].headers, requests[1].headers);
  assert.equal(requests[0].body, requests[1].body);
  assert.notEqual(requests[0].signal, requests[1].signal);
});

test("SDK bounds retry attempts and preserves rate-limit errors", async () => {
  const cases = [
    { header: "0", attempts: 3, retryAfterMs: 0 },
    { header: "Thu, 01 Jan 1970 00:00:00 GMT", attempts: 3, retryAfterMs: 0 },
    { header: "61", attempts: 1, retryAfterMs: 61_000 },
    { header: "1", maxRetries: 0, attempts: 1, retryAfterMs: 1000 },
  ];
  for (const { header, maxRetries, attempts, retryAfterMs } of cases) {
    let calls = 0;
    const fetch: typeof globalThis.fetch = async () => {
      calls++;
      return Response.json(
        { error: { code: "BUSY", message: "Retry shortly." } },
        { status: 429, headers: { "retry-after": header } },
      );
    };
    const api = new YomichiClient("http://local", { fetch, maxRetries });
    await assert.rejects(
      () => api.analyze({ text: "猫" }),
      (error: unknown) =>
        error instanceof YomichiClientError &&
        error.status === 429 &&
        error.code === "BUSY" &&
        error.retryAfterMs === retryAfterMs,
    );
    assert.equal(calls, attempts);
  }
});

test("SDK preserves the status of non-JSON proxy errors without retrying", async () => {
  let calls = 0;
  const fetch: typeof globalThis.fetch = async () => {
    calls++;
    return new Response("<html>Bad gateway</html>", { status: 502 });
  };
  const api = new YomichiClient("http://local", { fetch });
  await assert.rejects(
    () => api.analyze({ text: "猫" }),
    (error: unknown) =>
      error instanceof YomichiClientError && error.status === 502,
  );
  assert.equal(calls, 1);
});
