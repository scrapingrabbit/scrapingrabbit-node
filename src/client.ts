import { Methods, type RequestOptions } from "./methods.generated.js";

export const DEFAULT_BASE_URL = "https://api.scrapingrabbit.com/v1";
// Longer than the API's slowest route class (70 s at the gateway), so the API's own answer arrives first.
const DEFAULT_TIMEOUT_MS = 90_000;
const MAX_WAIT_MS = 30_000;

export interface ClientOptions {
  /** Defaults to the SCRAPINGRABBIT_API_KEY environment variable. */
  apiKey?: string;
  baseUrl?: string;
  /** Per-call timeout in milliseconds. Default 90000. */
  timeoutMs?: number;
  /** Retries for rate limits (429), server errors (5xx) and network errors. Default 2. */
  maxRetries?: number;
  /** Custom fetch (tests, proxies). Defaults to the global fetch (Node 18+). */
  fetch?: typeof fetch;
}

/** The API refused or failed a call. Failed calls are not charged. */
export class ScrapingRabbitError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  readonly retryAfter: number | undefined;

  constructor(message: string, code = "UNKNOWN", status?: number, retryAfter?: number) {
    super(`${code}: ${message}`);
    this.name = "ScrapingRabbitError";
    this.code = code;
    this.status = status;
    this.retryAfter = retryAfter;
  }
}

const backoff = (attempt: number) => Math.min(1000 * 2 ** attempt, MAX_WAIT_MS);

/** Waits `ms`, or rejects with the signal's reason the moment it aborts. */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Milliseconds to wait before retrying, or undefined to give up. Refusals (4xx other than 429) are final. */
function retryDelay(error: ScrapingRabbitError, attempt: number): number | undefined {
  if (error.code === "NETWORK_ERROR") return backoff(attempt);
  if (error.status === 429) {
    if (error.retryAfter === undefined) return backoff(attempt);
    // Retrying sooner than the server asked only earns another 429; past our cap, the caller decides.
    return error.retryAfter * 1000 <= MAX_WAIT_MS ? error.retryAfter * 1000 : undefined;
  }
  // A 504 means a slow route already used its full time at the gateway, so repeating it rarely helps.
  if (error.status !== undefined && error.status >= 500 && error.status !== 504) return backoff(attempt);
  return undefined;
}

/**
 * Aborts when either signal does (AbortSignal.any needs Node 20.3; this package supports Node 18).
 * Call `cleanup` when done, or a signal reused across calls collects one listener per call.
 */
function eitherSignal(a: AbortSignal, b: AbortSignal): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const added: Array<[AbortSignal, () => void]> = [];
  for (const source of [a, b]) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    const onAbort = () => controller.abort(source.reason);
    source.addEventListener("abort", onAbort, { once: true });
    added.push([source, onAbort]);
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const [source, onAbort] of added) source.removeEventListener("abort", onAbort);
    },
  };
}

function readEnvKey(): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.SCRAPINGRABBIT_API_KEY;
}

/** The envelope's `data` for a success, otherwise a ScrapingRabbitError. `text` is the fully read body. */
function unwrap<T>(response: Response, text: string, withoutKey: (text: string) => string): T {
  // The API never redirects. Some runtimes give a redirect that is not followed as an "opaqueredirect" with status 0.
  if ((response.status >= 300 && response.status < 400) || response.type === "opaqueredirect") {
    throw new ScrapingRabbitError("The API address answered with a redirect, which is not followed. Check baseUrl if you have set it.", "REDIRECT", response.status);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = undefined; // not JSON (for example a proxy's HTML error page)
  }
  const envelope = body !== null && typeof body === "object" ? (body as { success?: boolean; data?: unknown; code?: unknown; message?: unknown }) : undefined;
  if (response.ok && envelope && envelope.success !== false) {
    return ("data" in envelope ? envelope.data : envelope) as T;
  }
  const header = response.headers.get("retry-after");
  const retryAfter = header !== null && /^\d+(\.\d+)?$/.test(header) ? Number(header) : undefined;
  const message = envelope?.message !== undefined ? String(envelope.message) : `HTTP ${response.status}`;
  const code = envelope?.code !== undefined ? String(envelope.code) : "UNKNOWN";
  throw new ScrapingRabbitError(withoutKey(message), withoutKey(code), response.status, retryAfter);
}

/**
 * ScrapingRabbit API client. `new ScrapingRabbit().youtubeTranscript({ url })` resolves to the answer's `data`.
 * Keep the key on the server: anyone who can read it can spend your credits.
 */
export class ScrapingRabbit extends Methods {
  readonly #apiKey: string;
  readonly #baseUrl: string;
  readonly #timeoutMs: number;
  readonly #maxRetries: number;
  readonly #fetch: typeof fetch;

  constructor(options: ClientOptions = {}) {
    super();
    const apiKey = (options.apiKey ?? readEnvKey())?.trim();
    if (!apiKey) {
      throw new ScrapingRabbitError(
        "No API key. Pass { apiKey } or set SCRAPINGRABBIT_API_KEY. Get a free key (1,000 credits, no card) at https://scrapingrabbit.com/login",
        "MISSING_API_KEY",
      );
    }
    if (/[^\x21-\x7e]/.test(apiKey)) {
      throw new ScrapingRabbitError(
        "The API key has a line break, a space or another character that no key has. Copy the key again (it starts with sr_live_). Nothing was sent.",
        "INVALID_API_KEY",
      );
    }
    const fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== "function") throw new ScrapingRabbitError("No fetch available. Use Node 18+ or pass { fetch }.", "NO_FETCH");
    this.#apiKey = apiKey;
    this.#baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.#maxRetries = Math.max(0, options.maxRetries ?? 2);
    this.#fetch = fetchImpl;
  }

  protected async request<T>(path: string, query: object, options: RequestOptions = {}): Promise<T> {
    const url = new URL(this.#baseUrl + path);
    for (const [name, value] of Object.entries(query)) {
      if (value !== undefined && value !== null && value !== "") url.searchParams.set(name, String(value));
    }
    // Retrying is safe: a call is charged only when it succeeds.
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#once<T>(url, options);
      } catch (error) {
        if (!(error instanceof ScrapingRabbitError)) throw error;
        const wait = retryDelay(error, attempt);
        if (wait === undefined || attempt >= this.#maxRetries) throw error;
        await sleep(wait, options.signal);
      }
    }
  }

  async #once<T>(url: URL, options: RequestOptions): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    const timeout = AbortSignal.timeout(timeoutMs);
    const withoutKey = (text: string) => text.split(this.#apiKey).join("[key]");
    const combined = options.signal ? eitherSignal(options.signal, timeout) : { signal: timeout, cleanup: () => {} };
    try {
      let response: Response;
      let text: string;
      try {
        // The key only travels in this header, never in the URL.
        response = await this.#fetch(url, { headers: { "x-api-key": this.#apiKey, accept: "application/json" }, redirect: "manual", signal: combined.signal });
        // Read the body under the same signal, so a cancel or timeout mid-download is reported as such.
        text = await response.text();
      } catch (error) {
        if (options.signal?.aborted) throw options.signal.reason ?? error;
        if (timeout.aborted) throw new ScrapingRabbitError(`No answer within ${timeoutMs} ms`, "TIMEOUT");
        throw new ScrapingRabbitError(withoutKey(`Could not reach the API: ${error instanceof Error ? error.message : String(error)}`), "NETWORK_ERROR");
      }
      return unwrap<T>(response, text, withoutKey);
    } finally {
      combined.cleanup();
    }
  }
}
