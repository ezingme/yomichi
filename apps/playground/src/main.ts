import "./style.css";
import { messages, type Locale } from "./i18n.js";
import { YomichiClient } from "../../../packages/client/src/index.js";
import { loadVerbInflections } from "./verb-inflections-view.js";
import { renderIchiran } from "./ichiran-view.js";
import type { IchiranResult } from "../../../packages/core/src/ichiran/index.js";
import type {
  Analysis,
  Token,
  Entry,
  Kanji,
  Romanization,
} from "../../../packages/core/src/types.js";
const apiBase = ((import.meta as any).env.VITE_API_BASE_URL ?? "").replace(
  /\/$/,
  "",
);
const client = new YomichiClient(apiBase);
let locale: Locale = "en",
  mode: "analyze" | "words" | "kanji" | "tools" = "analyze",
  result: Analysis | null = null,
  // Ichiran engine available on the server: analysis is shown as on ichi.moe
  ichiranEngine = false,
  maxTextLength = 500,
  ichiranData: IchiranResult | null = null,
  picks: number[] = [],
  selected = 0,
  busy = false,
  lastRequest: unknown = null,
  lastResponse: unknown = null;
const $ = <T extends HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const t = () => messages[locale];
const el = (tag: string, className = "", text = "") => {
  const n = document.createElement(tag);
  n.className = className;
  n.textContent = text;
  return n;
};
$("app").innerHTML =
  `<header class="header"><a class="brand" href="/" aria-label="Yomichi home"><span class="mark">よ</span><span>yomichi<span class="brand-sub">PLAYGROUND</span></span></a><nav><a id="docs" target="_blank" rel="noreferrer"></a><a href="https://github.com/ezingme/yomichi" id="source" target="_blank" rel="noreferrer"></a><select id="locale" aria-label="Interface language"><option value="en">EN</option><option value="zh">中文</option><option value="ja">日本語</option></select></nav></header>
<main><section class="hero"><div><p class="eyebrow" id="eyebrow"></p><h1 id="title"></h1><p id="intro" class="intro"></p></div><div class="hero-art" aria-hidden="true"><span>読</span><small>よむ · to read</small></div></section>
<section class="input-card"><div class="tabs" role="tablist" aria-label="Tools"><button id="tab-analyze" role="tab" data-mode="analyze"></button><button id="tab-words" role="tab" data-mode="words"></button><button id="tab-kanji" role="tab" data-mode="kanji"></button><button id="tab-tools" role="tab" data-mode="tools"></button></div><form id="form"><div class="tool-settings"><select id="tool" hidden aria-label="Language tool"><option value="romanize"></option><option value="deromanize"></option><option value="numbers"></option><option value="characters"></option><option value="verbs/inflections"></option></select><label id="verb-reading-label" hidden><span id="verb-reading-text"></span><input id="verb-reading" type="text" lang="ja" maxlength="100" /></label><label id="scheme-label" for="scheme"></label><select id="scheme"><option value="hepburn">Hepburn</option><option value="kunrei">Kunrei</option><option value="hepburn-basic">Hepburn · basic</option><option value="hepburn-simple">Hepburn · simple</option><option value="hepburn-passport">Hepburn · passport</option><option value="hepburn-traditional">Hepburn · traditional</option><option value="hepburn-modified">Hepburn · modified</option><option value="kunrei-shiki">Kunrei-shiki</option></select></div><label for="input" id="label"></label><textarea id="input" rows="3" lang="ja" spellcheck="false"></textarea><div class="input-meta"><span id="hint"></span><span id="count">0 / 500</span></div><div class="input-actions"><div class="examples"><span id="examples-label"></span><button type="button" data-example="駅の前で会いましょう。">駅の前で会いましょう。</button><button type="button" data-example="猫は魚を食べました。">猫は魚を食べました。</button></div><button class="primary" id="run" type="submit"></button></div></form></section>
<div id="error" class="error" role="alert" hidden></div><div class="connection"><span class="dot" id="dot"></span><span id="status"></span><span id="version"></span></div>
<section class="results"><div class="result-main"><div class="section-heading"><h2 id="result-title"></h2><span class="badge" id="alpha"></span></div><div id="empty" class="empty"><span class="empty-symbol" aria-hidden="true">文</span><h3 id="empty-title"></h3><p id="empty-note"></p></div><div id="output" hidden><div class="result-controls"><div id="candidates" class="candidate-list" aria-label="Candidates"></div><select id="annotation" aria-label="Annotation"><option value="reading">Reading</option><option value="romaji">Romaji</option></select></div><div id="ichiran" class="im" hidden></div><div id="tokens" class="tokens" lang="ja"></div><div id="lookup"></div><p class="alpha-note" id="alpha-note"></p></div></div><aside id="detail" class="detail"><div class="section-heading"><h2 id="detail-title"></h2><button type="button" id="close" class="close" aria-label="Close details">×</button></div><div id="detail-content"></div></aside></section>
<details class="developer" id="developer"><summary id="developer-title"></summary><div class="developer-header"><code id="endpoint"></code><button id="copy" type="button"></button></div><div class="code-grid"><div><h3 id="request-title"></h3><pre id="request"></pre></div><div><h3 id="response-title"></h3><pre id="response"></pre></div></div></details>
<footer><span>Yomichi · よみち</span><span>Built on open knowledge. <a href="https://www.edrdg.org/" target="_blank" rel="noreferrer">Dictionary data: EDRDG</a></span></footer></main>`;
$("docs").setAttribute("href", apiBase + "/docs");
function translate() {
  document.documentElement.lang = locale;
  for (const [id, key] of Object.entries({
    docs: "docs",
    source: "source",
    eyebrow: "eyebrow",
    title: "title",
    intro: "intro",
    label: "label",
    hint: "hint",
    "examples-label": "examples",
    alpha: "alpha",
    "empty-title": "empty",
    "empty-note": "emptyNote",
    "detail-title": "details",
    "developer-title": "developer",
    "request-title": "request",
    "response-title": "response",
    copy: "copy",
  }))
    $(id).textContent = t()[key as keyof typeof messages.en] as string;
  for (const m of ["analyze", "words", "kanji", "tools"] as const) {
    $("tab-" + m).textContent = t()[m];
    $("tab-" + m).setAttribute("aria-selected", String(mode === m));
  }
  $("tool").hidden = mode !== "tools";
  $("scheme").hidden =
    mode !== "analyze" &&
    !(mode === "tools" && $<HTMLSelectElement>("tool").value === "romanize");
  $("annotation").hidden = mode !== "analyze" || !!ichiranData;
  $("hint").hidden = mode === "tools";
  document.querySelector<HTMLElement>(".examples")!.hidden = mode === "tools";
  $("scheme-label").hidden = $("scheme").hidden;
  $("scheme-label").textContent = t().scheme;
  [t().romanizeTool, t().kanaTool, t().numberTool, t().characterTool, ({ en: "Verb inflections", zh: "动词活用", ja: "動詞の活用" })[locale]].forEach(
    (label, i) => ($<HTMLSelectElement>("tool").options[i].text = label),
  );
  $("verb-reading-label").hidden = mode !== "tools" || $<HTMLSelectElement>("tool").value !== "verbs/inflections";
  $("verb-reading-text").textContent = ({ en: "Reading (optional)", zh: "读音（可选）", ja: "読み（任意）" })[locale];
  $("result-title").textContent =
    mode === "analyze"
      ? t().result
      : mode === "words"
        ? t().wordTitle
        : mode === "tools"
          ? t().tools
          : t().kanjiTitle;
  $("run").textContent = busy ? t().working : t().run;
  $("close").setAttribute("aria-label", t().close);
  $<HTMLTextAreaElement>("input").placeholder =
    mode === "analyze"
      ? t().placeholder
      : mode === "words"
        ? t().searchPlaceholder
        : mode === "tools"
          ? t().toolPlaceholder
          : t().kanjiPlaceholder;
  $<HTMLSelectElement>("annotation").options[0].text = t().reading;
  $<HTMLSelectElement>("annotation").options[1].text = t().romaji;
  if (!result) $("detail-content").textContent = t().select;
  engineNote();
  updateCount();
}
/** The note names the engine that produced the shown analysis. */
function engineNote() {
  $("alpha-note").textContent =
    ichiranData || result?.engineVersion.endsWith("+ichiran")
    ? t().ichiranNote
    : t().alphaNote;
}
function reset() {
  $("lookup").replaceChildren();
  result = null;
  ichiranData = null;
  picks = [];
  $("ichiran").hidden = true;
  $("ichiran").replaceChildren();
  for (const id of ["tokens", "candidates", "lookup"]) $(id).hidden = false;
  document.querySelector(".results")!.classList.remove("wide");
  selected = 0;
  $("output").hidden = true;
  $("empty").hidden = false;
  $("error").hidden = true;
  $("detail").classList.remove("open");
  $("detail-content").textContent = t().select;
}
async function status() {
  try {
    const r = await fetch(apiBase + "/readyz", {
      signal: AbortSignal.timeout(5000),
    });
    const d = await r.json();
    // when nothing can analyze, say why (e.g. "run npm run db:migrate")
    const reason = d.ready ? "" : Object.values(d.errors ?? {}).map((e: any) => e.message)[0];
    $("status").textContent = d.ready ? t().ready : t().offline + (reason ? ` — ${reason}` : "");
    $("dot").classList.toggle("online", !!d.ready);
    $("version").textContent =
      d.ichiran?.version ?? d.dictionary?.version ?? "";
    ichiranEngine = !!d.ichiran;
    const reportedLimit = d.limits?.maxTextLength;
    if (Number.isSafeInteger(reportedLimit) && reportedLimit > 0) {
      maxTextLength = reportedLimit;
      updateCount();
    }
  } catch {
    $("status").textContent = t().offline;
  }
}
function showDetail(token: Token, opener: HTMLElement) {
  const box = $("detail-content");
  box.replaceChildren();
  box.append(
    el("p", "detail-reading", token.reading ?? ""),
    el("h3", "detail-word", token.surface),
  );
  if (token.kind !== "word") {
    box.append(
      el("p", "muted", token.kind === "unknown" ? t().unknown : t().separator),
    );
  } else {
    box.append(
      el("p", "pos", token.pos.join(" · ")),
      el("h4", "", t().lemma),
      el("p", "lemma", token.lemma ?? ""),
    );
    if (token.conjugationSteps.length) {
      box.append(el("h4", "", t().conjugation));
      for (const s of token.conjugationSteps) box.append(el("span", "step", s));
    }
    if (token.senses.length) {
      box.append(el("h4", "", t().meaning));
      const list = el("ol");
      for (const s of token.senses) {
        const item = el("li");
        for (const g of s.glosses)
          item.append(el("span", "gloss", `${g.text} (${g.language})`));
        list.append(item);
      }
      box.append(list);
    }
    if (token.components.length) {
      box.append(el("h4", "", t().components));
      for (const component of token.components) {
        const button = el(
          "button",
          "alt-word",
          component.surface +
            (component.reading ? ` · ${component.reading}` : ""),
        );
        button.onclick = () => showDetail(component, opener);
        box.append(button);
      }
    }
    if (token.alternatives.length) {
      box.append(el("h4", "", t().alternatives));
      for (const a of token.alternatives) {
        const button = el("button", "alt-word", `${a.lemma} · ${a.reading}`);
        button.addEventListener("click", async () => {
          try {
            // /v1/words needs import:jmdict; without it, show the lexeme alone
            const e = await client.word(a.entryId).catch(() => null);
            showDetail(
              {
                ...token,
                lemma: a.lemma,
                reading: a.reading,
                entryId: a.entryId,
                pos: a.pos,
                conjugationSteps: a.conjugationSteps,
                senses: e
                  ? a.senseIndices.map((i) => e.senses[i]).filter(Boolean)
                  : [],
                alternatives: [],
              },
              opener,
            );
          } catch (e) {
            showError(e);
          }
        });
        box.append(button);
      }
    }
  }
  $("detail").classList.add("open");
  $("close").onclick = () => {
    $("detail").classList.remove("open");
    opener.focus();
  };
  if (matchMedia("(max-width: 760px)").matches) $("close").focus();
}
function renderAnalysis() {
  if (!result) return;
  $("lookup").replaceChildren();
  $("tokens").replaceChildren();
  $("candidates").replaceChildren();
  result.candidates.forEach((_c, i) => {
    const b = el(
      "button",
      i === selected ? "candidate active" : "candidate",
      `${t().candidate} ${i + 1}`,
    );
    b.setAttribute("aria-pressed", String(i === selected));
    b.onclick = () => {
      selected = i;
      renderAnalysis();
    };
    $("candidates").append(b);
  });
  for (const token of result.candidates[selected].tokens) {
    if (token.kind === "separator") {
      $("tokens").append(document.createTextNode(token.surface));
      continue;
    }
    const b = el("button", "token " + token.kind);
    const ruby = el("ruby", "", token.surface);
    ruby.append(
      el(
        "rt",
        "",
        ($<HTMLSelectElement>("annotation").value === "reading"
          ? token.reading
          : token.romanization) ?? "—",
      ),
    );
    b.append(ruby);
    b.setAttribute(
      "aria-label",
      `${token.surface}, ${token.reading ?? t().unknown}`,
    );
    b.onclick = () => {
      document
        .querySelectorAll(".token.selected")
        .forEach((n) => n.classList.remove("selected"));
      b.classList.add("selected");
      showDetail(token, b);
    };
    $("tokens").append(b);
  }
  engineNote();
}
function wordCard(e: Entry) {
  const card = el("article", "word-card");
  card.append(
    el("h3", "", e.spellings.join(" / ") || e.readings[0]?.text || ""),
    el("p", "detail-reading", e.readings.map((r) => r.text).join(" · ")),
  );
  for (const s of e.senses)
    card.append(
      el("p", "", s.glosses.map((g) => `${g.text} (${g.language})`).join("; ")),
    );
  return card;
}
/** Yomichi scheme names to Ichiran methods ("hepburn" is Ichiran's default). */
function ichiranMethod(scheme: Romanization): string {
  return scheme === "hepburn"
    ? "hepburn-traditional"
    : scheme === "kunrei" || scheme === "kunrei-shiki"
      ? "kunrei-siki"
      : scheme;
}
function renderIchiranView() {
  if (!ichiranData) return;
  for (const id of ["tokens", "candidates", "lookup", "annotation"]) $(id).hidden = true;
  document.querySelector(".results")!.classList.add("wide");
  $("ichiran").hidden = false;
  renderIchiran(
    $("ichiran"),
    ichiranData,
    picks,
    t().im,
    async (text) => (await client.ichiranWord(text)).items,
    (part, path) => {
      picks[part] = path;
      renderIchiranView();
      $("ichiran").querySelectorAll<HTMLElement>(".im-part-text")[
        ichiranData!.parts.slice(0, part).filter((p) => p.type === "word").length
      ]?.focus();
    },
  );
  engineNote();
}
// close segmentation menus when clicking elsewhere
document.addEventListener("click", (ev) => {
  if ((ev.target as HTMLElement).closest?.(".im-part")) return;
  document.querySelectorAll<HTMLElement>(".im-picks").forEach((m) => (m.hidden = true));
  document.querySelectorAll(".im-part-text").forEach((b) => b.setAttribute("aria-expanded", "false"));
});
function showError(e: unknown) {
  $("error").hidden = false;
  $("error").textContent =
    `${t().error} ${e instanceof Error ? e.message : ""}`;
}
$("form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (busy) return;
  const text = $<HTMLTextAreaElement>("input").value;
  if (!text.trim()) {
    $<HTMLTextAreaElement>("input").focus();
    return;
  }
  const max = inputLimit();
  if (Array.from(text).length > max) {
    showError(new Error(t().tooLong(max)));
    return;
  }
  reset();
  busy = true;
  $<HTMLButtonElement>("run").disabled = true;
  translate();
  try {
    const tool = $<HTMLSelectElement>("tool").value;
    const scheme = $<HTMLSelectElement>("scheme").value as Romanization;
    const useIchiran = mode === "analyze" && ichiranEngine;
    const path =
      useIchiran
        ? "/v1/ichiran/analyze"
        : mode === "analyze"
        ? "/v1/analyze"
        : mode === "words"
          ? `/v1/words/search?q=${encodeURIComponent(text.trim())}`
          : mode === "tools"
            ? `/v1/${tool}`
            : `/v1/kanji/${encodeURIComponent(text.trim())}`;
    lastRequest =
      useIchiran
        ? { text, limit: 5, method: ichiranMethod(scheme) }
        : mode === "analyze"
        ? { text, limit: 5, romanization: scheme }
        : mode === "tools" && tool === "verbs/inflections"
          ? { word: text.trim(), ...($<HTMLInputElement>("verb-reading").value.trim() ? { reading: $<HTMLInputElement>("verb-reading").value.trim() } : {}) }
        : mode === "tools"
          ? {
              text,
              ...(tool === "romanize"
                ? { romanization: scheme, mode: "kana" }
                : {}),
            }
          : null;
    $("endpoint").textContent =
      (lastRequest ? "POST " : "GET ") + apiBase + path;
    if (useIchiran) {
      const { text: q, ...options } = lastRequest as { text: string; method: any; limit: number };
      ichiranData = await client.ichiranAnalyze(q, options);
      lastResponse = ichiranData;
      picks = ichiranData.parts.map(() => 0);
      renderIchiranView();
    } else if (mode === "analyze") {
      result = await client.analyze(lastRequest as any);
      lastResponse = result;
      renderAnalysis();
    } else {
      $("tokens").replaceChildren();
      $("candidates").replaceChildren();
      $("lookup").replaceChildren();
      if (mode === "tools" && tool === "verbs/inflections") {
        const card = el("article", "verb-inflections");
        $("lookup").append(card);
        await loadVerbInflections(card, client, lastRequest as { word: string; reading?: string }, locale, (request, response) => {
          if (!card.isConnected) return;
          lastRequest = request; lastResponse = response;
          $("request").textContent = JSON.stringify(request, null, 2);
          $("response").textContent = JSON.stringify(response, null, 2);
        });
      } else if (mode === "tools") {
        const response =
          tool === "romanize"
            ? await client.romanize(text, scheme, "kana")
            : tool === "deromanize"
              ? await client.deromanize(text)
              : tool === "numbers"
                ? await client.numbers(text)
                : await client.characters(text);
        lastResponse = response;
        const card = el("article", "word-card");
        if ("romanization" in response)
          card.append(el("h3", "", response.romanization));
        else if ("canonical" in response) {
          card.append(
            el("h3", "", response.canonical),
            el("p", "detail-reading", response.katakana.join(" · ")),
            el("p", "", response.hiragana.join(" · ")),
          );
        } else if ("kanji" in response) {
          card.append(
            el("h3", "", response.kanji),
            el("p", "detail-reading", response.reading),
            el("p", "", response.value),
          );
        } else
          card.append(
            el("h3", "", response.normalized),
            el("pre", "", JSON.stringify(response, null, 2)),
          );
        $("lookup").append(card);
      } else if (mode === "words") {
        const r = await client.search(text.trim());
        lastResponse = r;
        if (!r.items.length)
          $("lookup").append(el("p", "muted", t().noResults));
        r.items.forEach((e) => $("lookup").append(wordCard(e)));
      } else {
        const k: Kanji = await client.kanji(text.trim());
        lastResponse = k;
        const card = el("article", "word-card");
        card.append(
          el("h3", "kanji-glyph", k.character),
          el(
            "p",
            "",
            `${t().strokes}: ${k.strokeCounts.join(", ")} · ${t().grade}: ${k.grade ?? "—"} · ${t().frequency}: ${k.frequency ?? "—"}`,
          ),
        );
        card.append(
          el(
            "p",
            "detail-reading",
            k.readings.map((r) => `${r.text} (${r.type})`).join(" · "),
          ),
          el(
            "p",
            "",
            k.meanings.map((m) => `${m.text} (${m.language})`).join("; "),
          ),
        );
        $("lookup").append(card);
      }
    }
    $("output").hidden = false;
    $("empty").hidden = true;
    $("request").textContent = lastRequest
      ? JSON.stringify(lastRequest, null, 2)
      : path;
    $("response").textContent = JSON.stringify(lastResponse, null, 2);
    $("output").setAttribute("aria-live", "polite");
  } catch (e) {
    showError(e);
  } finally {
    busy = false;
    $<HTMLButtonElement>("run").disabled = false;
    translate();
  }
});
$("locale").addEventListener("change", () => {
  locale = $<HTMLSelectElement>("locale").value as Locale;
  translate();
  if (result) renderAnalysis();
  if (ichiranData) renderIchiranView();
  void status();
});
for (const button of document.querySelectorAll<HTMLButtonElement>(
  "[data-mode]",
))
  button.onclick = () => {
    if (busy) return;
    mode = button.dataset.mode as typeof mode;
    reset();
    translate();
  };
for (const button of document.querySelectorAll<HTMLButtonElement>(
  "[data-example]",
))
  button.onclick = () => {
    if (busy) return;
    mode = "analyze";
    $<HTMLTextAreaElement>("input").value = button.dataset.example!;
    updateCount();
    translate();
    $<HTMLFormElement>("form").requestSubmit();
  };
function inputLimit() {
  const isConversion = mode === "tools" && $<HTMLSelectElement>("tool").value === "romanize";
  return mode === "analyze" || isConversion ? maxTextLength : 500;
}
function updateCount() {
  $("count").textContent =
    Array.from($<HTMLTextAreaElement>("input").value).length + " / " + inputLimit();
}
$("input").addEventListener("input", updateCount);
$("input").addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter")
    $<HTMLFormElement>("form").requestSubmit();
});
$("annotation").addEventListener("change", renderAnalysis);
$("tool").addEventListener("change", () => {
  reset();
  translate();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("close").click();
});
$("copy").onclick = async () => {
  const endpoint = $("endpoint").textContent ?? "";
  const quote = (v: string) => "'" + v.replace(/'/g, "'\\''") + "'";
  const url = endpoint.replace(/^(POST|GET) /, "");
  const command = `curl ${quote(url.startsWith("/") ? location.origin + url : url)}${lastRequest ? ` -H 'Content-Type: application/json' --data ${quote(JSON.stringify(lastRequest))}` : ""}`;
  try {
    await navigator.clipboard.writeText(command);
    $("copy").textContent = t().copied;
  } catch {
    showError(new Error("Clipboard unavailable. Copy from the request panel."));
  }
};
translate();
$("status").textContent = t().status;
$("detail-content").textContent = t().select;
void status();
