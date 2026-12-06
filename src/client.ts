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

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const backoff = (attempt: number) => Math.min(1000 * 2 ** attempt, MAX_WAIT_MS);

/** Milliseconds to wait before retrying, or undefined to give up. Refusals (4xx other than 429) are final. */
function retryDelay(error: ScrapingRabbitError, attempt: number): number | undefined {
  if (error.code === "NETWORK_ERROR") return backoff(attempt);
  if (error.status === 429) return Math.min(error.retryAfter !== undefined ? error.retryAfter * 1000 : backoff(attempt), MAX_WAIT_MS);
  if (error.status !== undefined && error.status >= 500) return backoff(attempt);
  return undefined;
}

/** Aborts when either signal does (AbortSignal.any needs Node 20.3; this package supports Node 18). */
function eitherSignal(a: AbortSignal, b: AbortSignal): AbortSignal {
  const controller = new AbortController();
  for (const source of [a, b]) {
    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }
    source.addEventListener("abort", () => controller.abort(source.reason), { once: true });
  }
  return controller.signal;
}

function readEnvKey(): string | undefined {
  const env = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env;
  return env?.SCRAPINGRABBIT_API_KEY;
}

async function unwrap<T>(response: Response): Promise<T> {
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    body = undefined;
  }
  const envelope = body !== null && typeof body === "object" ? (body as { success?: boolean; data?: unknown; code?: unknown; message?: unknown }) : undefined;
  if (response.ok && envelope && envelope.success !== false) {
    return ("data" in envelope ? envelope.data : envelope) as T;
  }
  const header = response.headers.get("retry-after");
  const retryAfter = header !== null && /^\d+(\.\d+)?$/.test(header) ? Number(header) : undefined;
  const message = envelope?.message !== undefined ? String(envelope.message) : `HTTP ${response.status}`;
  const code = envelope?.code !== undefined ? String(envelope.code) : "UNKNOWN";
  throw new ScrapingRabbitError(message, code, response.status, retryAfter);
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
    const apiKey = options.apiKey ?? readEnvKey();
    if (!apiKey) {
      throw new ScrapingRabbitError(
        "No API key. Pass { apiKey } or set SCRAPINGRABBIT_API_KEY. Get a free key (100 credits, no card) at https://scrapingrabbit.com/login",
        "MISSING_API_KEY",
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
        await sleep(wait);
      }
    }
  }

  async #once<T>(url: URL, options: RequestOptions): Promise<T> {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? this.#timeoutMs);
    const signal = options.signal ? eitherSignal(options.signal, timeout) : timeout;
    let response: Response;
    try {
      // The key only travels in this header, never in the URL.
      response = await this.#fetch(url, { headers: { "x-api-key": this.#apiKey, accept: "application/json" }, signal });
    } catch (error) {
      if (options.signal?.aborted) throw options.signal.reason ?? error;
      if (timeout.aborted) {
        throw new ScrapingRabbitError(`No answer within ${options.timeoutMs ?? this.#timeoutMs} ms`, "TIMEOUT");
      }
      throw new ScrapingRabbitError(`Could not reach the API: ${error instanceof Error ? error.message : String(error)}`, "NETWORK_ERROR");
    }
    return unwrap<T>(response);
  }
}
