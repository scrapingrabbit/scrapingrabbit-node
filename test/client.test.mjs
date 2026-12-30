// Runs the built client (dist/) against a local HTTP server that plays the API. Run `npm run build` first.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { getEventListeners } from "node:events";
import { inspect } from "node:util";
import { ScrapingRabbit, ScrapingRabbitError, METHOD_NAMES, ENDPOINTS } from "../dist/esm/index.js";

const KEY = "sr_live_test_key";
let server;
let baseUrl;
let requests = [];
let replies = []; // queue of { status, body, headers }; the last one repeats

before(async () => {
  server = createServer((req, res) => {
    requests.push({ url: req.url, headers: req.headers });
    const reply = replies.length > 1 ? replies.shift() : replies[0];
    res.writeHead(reply.status, { "content-type": "application/json", ...(reply.headers ?? {}) });
    res.end(typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/v1`;
});
after(() => server.close());

const reset = (...queue) => {
  requests = [];
  replies = queue;
};
const client = (options = {}) => new ScrapingRabbit({ apiKey: KEY, baseUrl, ...options });

test("returns the envelope's data and sends the key only as a header", async () => {
  reset({ status: 200, body: { success: true, message: "ok", data: { videoId: "abc", transcript: [1, 2] } } });
  const data = await client().youtubeTranscript({ url: "https://youtu.be/abc" });
  assert.deepEqual(data, { videoId: "abc", transcript: [1, 2] });
  assert.equal(requests.length, 1);
  assert.equal(requests[0].headers["x-api-key"], KEY);
  assert.ok(!requests[0].url.includes(KEY), "key must not be in the URL");
  assert.equal(requests[0].url, "/v1/youtube/transcript?url=https%3A%2F%2Fyoutu.be%2Fabc");
});

test("drops empty optional parameters", async () => {
  reset({ status: 200, body: { success: true, data: {} } });
  await client().youtubeCommentExtractor({ url: "u", next_page_token: "" });
  await client().youtubeCommentExtractor({ url: "u", next_page_token: undefined });
  assert.equal(requests[0].url, "/v1/youtube/comments?url=u");
  assert.equal(requests[1].url, "/v1/youtube/comments?url=u");
});

test("a refusal throws ScrapingRabbitError with code and status, without retrying", async () => {
  reset({ status: 400, body: { success: false, code: "INVALID_PARAMETERS", message: "url is required" } });
  await assert.rejects(client().youtubeTranscript({ url: "x" }), (error) => {
    assert.ok(error instanceof ScrapingRabbitError);
    assert.equal(error.code, "INVALID_PARAMETERS");
    assert.equal(error.status, 400);
    assert.equal(error.message, "INVALID_PARAMETERS: url is required");
    return true;
  });
  assert.equal(requests.length, 1);
});

test("success:false inside a 200 is still an error", async () => {
  reset({ status: 200, body: { success: false, code: "UPSTREAM_NOT_FOUND", message: "no captions" } });
  await assert.rejects(client().youtubeTranscript({ url: "x" }), { code: "UPSTREAM_NOT_FOUND", status: 200 });
});

test("429 is retried after Retry-After, then succeeds", async () => {
  reset(
    { status: 429, body: { success: false, code: "RATE_LIMITED", message: "slow down" }, headers: { "retry-after": "0" } },
    { status: 200, body: { success: true, data: { ok: 1 } } },
  );
  assert.deepEqual(await client().accountCredits(), { ok: 1 });
  assert.equal(requests.length, 2);
});

test("gives up after maxRetries and reports the last error", async () => {
  reset({ status: 429, body: { success: false, code: "RATE_LIMITED", message: "slow down" }, headers: { "retry-after": "0" } });
  await assert.rejects(client({ maxRetries: 2 }).accountCredits(), { code: "RATE_LIMITED", status: 429, retryAfter: 0 });
  assert.equal(requests.length, 3);
});

test("a non-JSON server error becomes UNKNOWN with the HTTP status", async () => {
  reset({ status: 502, body: "<html>bad gateway</html>" });
  await assert.rejects(client({ maxRetries: 0 }).accountCredits(), { code: "UNKNOWN", status: 502, message: "UNKNOWN: HTTP 502" });
});

test("missing key fails fast with a pointer to a free key", () => {
  const saved = process.env.SCRAPINGRABBIT_API_KEY;
  delete process.env.SCRAPINGRABBIT_API_KEY;
  try {
    assert.throws(() => new ScrapingRabbit({ baseUrl }), { code: "MISSING_API_KEY" });
  } finally {
    if (saved !== undefined) process.env.SCRAPINGRABBIT_API_KEY = saved;
  }
});

test("reads the key from SCRAPINGRABBIT_API_KEY", async () => {
  const saved = process.env.SCRAPINGRABBIT_API_KEY;
  process.env.SCRAPINGRABBIT_API_KEY = "sr_live_from_env";
  try {
    reset({ status: 200, body: { success: true, data: {} } });
    await new ScrapingRabbit({ baseUrl }).accountCredits();
    assert.equal(requests[0].headers["x-api-key"], "sr_live_from_env");
  } finally {
    if (saved === undefined) delete process.env.SCRAPINGRABBIT_API_KEY;
    else process.env.SCRAPINGRABBIT_API_KEY = saved;
  }
});

test("timeout is reported as TIMEOUT and not retried", async () => {
  const slow = createServer(() => {}); // never answers
  await new Promise((resolve) => slow.listen(0, "127.0.0.1", resolve));
  try {
    const c = new ScrapingRabbit({ apiKey: KEY, baseUrl: `http://127.0.0.1:${slow.address().port}`, timeoutMs: 100 });
    await assert.rejects(c.accountCredits(), { code: "TIMEOUT" });
  } finally {
    slow.closeAllConnections();
    slow.close();
  }
});

test("an unreachable host is NETWORK_ERROR", async () => {
  const c = new ScrapingRabbit({ apiKey: KEY, baseUrl: "http://127.0.0.1:1", maxRetries: 0 });
  await assert.rejects(c.accountCredits(), { code: "NETWORK_ERROR" });
});

test("the caller's AbortSignal cancels the call", async () => {
  reset({ status: 200, body: { success: true, data: {} } });
  const controller = new AbortController();
  controller.abort(new Error("cancelled by caller"));
  await assert.rejects(client().accountCredits({ signal: controller.signal }), /cancelled by caller/);
});

// A server that sends headers and then never finishes the body.
async function stallingServer() {
  const stall = createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.write('{"success":true,');
  });
  await new Promise((resolve) => stall.listen(0, "127.0.0.1", resolve));
  return { stall, url: `http://127.0.0.1:${stall.address().port}` };
}
const stop = (srv) => {
  srv.closeAllConnections();
  srv.close();
};

test("cancelling while the body downloads rejects with the caller's reason, not UNKNOWN", async () => {
  const { stall, url } = await stallingServer();
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error("cancelled mid-body")), 100);
    await assert.rejects(new ScrapingRabbit({ apiKey: KEY, baseUrl: url }).accountCredits({ signal: controller.signal }), /cancelled mid-body/);
  } finally {
    stop(stall);
  }
});

test("a timeout while the body downloads is TIMEOUT, not UNKNOWN", async () => {
  const { stall, url } = await stallingServer();
  try {
    await assert.rejects(new ScrapingRabbit({ apiKey: KEY, baseUrl: url, timeoutMs: 150 }).accountCredits(), { code: "TIMEOUT" });
  } finally {
    stop(stall);
  }
});

test("a reused signal does not collect abort listeners", async () => {
  reset({ status: 200, body: { success: true, data: {} } });
  const controller = new AbortController();
  const c = client();
  for (let i = 0; i < 20; i++) await c.accountCredits({ signal: controller.signal });
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
});

test("cancelling during a retry wait stops at once", async () => {
  reset({ status: 503, body: { success: false, code: "UNAVAILABLE", message: "down" } });
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error("cancelled while waiting")), 50);
  const started = Date.now();
  await assert.rejects(client().accountCredits({ signal: controller.signal }), /cancelled while waiting/);
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
});

test("a gateway 504 (slow route already used its time) is not retried", async () => {
  reset({ status: 504, body: { success: false, code: "GATEWAY_TIMEOUT", message: "retry or use async" } });
  await assert.rejects(client().accountCredits(), { code: "GATEWAY_TIMEOUT", status: 504 });
  assert.equal(requests.length, 1);
});

test("a Retry-After longer than 30 s is handed to the caller instead of retrying early", async () => {
  reset({ status: 429, body: { success: false, code: "RATE_LIMITED", message: "slow down" }, headers: { "retry-after": "120" } });
  await assert.rejects(client().accountCredits(), { code: "RATE_LIMITED", retryAfter: 120 });
  assert.equal(requests.length, 1);
});

test("a busy API (503) is asked again after its Retry-After, not sooner, and a long one goes to the caller", async () => {
  const busy = (seconds) => ({ status: 503, body: { success: false, code: "SERVICE_UNAVAILABLE", message: "busy" }, headers: { "retry-after": seconds } });
  reset(busy("2"), { status: 200, body: { success: true, data: { ok: 1 } } });
  const started = Date.now();
  assert.deepEqual(await client().accountCredits(), { ok: 1 });
  assert.ok(Date.now() - started >= 1_990, `waited ${Date.now() - started} ms`);
  reset(busy("600"));
  await assert.rejects(client().accountCredits(), { code: "SERVICE_UNAVAILABLE", status: 503, retryAfter: 600 });
  assert.equal(requests.length, 1);
});

test("every endpoint has a method, and CommonJS require works", () => {
  // A floor, not an exact count: the scheduled release adds endpoints without a person editing this file.
  assert.ok(METHOD_NAMES.length >= 144, `only ${METHOD_NAMES.length} methods`);
  const instance = client();
  for (const name of METHOD_NAMES) assert.equal(typeof instance[name], "function", name);
  const cjs = createRequire(import.meta.url)("../dist/cjs/index.js");
  assert.equal(typeof cjs.ScrapingRabbit, "function");
  assert.equal(new cjs.ScrapingRabbit({ apiKey: KEY }).youtubeTranscript.name, "youtubeTranscript");
});

test("ENDPOINTS describes every method, with its path, credits and string params", () => {
  assert.deepEqual(ENDPOINTS.map((e) => e.name), [...METHOD_NAMES]);
  for (const endpoint of ENDPOINTS) {
    assert.match(endpoint.path, /^\/[a-z0-9/_-]+$/, endpoint.name);
    assert.equal(typeof endpoint.description, "string", endpoint.name);
    assert.ok(Number.isInteger(endpoint.credits) && endpoint.credits >= 0, endpoint.name);
    for (const param of endpoint.params) {
      assert.equal(typeof param.name, "string", endpoint.name);
      assert.equal(typeof param.required, "boolean", endpoint.name);
    }
  }
  const transcript = ENDPOINTS.find((e) => e.name === "youtubeTranscript");
  assert.ok(transcript.params.some((p) => p.required), "youtubeTranscript has a required param");
});

test("the CommonJS build exports ENDPOINTS too", () => {
  const cjs = createRequire(import.meta.url)("../dist/cjs/index.js");
  assert.equal(cjs.ENDPOINTS.length, METHOD_NAMES.length);
});

// Which keys a client takes, that no error text repeats one, and that a redirect is not followed.
const MADE_UP = "sr_live_not-a-real-key-0123456789";
const textsOf = (error) => [error.message, error.stack, String(error.code), inspect(error, { depth: 10, showHidden: true })].join("\n");
const refusedWithoutKey = (error) => {
  assert.ok(error instanceof ScrapingRabbitError, String(error?.name));
  assert.ok(!textsOf(error).includes(MADE_UP) && !textsOf(error).includes("second-half"), "the error repeats the key");
  return true;
};
async function errorOf(promise) {
  let caught;
  await assert.rejects(promise, (error) => refusedWithoutKey((caught = error)));
  return caught;
}

test("white space around the key is ignored", async () => {
  reset({ status: 200, body: { success: true, data: {} } });
  for (const apiKey of [`${MADE_UP}\n`, `  ${MADE_UP}\r\n`, `\t${MADE_UP} `]) {
    await client({ apiKey }).accountCredits();
    assert.equal(requests.at(-1).headers["x-api-key"], MADE_UP);
  }
  assert.throws(() => client({ apiKey: " \n " }), { code: "MISSING_API_KEY" });
});

test("a key with a character no key has is refused when the client is made", () => {
  const saved = process.env.SCRAPINGRABBIT_API_KEY;
  try {
    for (const broken of ["\n", "\r\n", "\0", "\u007f", " ", "\u201d", "\u200b", "\u00e9"]) {
      const apiKey = `${MADE_UP}${broken}second-half`;
      assert.throws(() => client({ apiKey }), (error) => refusedWithoutKey(error) && error.code === "INVALID_API_KEY");
      if (broken === "\0") continue; // an environment variable cannot hold it
      process.env.SCRAPINGRABBIT_API_KEY = apiKey;
      assert.throws(() => new ScrapingRabbit({ baseUrl }), (error) => refusedWithoutKey(error) && error.code === "INVALID_API_KEY");
    }
  } finally {
    if (saved === undefined) delete process.env.SCRAPINGRABBIT_API_KEY;
    else process.env.SCRAPINGRABBIT_API_KEY = saved;
  }
});

test("no error text holds the key", async () => {
  reset({ status: 400, body: { success: false, code: `BAD ${MADE_UP}`, message: `No such key: ${MADE_UP}` } });
  assert.equal((await errorOf(client({ apiKey: MADE_UP }).accountCredits())).message, "BAD [key]: No such key: [key]");
  for (const wrap of [(text) => new TypeError(text), (text) => text]) {
    const failing = async (_url, { headers }) => {
      throw wrap(`"${headers["x-api-key"]}" is an invalid header value.`);
    };
    const error = await errorOf(client({ apiKey: MADE_UP, fetch: failing, maxRetries: 0 }).accountCredits());
    assert.equal(error.message, 'NETWORK_ERROR: Could not reach the API: "[key]" is an invalid header value.');
  }
});

test("a redirect is not followed and not retried", async () => {
  const elsewhere = [];
  const other = createServer((req, res) => {
    elsewhere.push(req.headers);
    res.end(JSON.stringify({ success: true, data: {} }));
  });
  await new Promise((resolve) => other.listen(0, "127.0.0.1", resolve));
  try {
    for (const status of [301, 302, 303, 307, 308]) {
      reset({ status, body: "", headers: { location: `http://127.0.0.1:${other.address().port}/v1` } });
      const error = await errorOf(client({ apiKey: MADE_UP }).accountCredits());
      assert.deepEqual([error.code, error.status], ["REDIRECT", status]);
      assert.match(error.message, /answered with a redirect, which is not followed/);
      assert.equal(requests.length, 1);
    }
    assert.equal(elsewhere.length, 0);
  } finally {
    stop(other);
  }
});

test("the opaque answer some runtimes give for a redirect is the same error", async () => {
  const opaque = async () => ({ type: "opaqueredirect", status: 0, ok: false, headers: new Headers(), text: async () => "" });
  assert.equal((await errorOf(client({ apiKey: MADE_UP, fetch: opaque }).accountCredits())).code, "REDIRECT");
});
