// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.
//
// Shared, spec-independent HTTP transport for the generated plumbing clients.
// A single UnikraftCloudError is defined here so `instanceof` works across
// every resource of both the platform and control-plane APIs.

import { splitUrl } from "./h2.js";
import {
  type Dispatcher,
  sharedTransport,
  type Transport,
  type TransportOptions,
  transportOptions,
} from "./transport.js";
import { stripTrailingSlashes } from "./url.js";

/** A single error entry returned within a response envelope. */
export interface ResponseError {
  /** The HTTP status code associated with the error. */
  status: number;
  /** Optional human-readable detail. */
  message?: string;
}

/**
 * The common response envelope. Every Platform API response is wrapped in this
 * shape; `data` carries the operation-specific payload.
 */
export interface ApiResponse<T = unknown> {
  // Bulk operations report "partial_success" when only some of the referenced
  // resources could be acted on; `errors` then describes the failures.
  status: "success" | "error" | "partial_success";
  message?: string;
  data?: T;
  errors?: readonly ResponseError[];
  op_time_us: number;
}

/** A value that can be serialised into a query string. */
export type QueryValue =
  | string
  | number
  | boolean
  | Array<string | number | boolean>
  | undefined
  | null;

/** Per-call options accepted by every generated operation. */
export interface CallOptions {
  /** Abort the request via an `AbortSignal`. */
  signal?: AbortSignal;
  /** Extra headers merged over the client defaults for this call only. */
  headers?: Record<string, string>;
  /** Override the base URL (e.g. to target a different metro) for this call. */
  baseUrl?: string;
}

/** Minimal `fetch` signature the client depends on. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** `fetch` init plus the undici-only `dispatcher` extension. */
type RequestInitWithDispatcher = RequestInit & { dispatcher?: Dispatcher };

/** The parts of a response that {@link ApiClient.request} and {@link ApiClient.bytes} read. */
interface BufferedResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text(): string | Promise<string>;
  arrayBuffer(): ArrayBuffer | Promise<ArrayBuffer>;
}

/** A request that {@link ApiClient} built and has not sent yet. */
interface Prepared {
  url: string;
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  };
  transport: Transport | undefined;
}

/** Configuration for the plumbing {@link ApiClient}. */
export interface ApiClientConfig {
  /** Fully-qualified API base URL, e.g. `https://api.fra.unikraft.cloud`. */
  baseUrl: string;
  /** Bearer token used for authentication. */
  token?: string;
  /**
   * Custom `fetch` implementation. Without it, the SDK uses the global
   * `fetch`. A custom `fetch` turns off `http2Direct` and the proxy from the
   * environment.
   */
  fetch?: FetchLike;
  /** Default headers sent with every request. */
  headers?: Record<string, string>;
  /** User-Agent value sent with every request. */
  userAgent?: string;
  /**
   * Honour the `HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY` environment variables
   * (any case) on Node by routing requests through the proxy. Defaults to
   * `true`; set `false` to opt out.
   */
  proxyFromEnv?: boolean;
  /**
   * On Node, send the requests that the SDK reads whole over one HTTP/2
   * session to each API host (see `http2Sessions`), with Node's own
   * `node:http2` client (see `http2Wire`). A burst of requests then shares one
   * connection, and costs the main thread less CPU than `fetch`. The SDK opens
   * the session when a client names its metro (`metro`, `baseUrl` or
   * `UKC_METRO`), so the first request does not wait for the TLS handshake.
   * Once the session is open, `createsPerMs` limits how fast a burst of creates
   * starts. The SDK uses `fetch` as before for a host that answers only
   * HTTP/1.1, an `http:` base URL, a proxy from the environment, and event
   * streams. Not used on Bun. Defaults to `false`.
   */
  http2Direct?: boolean;
  /**
   * Run the HTTP/2 session of `http2Direct` in a worker thread, which then
   * does the TLS and the HTTP/2 work of each request. Turns `http2Direct` on.
   * Takes more work off the main thread than `http2Direct` alone, and costs
   * the process a thread for each API host and more CPU in total. Until the
   * worker's session is up, and if the worker stops, the main thread sends the
   * requests itself. Defaults to `false`.
   */
  http2Worker?: boolean;
  /**
   * Use the SDK's own small HTTP/2 client in place of `node:http2` for the
   * requests of `http2Direct` and `http2Worker`. It sends a header that
   * repeats, the token included, in full one time, and then as one byte while
   * the header table of the server holds it. A burst then costs less CPU and
   * fewer packets. Turns `http2Direct` on. Defaults to `false`.
   */
  http2Wire?: boolean;
  /**
   * How many HTTP/2 sessions to each API host share the requests, which go to
   * them in turn. A new connection can send only about 14 kB before the first
   * answer of the host, so a large burst to a distant host is faster on more
   * than one. Has an effect only with `http2Direct`. Defaults to `1`.
   */
  http2Sessions?: number;
  /**
   * How many instance creates start in each millisecond on the path of
   * `http2Direct`. The limit keeps a burst of creates from reaching the
   * platform at one moment. `0` means no limit. Defaults to `4`.
   */
  createsPerMs?: number;
}

/**
 * The kind of failure represented by an {@link UnikraftCloudError}. `"fanout"`
 * covers failures that are not a single request's fault: a multi-metro
 * operation where some metros failed, or an ambiguous or unusable metro scope.
 * `"config"` covers a call that could never be sent as configured — a missing
 * token, or two options that contradict each other. `"timeout"` covers a wait
 * that ran out of time; it carries no `status`, because no single request
 * failed.
 */
export type UnikraftCloudErrorKind = "http" | "network" | "parse" | "fanout" | "config" | "timeout";

/** Error thrown when a request fails at the transport or HTTP level. */
export class UnikraftCloudError extends Error {
  /** Whether this was an HTTP error, a network failure, or a parse failure. */
  readonly kind: UnikraftCloudErrorKind;
  /** HTTP status code, when available. */
  readonly status?: number;
  /** Structured errors returned in the response envelope, when available. */
  readonly errors?: readonly ResponseError[];
  /** The parsed response body, when available. */
  readonly body?: unknown;

  constructor(
    message: string,
    opts: {
      kind: UnikraftCloudErrorKind;
      status?: number;
      errors?: readonly ResponseError[];
      body?: unknown;
      cause?: unknown;
    },
  ) {
    super(message, opts.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "UnikraftCloudError";
    this.kind = opts.kind;
    this.status = opts.status;
    this.errors = opts.errors;
    this.body = opts.body;
  }
}

/** Internal shape passed to {@link ApiClient.request}. */
export interface RequestArgs {
  method: string;
  path: string;
  query?: Record<string, QueryValue>;
  body?: unknown;
}

/**
 * Build a human-readable message from an error and its `cause` chain. `fetch`
 * reports a generic "fetch failed"; the useful detail (e.g. `ECONNREFUSED
 * 10.0.0.148:9090`, or a TLS certificate error from a MITM proxy) lives in
 * nested causes.
 */
function describeCause(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current && depth < 6; depth += 1) {
    const e = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof e.code === "string") parts.push(e.code);
    if (typeof e.message === "string" && e.message) parts.push(e.message);
    current = e.cause;
  }
  return parts.length > 0 ? [...new Set(parts)].join(": ") : String(err);
}

/** Separator between two server-sent events (`\n\n`, `\r\n\r\n` or `\r\r`). */
const SSE_EVENT_BOUNDARY = /\r\n\r\n|\n\n|\r\r/;

/**
 * Extract the payload of one server-sent event block: the concatenation of its
 * `data:` field values. Returns undefined for blocks without any (comments and
 * keep-alives), which the caller skips.
 */
function sseData(block: string): string | undefined {
  const values: string[] = [];
  for (const rawLine of block.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    // A leading colon marks a comment (used for keep-alives).
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    if ((colon === -1 ? line : line.slice(0, colon)) !== "data") continue;
    const value = colon === -1 ? "" : line.slice(colon + 1);
    values.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  return values.length > 0 ? values.join("\n") : undefined;
}

/**
 * Parse one server-sent event block into its JSON payload, or undefined when
 * the block carries no data (a comment, keep-alive, or trailing whitespace).
 */
function parseSseEvent(block: string, url: string, status: number): unknown {
  const data = sseData(block);
  if (data === undefined || data === "") return undefined;
  try {
    return JSON.parse(data);
  } catch (cause) {
    throw new UnikraftCloudError(`Failed to parse event stream from ${url}`, {
      kind: "parse",
      status,
      body: data,
      cause,
    });
  }
}

// Taken when this module loads, so that a caller's fake timers, which replace
// the global `setImmediate` and run it only when the test advances the clock,
// do not hold every request. Fake timers that are on before this module loads
// are the ones this would take: they carry a `clock` property (jest and
// vitest both use @sinonjs/fake-timers), and then the SDK does not wait.
const nativeSetImmediate =
  typeof setImmediate === "function" && !("clock" in setImmediate) ? setImmediate : undefined;

/**
 * Resolves after the current turn of the event loop. The `fetch` of Node puts
 * a keep-alive socket back in its pool only in a `setImmediate` after the
 * response ends. A request that the caller sends before then finds no free
 * socket, so it opens a new connection and pays one more round trip, and a
 * TLS handshake over HTTPS. `fetch` queues its `setImmediate` before the body
 * ends, so one queued after the body is read runs after it. Runtimes without
 * `setImmediate` resolve at once.
 */
function socketRelease(): Promise<void> {
  if (nativeSetImmediate === undefined) return Promise.resolve();
  return new Promise((resolve) => nativeSetImmediate(resolve));
}

// Taken when this module loads, for the same reason as `nativeSetImmediate`.
const nativeSetTimeout = setTimeout;

type Pace = (signal?: AbortSignal | null) => Promise<void> | undefined;

const paces = new Map<string, Pace>();

// On one connection, a burst of creates leaves in less than a millisecond,
// and the platform then starts all the instances at the same moment.
const DEFAULT_CREATES_PER_MS = 4;

function paceFor(origin: string, perMs: number): Pace {
  const key = `${origin} ${perMs}`;
  let pace = paces.get(key);
  if (!pace) {
    pace = createPace(perMs);
    paces.set(key, pace);
  }
  return pace;
}

/**
 * A Node.js timer has a step of 1 ms, so the pace releases a group of creates
 * for each timer, not one create for each fraction of a millisecond.
 */
function createPace(perMs: number): Pace {
  const now = () => performance.now();
  const queue: (() => void)[] = [];
  let budget = perMs;
  let slotStart = now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = () => {
    timer = undefined;
    slotStart = now();
    budget = perMs;
    while (budget > 0 && queue.length > 0) {
      budget--;
      queue.shift()?.();
    }
    if (queue.length > 0) timer = nativeSetTimeout(tick, 1);
  };
  return (signal) => {
    if (signal?.aborted) return undefined;
    if (timer === undefined && now() - slotStart >= 1) {
      slotStart = now();
      budget = perMs;
    }
    if (budget > 0 && queue.length === 0) {
      budget--;
      return undefined;
    }
    timer ??= nativeSetTimeout(tick, 1);
    return new Promise<void>((resolve, reject) => {
      const release = () => {
        signal?.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = () => {
        queue.splice(queue.indexOf(release), 1);
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      queue.push(release);
    });
  };
}

/** Serialise a query object into a URL search string (form/explode style). */
function encodeQuery(query: Record<string, QueryValue> | undefined): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) params.append(key, String(item));
    } else {
      params.append(key, String(value));
    }
  }
  const qs = params.toString();
  return qs ? `?${qs}` : "";
}

function httpError(response: BufferedResponse, text: string): UnikraftCloudError {
  let parsed: unknown;
  try {
    parsed = text.length > 0 ? JSON.parse(text) : undefined;
  } catch {}
  const envelope = parsed as ApiResponse<unknown> | undefined;
  return new UnikraftCloudError(
    envelope?.message ?? `HTTP ${response.status} ${response.statusText}`,
    {
      kind: "http",
      status: response.status,
      errors: envelope?.errors,
      body: parsed ?? text,
    },
  );
}

/**
 * Base transport for the generated resource clients. Performs authenticated
 * `fetch` requests and returns the parsed response envelope. Throws
 * {@link UnikraftCloudError} on network failures and non-2xx HTTP responses.
 *
 * The plugin packages, `@unikraft/cloud-plugin-<name>-api`, call `request()`,
 * `bytes()` and `stream()` through their `Transport` interface, which lives in
 * unikraft-cloud/plugin-sdk at `js/tools/tsplugingen/templates/transport.ts.tmpl`
 * and ships inside each package, so the package needs no dependency on this
 * one. A change to one of the three signatures, or to {@link RequestArgs} or
 * {@link CallOptions}, must be made there too, and every plugin package must
 * be republished. `test/sandbox.test.ts` checks this class against the
 * published interface.
 */
export class ApiClient {
  protected readonly baseUrl: string;
  protected readonly token?: string;
  protected readonly fetchImpl: FetchLike;
  protected readonly defaultHeaders: Record<string, string>;
  protected readonly proxyFromEnv: boolean;
  readonly #transportOptions?: TransportOptions;
  readonly #released: () => Promise<void>;
  readonly #createsPerMs: number;
  #transportPromise?: Promise<Transport | undefined>;
  #loaded?: { transport: Transport | undefined };
  readonly #sharedHeaders = new Map<string, Record<string, string>>();

  constructor(config: ApiClientConfig) {
    this.baseUrl = stripTrailingSlashes(config.baseUrl);
    this.token = config.token;
    const hasCustomFetch = typeof config.fetch === "function";
    const resolvedFetch = config.fetch ?? globalThis.fetch;
    if (typeof resolvedFetch !== "function") {
      throw new UnikraftCloudError(
        "No fetch implementation available; pass `fetch` in the client config for this runtime.",
        { kind: "network" },
      );
    }
    // Bind the global fetch to globalThis (required by browsers and Node); use
    // a caller-supplied fetch as-is so its own `this` binding is preserved.
    this.fetchImpl = hasCustomFetch ? resolvedFetch : resolvedFetch.bind(globalThis);
    this.defaultHeaders = { ...config.headers };
    if (config.userAgent) this.defaultHeaders["User-Agent"] = config.userAgent;
    this.proxyFromEnv = config.proxyFromEnv ?? true;
    this.#createsPerMs = config.createsPerMs ?? DEFAULT_CREATES_PER_MS;
    if (!hasCustomFetch) this.#transportOptions = transportOptions(config);
    this.#released = hasCustomFetch ? () => Promise.resolve() : socketRelease;
  }

  /**
   * This client with another base URL. It shares the transport and the headers,
   * so it costs almost nothing to make one for each sandbox.
   */
  at(baseUrl: string): Pick<ApiClient, "request" | "bytes" | "stream"> {
    const here = (options?: CallOptions): CallOptions => ({
      ...options,
      baseUrl: options?.baseUrl ?? baseUrl,
    });
    return {
      request: (args, options) => this.request(args, here(options)),
      bytes: (args, options) => this.bytes(args, here(options)),
      stream: (args, options) => this.stream(args, here(options)),
    };
  }

  async #transport(): Promise<Transport | undefined> {
    if (!this.#transportOptions) return undefined;
    this.#transportPromise ??= sharedTransport(this.#transportOptions);
    const transport = await this.#transportPromise;
    this.#loaded = { transport };
    return transport;
  }

  #headers(accept: string, hasBody: boolean, extra?: Record<string, string>) {
    const headers: Record<string, string> = { accept, ...this.defaultHeaders, ...extra };
    if (this.token) headers.authorization = `Bearer ${this.token}`;
    if (hasBody) headers["content-type"] = "application/json";
    return headers;
  }

  /**
   * The structured clone of `postMessage` copies an object one time only when
   * many requests in one message share it.
   */
  #directHeaders(accept: string, hasBody: boolean, extra?: Record<string, string>) {
    const key = hasBody ? `${accept}, body` : accept;
    const shared = extra ? undefined : this.#sharedHeaders.get(key);
    if (shared) return shared;
    const headers = this.#headers(accept, hasBody, extra);
    // `fetch` trims a value and makes it a string. `node:http2` drops a value
    // that ends in a line break, and `postMessage` cannot copy a `URL`.
    for (const name in headers) {
      const value: unknown = headers[name];
      if (value === undefined) delete headers[name];
      else headers[name] = String(value).trim();
    }
    if (!extra) this.#sharedHeaders.set(key, headers);
    return headers;
  }

  async #prepare(args: RequestArgs, options: CallOptions, accept: string): Promise<Prepared> {
    const base =
      options.baseUrl === undefined ? this.baseUrl : stripTrailingSlashes(options.baseUrl);
    const method = args.method.toUpperCase();
    const hasBody =
      method !== "GET" && method !== "HEAD" && args.body !== undefined && args.body !== null;
    const url = base + args.path + encodeQuery(args.query);
    const init = {
      method,
      headers: this.#transportOptions?.http2Direct
        ? this.#directHeaders(accept, hasBody, options.headers)
        : this.#headers(accept, hasBody, options.headers),
      ...(hasBody && { body: JSON.stringify(args.body) }),
      ...(options.signal && { signal: options.signal }),
    };
    const transport = this.#loaded ? this.#loaded.transport : await this.#transport();
    return { url, init, transport };
  }

  #networkError(url: string, transport: Transport | undefined, cause: unknown): UnikraftCloudError {
    const via = transport?.proxy
      ? " (routed through the proxy from your HTTP_PROXY/HTTPS_PROXY environment; check the proxy is reachable and its CA is trusted via NODE_EXTRA_CA_CERTS)"
      : "";
    return new UnikraftCloudError(`Request to ${url} failed${via}: ${describeCause(cause)}`, {
      kind: "network",
      cause,
    });
  }

  /**
   * Perform the authenticated fetch for {@link ApiClient.stream}, returning
   * the raw response alongside the resolved URL (used in error messages).
   * Throws on transport failures only; the caller decides how to interpret the
   * status and body.
   */
  async #send(
    args: RequestArgs,
    options: CallOptions,
    accept: string,
  ): Promise<{ response: Response; url: string }> {
    return this.#fetch(await this.#prepare(args, options, accept));
  }

  async #fetch(prepared: Prepared): Promise<{ response: Response; url: string }> {
    const { url, transport } = prepared;
    const init: RequestInitWithDispatcher = {
      ...prepared.init,
      headers: { ...prepared.init.headers },
    };
    let fetchImpl = this.fetchImpl;
    if (transport?.proxy) {
      fetchImpl = transport.proxy.fetch;
      init.dispatcher = transport.proxy.dispatcher;
    }
    try {
      return { response: await fetchImpl(url, init), url };
    } catch (cause) {
      throw this.#networkError(url, transport, cause);
    }
  }

  async #sendBuffered(
    args: RequestArgs,
    options: CallOptions,
    accept: string,
  ): Promise<{ response: BufferedResponse; url: string; released?: () => Promise<void> }> {
    const prepared = await this.#prepare(args, options, accept);
    const { url, init, transport } = prepared;
    if (transport?.direct) {
      try {
        if (
          this.#createsPerMs > 0 &&
          init.method === "POST" &&
          args.path === "/v1/instances" &&
          transport.direct.takes(url)
        ) {
          const slot = paceFor(splitUrl(url).origin, this.#createsPerMs)(init.signal);
          if (slot) await slot;
        }
        const bytes = accept === "application/octet-stream";
        const answer = await transport.direct.send(url, bytes ? { ...init, bytes } : init);
        if (answer !== "not-sent") return { response: answer, url };
      } catch (cause) {
        throw this.#networkError(url, transport, cause);
      }
    }
    return { ...(await this.#fetch(prepared)), released: this.#released };
  }

  /**
   * Perform a request and return the parsed JSON envelope typed as `T`.
   */
  async request<T>(args: RequestArgs, options: CallOptions = {}): Promise<T> {
    const { response, url, released } = await this.#sendBuffered(args, options, "application/json");

    const text = await response.text();
    if (released) await released();
    let parsed: unknown;
    if (text.length > 0) {
      try {
        parsed = JSON.parse(text);
      } catch (cause) {
        if (!response.ok) {
          throw new UnikraftCloudError(`HTTP ${response.status} ${response.statusText}`, {
            kind: "http",
            status: response.status,
            body: text,
            cause,
          });
        }
        throw new UnikraftCloudError(`Failed to parse response body from ${url}`, {
          kind: "parse",
          status: response.status,
          body: text,
          cause,
        });
      }
    }

    if (!response.ok) {
      const envelope = parsed as ApiResponse<unknown> | undefined;
      throw new UnikraftCloudError(
        envelope?.message ?? `HTTP ${response.status} ${response.statusText}`,
        {
          kind: "http",
          status: response.status,
          errors: envelope?.errors,
          body: parsed,
        },
      );
    }

    return parsed as T;
  }

  /**
   * Perform a request whose response is an unenveloped `application/octet-stream`
   * body and return it verbatim. Used by operations that download bytes — a raw
   * command log or a file — where routing through {@link ApiClient.request}
   * would `JSON.parse` the payload.
   *
   * The whole body is buffered, as `Response.bytes()` does; nothing is streamed
   * (unlike {@link ApiClient.stream}, which is named for its SSE delivery).
   */
  async bytes(args: RequestArgs, options: CallOptions = {}): Promise<Uint8Array> {
    const { response, released } = await this.#sendBuffered(
      args,
      options,
      "application/octet-stream",
    );

    if (!response.ok) {
      // A failure is still enveloped JSON (and may be an empty body, e.g. the
      // 410 returned for deleted logs), so decode it the way stream() does.
      throw httpError(response, await response.text());
    }

    const bytes = new Uint8Array(await response.arrayBuffer());
    if (released) await released();
    return bytes;
  }

  /**
   * Perform a request whose response is a `text/event-stream` and yield each
   * event's JSON payload typed as `T`. The generator ends when the server closes
   * the stream; `break` out of the loop (or pass a `signal`) to stop early and
   * release the connection.
   *
   * @example
   * for await (const event of api.checkAuthorization({ body })) { ... }
   */
  async *stream<T>(args: RequestArgs, options: CallOptions = {}): AsyncGenerator<T, void, void> {
    const { response, url } = await this.#send(args, options, "text/event-stream");

    if (!response.ok) {
      throw httpError(response, await response.text());
    }

    if (!response.body) return;

    // Read with an explicit reader rather than async-iterating the body: not
    // every runtime makes a ReadableStream async-iterable.
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });

        for (
          let boundary = SSE_EVENT_BOUNDARY.exec(buffer);
          boundary;
          boundary = SSE_EVENT_BOUNDARY.exec(buffer)
        ) {
          const block = buffer.slice(0, boundary.index);
          buffer = buffer.slice(boundary.index + boundary[0].length);
          const event = parseSseEvent(block, url, response.status);
          if (event !== undefined) yield event as T;
        }

        if (done) {
          // A last event may arrive without its trailing blank line.
          const event = parseSseEvent(buffer, url, response.status);
          if (event !== undefined) yield event as T;
          return;
        }
      }
    } finally {
      // Cancel on early return/throw so the connection isn't left dangling.
      await reader.cancel().catch(() => {});
    }
  }
}
