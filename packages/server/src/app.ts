import { alignKanjiReadings } from "../../dictionary/src/alignment.js";
import Fastify, { type FastifyRequest, type FastifySchemaValidationError } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUI from "@fastify/swagger-ui";
import { timingSafeEqual } from "node:crypto";
import {
  analyze,
  ENGINE_VERSION,
  validateOptions,
} from "../../core/src/engine.js";
import {
  deromanize,
  partialSuggestions,
  romanizeKana,
  toHiragana,
} from "../../core/src/kana.js";
import {
  YomichiError,
  type Analysis,
  type AnalysisLimits,
  type AnalyzeOptions,
  type BatchAnalysis,
  type BatchAnalysisItem,
  type DictionaryRepository,
  type LongAnalysis,
} from "../../core/src/types.js";
import { splitAnalysisText } from "./analysis-chunks.js";
import {
  basicSplit,
  normalizeJapanese,
  moraLength,
  kanjiMask,
} from "../../core/src/characters.js";
import {
  numberToKana,
  numberToKanji,
  parseJapaneseNumber,
} from "../../core/src/numbers.js";
import { matchKanjiReading } from "../../dictionary/src/kanji.js";
import { verbInflectionCandidates, summarizeVerbCandidate, type VerbInflectionRequest } from "../../core/src/verb-inflection-lookup.js";
import { databaseError } from "../../dictionary/src/db-errors.js";
import {
  analyzeIchiran,
  findWordInfoJson,
  ichiranResult,
  type IchiranMethodName,
  kanjiInfo,
  matchReadingsInfo,
  romanize as ichiranRomanize,
  romanizeStar,
  ROMANIZATION_METHODS,
  type IchiranEngine,
} from "../../core/src/ichiran/index.js";
import type { KanjiWordStatistics } from "../../dictionary/src/repository.js";
import type { Entry } from "../../core/src/types.js";
type ExtendedRepository = DictionaryRepository & {
  kanjiWords?: (character: string, limit?: number) => Promise<Entry[]>;
  kanjiStats?: (character: string) => Promise<KanjiWordStatistics>;
  /** The active Ichiran-model dataset, when one is imported. */
  ichiran?: () => Promise<IchiranEngine | null>;
};
export interface ServerOptions {
  repository: () => ExtendedRepository;
  apiKey?: string;
  origins?: string[];
  rateMax?: number;
  maxTextLength?: number;
  bodyLimit?: number;
  maxConcurrentAnalysis?: number;
}

const MAX_BATCH_ITEMS = 16;
const textField = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const analysisFields = {
  limit: { type: "integer", minimum: 1, maximum: 5 },
  romanization: {
    type: "string",
    enum: [
      "hepburn",
      "kunrei",
      "hepburn-basic",
      "hepburn-simple",
      "hepburn-passport",
      "hepburn-traditional",
      "hepburn-modified",
      "kunrei-shiki",
    ],
  },
  includeGlosses: { type: "boolean" },
  includeConjugation: { type: "boolean" },
  engine: { type: "string", enum: ["auto", "ichiran", "legacy"] },
};
function analysisBody(maxLength: number) {
  return {
    type: "object",
    required: ["text"],
    additionalProperties: false,
    properties: {
      ...analysisFields,
      text: textField(maxLength),
      segmentationHints: {
        type: "array",
        maxItems: maxLength + 1,
        uniqueItems: true,
        items: { type: "integer", minimum: 0 },
      },
    },
  };
}

function analysisValidationError(errors: FastifySchemaValidationError[]) {
  const overflow = errors.find(({ instancePath, keyword }) =>
    instancePath === "/text" && keyword === "maxLength");
  if (overflow)
    return new YomichiError(
      "INVALID_TEXT",
      `Text must contain 1–${overflow.params.limit} Unicode characters.`,
    );
  return new YomichiError(
    "INVALID_REQUEST",
    errors.map(({ instancePath, message }) => `body${instancePath} ${message ?? "is invalid"}`).join(", "),
  );
}

function positiveInteger(value: number, name: string): number {
  if (!Number.isSafeInteger(value) || value < 1)
    throw new RangeError(`${name} must be a positive integer.`);
  return value;
}
const ichiranNotReady = () =>
  new YomichiError(
    "ICHIRAN_NOT_READY",
    "Import an Ichiran-model dataset first (npm run import:ichiran).",
    503,
  );
const ichiranMethod = {
  type: "string",
  enum: Object.keys(ROMANIZATION_METHODS),
};
export async function buildApp(options: ServerOptions) {
  const maxTextLength = positiveInteger(options.maxTextLength ?? 2000, "MAX_TEXT_LENGTH");
  const bodyLimit = positiveInteger(options.bodyLimit ?? 65_536, "BODY_LIMIT");
  const maxConcurrentAnalysis = positiveInteger(
    options.maxConcurrentAnalysis ?? 8,
    "MAX_CONCURRENT_ANALYSIS",
  );
  const maxLongTextLength = Math.min(maxTextLength * MAX_BATCH_ITEMS, bodyLimit);
  const rateLimitPerMinute = options.rateMax ?? 60;
  const limits: AnalysisLimits = {
    maxTextLength,
    maxLongTextLength,
    bodyLimit,
    maxBatchItems: MAX_BATCH_ITEMS,
    maxConcurrentAnalysis,
    rateLimitPerMinute,
  };
  const body = analysisBody(maxTextLength);
  const analysisText = body.properties.text;
  const app = Fastify({
    bodyLimit,
    logger: false,
    ajv: { customOptions: { coerceTypes: false, removeAdditional: false } },
    requestTimeout: 20000,
  });
  await app.register(cors, {
    origin: options.origins ?? [],
    methods: ["GET", "POST", "OPTIONS"],
    allowedHeaders: ["content-type", "x-api-key"],
    exposedHeaders: ["retry-after"],
  });
  await app.register(rateLimit, {
    max: rateLimitPerMinute,
    timeWindow: "1 minute",
  });
  await app.register(swagger, {
    openapi: {
      info: {
        title: "Yomichi API",
        description:
          "Japanese text analysis. With an Ichiran database (ICHIRAN_DATABASE_URL) or an imported Ichiran dataset, /v1/analyze and /v1/ichiran/* use a TypeScript port of Ichiran; scores are not probabilities.",
        version: ENGINE_VERSION,
      },
      components: {
        securitySchemes: {
          apiKey: { type: "apiKey", in: "header", name: "x-api-key" },
        },
      },
      ...(options.apiKey ? { security: [{ apiKey: [] }] } : {}),
    },
  });
  await app.register(swaggerUI, { routePrefix: "/docs" });
  function requestFailure(e: unknown, req: FastifyRequest): Extract<BatchAnalysisItem, { ok: false }> {
    // configuration problems (database down, schema missing) get a clear message
    const error = (databaseError(e) ?? e) as (Error & { validation?: unknown; statusCode?: number }) | null;
    const status =
      error instanceof YomichiError
        ? error.status
        : error?.validation
          ? 400
          : (error?.statusCode ?? 500);
    // log server-side failures; the path only, since queries and bodies carry user text
    if (status >= 500)
      console.error(`[yomichi] ${req.method} ${req.url.split("?")[0]} failed: ${(e as Error | null)?.message}`);
    return {
      ok: false,
      status,
      error: {
        code:
          error instanceof YomichiError
            ? error.code
            : status === 400
              ? "INVALID_REQUEST"
              : status === 429
                ? "RATE_LIMITED"
                : status >= 500
                  ? "INTERNAL_ERROR"
                  : "REQUEST_ERROR",
        message:
          status >= 500 && !(error instanceof YomichiError)
            ? "Service unavailable. Check server configuration."
            : error?.message ?? `HTTP ${status}`,
      },
    };
  }
  app.setErrorHandler((e, req, reply) => {
    const { status, error } = requestFailure(e, req);
    if (error.code === "BUSY") reply.header("retry-after", "1");
    reply.status(status).send({ error });
  });
  app.addHook("onRequest", async (req) => {
    if (
      !options.apiKey ||
      !req.url.startsWith("/v1/") ||
      req.method === "OPTIONS"
    )
      return;
    const supplied = req.headers["x-api-key"];
    const expected = Buffer.from(options.apiKey),
      actual = Buffer.from(typeof supplied === "string" ? supplied : "");
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected))
      throw new YomichiError(
        "UNAUTHORIZED",
        "A valid API key is required.",
        401,
      );
  });
  let active = 0;
  async function limited<T>(fn: () => Promise<T>): Promise<T> {
    if (active >= maxConcurrentAnalysis)
      throw new YomichiError(
        "BUSY",
        "Analysis capacity reached; retry shortly.",
        429,
      );
    active++;
    try {
      return await fn();
    } finally {
      active--;
    }
  }
  /** The Ichiran engine analyzes when its dataset is active ("auto"). */
  async function run(repo: ExtendedRepository, input: AnalyzeOptions) {
    const { engine: choice = "auto", ...rest } = input;
    const engine = choice === "legacy" ? null : ((await repo.ichiran?.()) ?? null);
    if (!engine && choice === "ichiran") throw ichiranNotReady();
    if (engine) return analyzeIchiran(engine, rest, maxTextLength);
    try {
      return await analyze(repo, rest, maxTextLength);
    } catch (e) {
      // neither engine has data: name both ways to provide it
      if (choice === "auto" && e instanceof YomichiError && e.code === "DICTIONARY_NOT_READY")
        throw new YomichiError(
          "DICTIONARY_NOT_READY",
          "No dictionary is configured. Set ICHIRAN_DATABASE_URL to an Ichiran database (README, Quick start) and restart, or import JMdict with npm run import:jmdict.",
          503,
        );
      throw e;
    }
  }
  async function analyzeItem(req: FastifyRequest, job: () => Promise<Analysis>): Promise<BatchAnalysisItem> {
    try {
      return { ok: true, analysis: await job() };
    } catch (e) {
      return requestFailure(e, req);
    }
  }
  async function ichiranEngine(): Promise<IchiranEngine> {
    const engine = await options.repository().ichiran?.();
    if (!engine) throw ichiranNotReady();
    return engine;
  }
  app.get("/healthz", async () => ({ status: "ok", version: ENGINE_VERSION }));
  /** Each data source is checked on its own; the service is ready when either can analyze. */
  app.get("/readyz", async (_req, reply) => {
    const repo = options.repository();
    const [d, i] = await Promise.allSettled([
      repo.metadata(),
      repo.ichiran?.() ?? Promise.resolve(null),
    ]);
    const dictionary = d.status === "fulfilled" ? d.value : null;
    const ichiran = i.status === "fulfilled" ? (i.value?.dictionary ?? null) : null;
    const errors: Record<string, { code: string; message: string }> = {};
    for (const [name, r] of [["dictionary", d], ["ichiran", i]] as const)
      if (r.status === "rejected") {
        const known = databaseError(r.reason);
        errors[name] = known
          ? { code: known.code, message: known.message }
          : { code: "INTERNAL_ERROR", message: "Check the server log." };
        console.error(`[yomichi] readiness: ${name}: ${(r.reason as Error)?.message}`);
      }
    const ready = !!dictionary?.entryCount || !!ichiran?.entryCount;
    return reply.code(ready ? 200 : 503).send({
      ready,
      dictionary,
      limits,
      ...(ichiran ? { ichiran } : {}),
      ...(Object.keys(errors).length ? { errors } : {}),
    });
  });
  app.get("/openapi.json", async () => app.swagger());
  app.post<{ Body: AnalyzeOptions }>(
    "/v1/analyze",
    {
      schemaErrorFormatter: analysisValidationError,
      schema: { body, summary: "Analyze Japanese text", tags: ["analysis"] },
    },
    async (req) => limited(() => run(options.repository(), req.body)),
  );
  app.post<{ Body: { items: unknown[] }; Reply: BatchAnalysis }>(
    "/v1/analyze/batch",
    {
      schema: {
        body: {
          type: "object",
          required: ["items"],
          additionalProperties: false,
          properties: {
            items: { type: "array", minItems: 1, maxItems: MAX_BATCH_ITEMS, items: {} },
          },
        },
        summary: "Analyze a batch of Japanese text segments",
        description: "Each item accepts the same fields as /v1/analyze and has its own result or error.",
        tags: ["analysis"],
      },
    },
    async (req) => limited(async () => {
      const validate = req.compileValidationSchema(body, "body");
      const repo = options.repository();
      const items: BatchAnalysisItem[] = [];
      for (const item of req.body.items) {
        items.push(await analyzeItem(req, () => {
          if (!validate(item)) throw analysisValidationError(validate.errors ?? []);
          return run(repo, item as AnalyzeOptions);
        }));
      }
      return { items };
    }),
  );
  app.post<{ Body: AnalyzeOptions; Reply: LongAnalysis }>(
    "/v1/analyze/long",
    {
      schemaErrorFormatter: analysisValidationError,
      schema: {
        body: analysisBody(maxLongTextLength),
        summary: "Split and analyze a Japanese passage",
        tags: ["analysis"],
      },
    },
    async (req) => {
      validateOptions(req.body, maxLongTextLength);
      const { text, segmentationHints, ...settings } = req.body;
      return limited(async () => {
        const repo = options.repository();
        const items: LongAnalysis["items"] = [];
        for (const chunk of splitAnalysisText(text, maxTextLength, MAX_BATCH_ITEMS)) {
          const { start, end } = chunk;
          if (!chunk.text.trim()) {
            items.push({ start, end, ok: true, analysis: null });
            continue;
          }
          const result = await analyzeItem(req, () => run(repo, {
            ...settings,
            text: chunk.text,
            segmentationHints: segmentationHints
              ?.filter((offset) => offset > start && offset < end)
              .map((offset) => offset - start),
          }));
          items.push({ start, end, ...result });
        }
        return { text, offsetUnit: "utf16", items };
      });
    },
  );
  for (const route of ["reading", "romanize"] as const) {
    app.post<{
      Body: AnalyzeOptions & { mode?: "analyze" | "kana" };
    }>(
      "/v1/" + route,
      {
        schemaErrorFormatter: analysisValidationError,
        schema: {
          body: {
            ...body,
            properties: {
              ...body.properties,
              mode: { type: "string", enum: ["analyze", "kana"] },
            },
          },
          summary:
            route === "reading" ? "Get kana reading" : "Romanize Japanese",
          tags: ["analysis"],
        },
      },
      async (req) => {
        validateOptions(req.body, maxTextLength);
        if (req.body.mode === "kana") {
          const reading = toHiragana(req.body.text);
          return route === "reading"
            ? { reading, mode: "kana" }
            : {
                romanization: romanizeKana(reading, req.body.romanization),
                mode: "kana",
              };
        }
        const result = await limited(() => run(options.repository(), {
          ...req.body,
          limit: 1,
          includeGlosses: false,
        }));
        const tokens = result.candidates[0].tokens;
        return {
          ...(route === "reading"
            ? { reading: tokens.map((t) => t.reading ?? t.surface).join("") }
            : {
                romanization: tokens
                  .map((t) => t.romanization ?? t.surface)
                  .join(" "),
              }),
          tokens,
          warnings: result.warnings,
        };
      },
    );
  }
  app.get<{ Querystring: { q: string; limit?: string } }>(
    "/v1/words/search",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          required: ["q"],
          properties: {
            q: { type: "string", minLength: 1, maxLength: 100 },
            limit: { type: "string", pattern: "^(?:[1-9]|[1-4][0-9]|50)$" },
          },
        },
        tags: ["dictionary"],
      },
    },
    async (req) => {
      const repo = options.repository();
      if (!(await repo.metadata())?.entryCount)
        throw new YomichiError(
          "DICTIONARY_NOT_READY",
          "Import JMdict first.",
          503,
        );
      return {
        items: await repo.search(req.query.q, Number(req.query.limit ?? 20)),
      };
    },
  );
  app.get<{ Params: { seq: string } }>(
    "/v1/words/:seq",
    {
      schema: {
        params: {
          type: "object",
          required: ["seq"],
          properties: {
            seq: { type: "string", pattern: "^[A-Za-z0-9_-]{1,128}$" },
          },
        },
        tags: ["dictionary"],
      },
    },
    async (req) => {
      const repo = options.repository();
      if (!(await repo.metadata())?.entryCount)
        throw new YomichiError(
          "DICTIONARY_NOT_READY",
          "Import JMdict first.",
          503,
        );
      const e = (await repo.entries([req.params.seq]))[0];
      if (!e) throw new YomichiError("NOT_FOUND", "Word not found.", 404);
      return e;
    },
  );
  app.get<{ Params: { char: string } }>(
    "/v1/kanji/:char",
    {
      schema: {
        params: {
          type: "object",
          required: ["char"],
          properties: { char: { type: "string", minLength: 1, maxLength: 2 } },
        },
        tags: ["dictionary"],
      },
    },
    async (req) => {
      if (
        Array.from(req.params.char).length !== 1 ||
        !/^\p{Script=Han}$/u.test(req.params.char)
      )
        throw new YomichiError("INVALID_KANJI", "Supply one kanji character.");
      const repo = options.repository();
      if (!(await repo.metadata())?.capabilities.includes("kanji"))
        throw new YomichiError(
          "KANJI_NOT_READY",
          "Import KANJIDIC2 first.",
          503,
        );
      const k = await repo.kanji(req.params.char);
      if (!k) throw new YomichiError("NOT_FOUND", "Kanji not found.", 404);
      return k;
    },
  );
  const conversionBody = (
    properties: Record<string, unknown>,
    required = ["text"],
  ) => ({
    type: "object",
    additionalProperties: false,
    required,
    properties,
  });
  const shortText = { type: "string", minLength: 1, maxLength: 100 };

  app.post<{ Body: VerbInflectionRequest }>(
    "/v1/verbs/inflections",
    {
      schema: {
        body: conversionBody({
          word: shortText, reading: shortText,
          entryId: { type: "string", pattern: "^[0-9]{1,16}$" },
          senseId: { type: "string", pattern: "^[0-9]{1,16}$" },
          pos: { type: "string", minLength: 1, maxLength: 20 },
        }, ["word"]),
        summary: "Dictionary-driven verb inflections with variants and learning notes",
        tags: ["dictionary"],
      },
    },
    async (req, reply) => {
      const engine = await ichiranEngine();
      const { word, ...selectors } = req.body;
      const rows = await engine.source.fetchTexts([word]);
      const bundles = await engine.source.fetchSeqs([...new Set(rows.map(r => r.seq))]);
      const candidates = verbInflectionCandidates(word, bundles, selectors);
      if (candidates.length > 1)
        return reply.code(409).send({
          error: { code: "AMBIGUOUS_VERB", message: "Select an entry, reading, sense or POS from candidates." },
          candidates: candidates.map(c => summarizeVerbCandidate(c, bundles)),
        });
      return candidates[0];
    },
  );
  app.post<{ Body: { text: string } }>(
    "/v1/deromanize",
    {
      schema: {
        body: conversionBody({ text: shortText }),
        tags: ["conversion"],
      },
    },
    async (req) => {
      const result = deromanize(req.body.text);
      if (!result)
        throw new YomichiError(
          "INVALID_ROMAJI",
          "Supply complete Latin romanized syllables.",
        );
      return result;
    },
  );
  app.post<{ Body: { text: string; limit?: number } }>(
    "/v1/suggest",
    {
      schema: {
        body: conversionBody({
          text: shortText,
          limit: { type: "integer", minimum: 1, maximum: 50 },
        }),
        tags: ["dictionary"],
      },
    },
    async (req) => {
      const representation =
        deromanize(req.body.text) ?? partialSuggestions(req.body.text);
      if (!representation)
        throw new YomichiError(
          "INVALID_ROMAJI",
          "Supply complete Latin romanized syllables.",
        );
      const repo = options.repository();
      if (!(await repo.metadata())?.entryCount)
        throw new YomichiError(
          "DICTIONARY_NOT_READY",
          "Import JMdict first.",
          503,
        );
      const limit = req.body.limit ?? 20;
      const found = new Map<string, Entry>();
      // Sequential, bounded dictionary queries; returned suggestions are real entries.
      for (const kana of [
        ...representation.hiragana,
        ...representation.katakana,
      ]) {
        for (const item of await repo.search(kana, limit))
          if (!found.has(item.id)) found.set(item.id, item);
        if (found.size >= limit) break;
      }
      return { representation, items: [...found.values()].slice(0, limit) };
    },
  );
  app.post<{ Body: { text: string; legal?: boolean } }>(
    "/v1/numbers",
    {
      schema: {
        body: conversionBody({
          text: { ...shortText, maxLength: 32 },
          legal: { type: "boolean" },
        }),
        tags: ["conversion"],
      },
    },
    async (req) => {
      const value = parseJapaneseNumber(req.body.text);
      if (value === null || value >= 10n ** 20n)
        throw new YomichiError(
          "INVALID_NUMBER",
          "Supply a nonnegative Japanese integer smaller than 10^20.",
        );
      return {
        value: value.toString(),
        kanji: numberToKanji(value, { legal: req.body.legal }),
        reading: numberToKana(value),
      };
    },
  );
  app.post<{ Body: { text: string } }>(
    "/v1/characters",
    {
      schema: { body: conversionBody({ text: textField(1000) }), tags: ["conversion"] },
    },
    async (req) => ({
      normalized: normalizeJapanese(req.body.text),
      moraLength: moraLength(req.body.text),
      kanjiMask: kanjiMask(req.body.text),
      offsetUnit: "utf16",
      segments: basicSplit(req.body.text),
    }),
  );
  app.post<{
    Body: { word: string; reading: string; includeNanori?: boolean };
  }>(
    "/v1/kanji/align",
    {
      schema: {
        body: conversionBody(
          {
            word: shortText,
            reading: shortText,
            includeNanori: { type: "boolean" },
          },
          ["word", "reading"],
        ),
        tags: ["dictionary"],
      },
    },
    async (req) => {
      const repo = options.repository();
      if (!(await repo.metadata())?.capabilities.includes("kanji"))
        throw new YomichiError(
          "KANJI_NOT_READY",
          "Import KANJIDIC2 first.",
          503,
        );
      const characters = [
        ...new Set(
          [...req.body.word].filter((c) => /^\p{Script=Han}$/u.test(c)),
        ),
      ];
      const records = await Promise.all(
        characters.map(
          async (character) =>
            [character, await repo.kanji(character)] as const,
        ),
      );
      const dictionary = new Map(
        records.filter(
          (pair): pair is readonly [string, NonNullable<(typeof pair)[1]>] =>
            pair[1] !== null,
        ),
      );
      return alignKanjiReadings(req.body.word, req.body.reading, dictionary, {
        maxWordLength: 100,
        maxReadingLength: 100,
        maxStates: 20000,
        includeNanori: req.body.includeNanori,
      });
    },
  );
  for (const operation of ["words", "stats", "readings"] as const) {
    app.get<{
      Params: { char: string };
      Querystring: { limit?: string; reading?: string };
    }>(
      `/v1/kanji/:char/${operation}`,
      {
        schema: {
          params: {
            type: "object",
            required: ["char"],
            properties: {
              char: { type: "string", minLength: 1, maxLength: 2 },
            },
          },
          querystring: {
            type: "object",
            additionalProperties: false,
            ...(operation === "readings" ? { required: ["reading"] } : {}),
            properties:
              operation === "words"
                ? {
                    limit: {
                      type: "string",
                      pattern: "^(?:[1-9]|[1-4][0-9]|50)$",
                    },
                  }
                : operation === "readings"
                  ? { reading: shortText }
                  : {},
          },
          tags: ["dictionary"],
        },
      },
      async (req) => {
        if (!/^\p{Script=Han}$/u.test(req.params.char))
          throw new YomichiError(
            "INVALID_KANJI",
            "Supply one kanji character.",
          );
        const repo = options.repository() as ExtendedRepository;
        const metadata = await repo.metadata();
        if (operation === "readings") {
          if (!metadata?.capabilities.includes("kanji"))
            throw new YomichiError(
              "KANJI_NOT_READY",
              "Import KANJIDIC2 first.",
              503,
            );
          const kanji = await repo.kanji(req.params.char);
          if (!kanji)
            throw new YomichiError("NOT_FOUND", "Kanji not found.", 404);
          return { items: matchKanjiReading(kanji, req.query.reading!) };
        }
        if (!metadata?.entryCount)
          throw new YomichiError(
            "DICTIONARY_NOT_READY",
            "Import JMdict first.",
            503,
          );
        if (operation === "words" && repo.kanjiWords)
          return {
            items: await repo.kanjiWords(
              req.params.char,
              Number(req.query.limit ?? 20),
            ),
          };
        if (operation === "stats" && repo.kanjiStats)
          return repo.kanjiStats(req.params.char);
        throw new YomichiError(
          "CAPABILITY_UNAVAILABLE",
          "This repository does not support kanji word statistics.",
          501,
        );
      },
    );
  }
  app.post<{ Body: { text: string; method?: IchiranMethodName; limit?: number } }>(
    "/v1/ichiran/analyze",
    {
      schemaErrorFormatter: analysisValidationError,
      schema: {
        body: conversionBody({
          text: analysisText,
          method: { type: "string", enum: [...Object.keys(ROMANIZATION_METHODS), "kana", "text"] },
          limit: { type: "integer", minimum: 1, maximum: 5 },
        }),
        summary:
          "Everything ichi.moe shows: per run the best paths with scores; per word its romanization, omitted entries and gloss JSON",
        tags: ["ichiran"],
      },
    },
    async (req) => limited(async () => {
      validateOptions({ text: req.body.text }, maxTextLength);
      const engine = await ichiranEngine();
      return ichiranResult(engine, req.body.text, {
        method: req.body.method,
        limit: req.body.limit ?? 5,
      });
    }),
  );
  app.post<{ Body: { text: string; method?: string; limit?: number } }>(
    "/v1/ichiran/segment",
    {
      schemaErrorFormatter: analysisValidationError,
      schema: {
        body: conversionBody({
          text: analysisText,
          method: ichiranMethod,
          limit: { type: "integer", minimum: 1, maximum: 5 },
        }),
        summary:
          "Ichiran romanize* JSON: per chunk, the best paths with word info",
        tags: ["ichiran"],
      },
    },
    async (req) => limited(async () => {
      validateOptions({ text: req.body.text }, maxTextLength);
      const engine = await ichiranEngine();
      return {
        result: await romanizeStar(engine.store, engine.source, req.body.text, {
          method: ROMANIZATION_METHODS[req.body.method ?? "hepburn-traditional"],
          limit: req.body.limit ?? 1,
        }),
      };
    }),
  );
  app.post<{ Body: { text: string; method?: string; info?: boolean } }>(
    "/v1/ichiran/romanize",
    {
      schemaErrorFormatter: analysisValidationError,
      schema: {
        body: conversionBody({
          text: analysisText,
          method: ichiranMethod,
          info: { type: "boolean" },
        }),
        summary: "Ichiran romanize: sentence romanization and word info",
        tags: ["ichiran"],
      },
    },
    async (req) => limited(async () => {
      validateOptions({ text: req.body.text }, maxTextLength);
      const engine = await ichiranEngine();
      const r = await ichiranRomanize(engine.store, engine.source, req.body.text, {
        method: ROMANIZATION_METHODS[req.body.method ?? "hepburn-traditional"],
        withInfo: req.body.info ?? false,
      });
      return {
        romanization: r.text,
        ...(req.body.info
          ? { info: r.info.map(([word, gloss]) => ({ word, gloss })) }
          : {}),
      };
    }),
  );
  app.get<{ Querystring: { text: string; reading?: string; root?: string } }>(
    "/v1/ichiran/word",
    {
      schema: {
        querystring: {
          type: "object",
          additionalProperties: false,
          required: ["text"],
          properties: {
            text: shortText,
            reading: shortText,
            root: { type: "string", enum: ["true", "false"] },
          },
        },
        summary: "Ichiran find-word-info-json: all readings of one word",
        tags: ["ichiran"],
      },
    },
    async (req) => {
      const engine = await ichiranEngine();
      return {
        items: await limited(() =>
          findWordInfoJson(engine, req.query.text, {
            reading: req.query.reading,
            rootOnly: req.query.root === "true",
          }),
        ),
      };
    },
  );
  app.get<{ Params: { char: string } }>(
    "/v1/ichiran/kanji/:char",
    {
      schema: {
        params: {
          type: "object",
          required: ["char"],
          properties: { char: { type: "string", minLength: 1, maxLength: 2 } },
        },
        summary: "Ichiran kanji-info-json with reading statistics",
        tags: ["ichiran"],
      },
    },
    async (req) => {
      if (Array.from(req.params.char).length !== 1)
        throw new YomichiError("INVALID_KANJI", "Supply one kanji character.");
      const info = await kanjiInfo(await ichiranEngine(), req.params.char);
      if (!info) throw new YomichiError("NOT_FOUND", "Kanji not found.", 404);
      return info;
    },
  );
  app.post<{ Body: { word: string; reading: string } }>(
    "/v1/ichiran/match-readings",
    {
      schema: {
        body: conversionBody({ word: shortText, reading: shortText }, [
          "word",
          "reading",
        ]),
        summary: "Ichiran match-readings-json: kanji/reading alignment",
        tags: ["ichiran"],
      },
    },
    async (req) => {
      const engine = await ichiranEngine();
      return {
        items: await limited(() =>
          matchReadingsInfo(engine, req.body.word, req.body.reading),
        ),
      };
    },
  );
  return app;
}
