# scrapingrabbit

Node.js and TypeScript client for the [ScrapingRabbit](https://scrapingrabbit.com) web data API: YouTube transcripts and comments, TikTok, Instagram, X, Amazon, Google and SEO data as JSON.

- One method per API endpoint, generated from the API's [OpenAPI file](https://scrapingrabbit.com/openapi.json), with typed parameters. A scheduled release adds new endpoints as they ship; the exported `ENDPOINTS` lists the ones in your version.
- Zero dependencies. Node 18+, ESM and CommonJS.
- Rate limits (`429`), server errors and network errors are retried; refusals are not. When the API says how long to wait (`Retry-After`), the client waits exactly that long, or throws at once if it is more than 30 seconds. The per-minute limit says 60 seconds, so handle `RATE_LIMITED` yourself with `error.retryAfter`.
- You pay only for successful calls. Failed calls are free, and so is a 404 (not found). A successful call with an empty result, such as a profile without posts, is charged like any other. So retrying a failed call is safe.
- New accounts get 1,000 free credits and a first key, no card needed: [scrapingrabbit.com/login](https://scrapingrabbit.com/login).

## Install

```bash
npm install scrapingrabbit
```

## Use

```ts
import { ScrapingRabbit, ScrapingRabbitError } from "scrapingrabbit";

const client = new ScrapingRabbit(); // reads SCRAPINGRABBIT_API_KEY, or pass { apiKey: "sr_live_..." }

try {
  const transcript = await client.youtubeTranscript({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
  console.log(transcript.language, transcript.transcript.length, "lines");
} catch (error) {
  if (error instanceof ScrapingRabbitError) console.log(error.code, error.status); // e.g. UPSTREAM_NOT_FOUND when a video has no captions
  else throw error;
}
```

CommonJS:

```js
const { ScrapingRabbit } = require("scrapingrabbit");
```

Each method resolves to the answer's `data`. It is typed `any` by default; pass your own type if you want one:

```ts
const page = await client.youtubeCommentExtractor<{ pagination: { next_page_token?: string } }>({ url: videoUrl });
const more = await client.youtubeCommentExtractor({ url: videoUrl, next_page_token: page.pagination.next_page_token });
```

## Options

```ts
new ScrapingRabbit({
  apiKey: "sr_live_...",   // default: process.env.SCRAPINGRABBIT_API_KEY
  timeoutMs: 90_000,       // per call
  maxRetries: 2,           // for 429, 5xx and network errors
});

await client.accountCredits({ signal: AbortSignal.timeout(5_000) }); // per-call signal or timeoutMs
```

Keep the key on your server. Anyone who can read it can spend your credits.

## Errors

`ScrapingRabbitError` has `.code` (for example `RATE_LIMITED`, `PAYMENT_REQUIRED`, `INVALID_PARAMETERS`, `TIMEOUT`, `NETWORK_ERROR`), `.status` and `.retryAfter` (seconds). The full list is in the [docs](https://scrapingrabbit.com/docs).

## Endpoint list

`ENDPOINTS` describes every endpoint (method name, path, description, credits, and its string parameters), so you can build agent tools or forms without copying the API reference:

```ts
import { ENDPOINTS } from "scrapingrabbit";

for (const endpoint of ENDPOINTS) console.log(endpoint.name, endpoint.credits, endpoint.params.map((p) => p.name));
```

## Also available

[Python client](https://github.com/scrapingrabbit/scrapingrabbit-python) · [MCP server](https://github.com/scrapingrabbit/scrapingrabbit-mcp) · [Agent skill](https://github.com/scrapingrabbit/scrapingrabbit-skills) · [Examples](https://github.com/scrapingrabbit/scrapingrabbit-examples) · [LangChain](https://github.com/scrapingrabbit/langchain-scrapingrabbit) · [LlamaIndex](https://github.com/scrapingrabbit/llama-index-tools-scrapingrabbit) · [CrewAI](https://github.com/scrapingrabbit/crewai-scrapingrabbit) · [n8n and LangChain.js](https://github.com/scrapingrabbit/scrapingrabbit-integrations)

## Develop

```bash
npm run generate   # refresh src/methods.generated.ts from the live OpenAPI file, then commit it
npm run build
npm test           # runs the built client against a local fake API
```

Release: bump `version` in package.json, then push a matching tag (`npm version patch && git push --follow-tags`). The publish workflow uses npm trusted publishing, so no token is stored.

## License

MIT
