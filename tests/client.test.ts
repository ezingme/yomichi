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

test("SDK long analysis splits at sentences and preserves punctuation and UTF-16 offsets", async (t) => {
  const app = await buildApp({
    repository: () => new MemoryDictionary([entry("1", "食べる", "たべる", "v1")]),
    maxTextLength: 5,
  });
  t.after(() => app.close());
  const url = await app.listen({ host: "127.0.0.1", port: 0 });
  const api = new YomichiClient(url);
  const text = "𠮷猫。食べる。\n\n\n\n\n\n猫を食べる。";
  const hint = text.lastIndexOf("べ");
  const result = await api.analyzeLong({ text, segmentationHints: [hint] });
  assert.equal(result.text, text);
  assert.equal(result.offsetUnit, "utf16");
  const chunks = result.items.map(({ start, end }) => text.slice(start, end));
  assert.deepEqual(chunks, ["𠮷猫。", "食べる。\n", "\n\n\n\n\n", "猫を食べる", "。"]);
  assert.equal(chunks.join(""), text);
  for (const [index, item] of result.items.entries()) {
    assert.ok(item.ok);
    if (index === 2) {
      assert.equal(item.analysis, null);
      continue;
    }
    assert.equal(item.analysis?.text, chunks[index]);
    const tokens = item.analysis!.candidates[0].tokens;
    assert.equal(tokens.map(({ start, end }) => text.slice(item.start + start, item.start + end)).join(""), chunks[index]);
    if (index === 3) assert.ok(tokens.some(({ start }) => item.start + start === hint));
  }
  await assert.rejects(
    () => api.analyzeLong({ text, segmentationHints: [1] }),
    (error: unknown) => error instanceof YomichiClientError && error.code === "INVALID_HINTS",
  );
  const atCapacity = "猫。ここ".repeat(20);
  const full = await api.analyzeLong({ text: atCapacity });
  assert.equal(full.items.length, 16);
  assert.ok(full.items.every((item) => item.ok && item.end - item.start === 5));
  await assert.rejects(
    () => api.analyzeLong({ text: atCapacity + "猫" }),
    (error: unknown) => error instanceof YomichiClientError && error.code === "INVALID_TEXT",
  );
  assert.equal((await api.analyzeBatch([{ text: "猫" }, { text: "食べる" }])).items.length, 2);
});
