// Runs the built client (dist/) against a local HTTP server that plays the API. Run `npm run build` first.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { getEventListeners } from "node:events";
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
