# About Yomichi · よみち

Yomichi is an open-source Japanese text analyzer for reading apps, language-learning tools, and document workflows. It finds word boundaries in Japanese text and uses dictionary data to show kana readings, romaji, definitions, and conjugation details. For example, it can connect `食べました` to the dictionary form `食べる`.

## What you can build

- **Reading tools** that add kana or romaji above words and display dictionary entries on tap. Token offsets point back to the original text for accurate highlighting.
- **Study materials** that explain inflected forms, show verb paradigms, and look up kanji readings.
- **Passage and batch workflows** that analyze reading passages, exam questions, or collections of sentences and receive a result for each segment.

## Get started

Yomichi runs on TypeScript and PostgreSQL. Its Ichiran engine can read an existing Ichiran database or use a dataset built from JMdict. Try it in the self-hosted Playground, or integrate it through the HTTP API, TypeScript client, or CLI.

[Quick start](README.md#quick-start) · [API and batch analysis](README.md#api) · [Ichiran engine](docs/ICHIRAN-PORT.md)

Yomichi is in alpha. The code is [MIT-licensed](LICENSE), and dictionary data has its own [licensing and attribution terms](NOTICE.md).
