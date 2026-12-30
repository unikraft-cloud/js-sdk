// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.

import type { TLSSocket } from "node:tls";
import type { CachedLookup } from "./transport.js";

export interface DirectInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  bytes?: boolean;
  signal?: AbortSignal | null;
}

export interface DirectResponse {
  ok: boolean;
  status: number;
  statusText: string;
  text(): string;
  arrayBuffer(): ArrayBuffer;
}

export interface DirectSender {
  send(url: string, init: DirectInit): Promise<DirectResponse | "not-sent">;
  takes(url: string): boolean;
  open(origin: string): boolean;
}

export interface AnswerHeaders {
  ":status"?: unknown;
  "content-length"?: unknown;
}

export interface Http2Stream {
  rstCode?: number;
  readonly writable?: boolean;
  readonly writableFinished: boolean;
  on(event: "response", listener: (headers: AnswerHeaders) => void): unknown;
  on(event: "data", listener: (chunk: Buffer) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  /** Without this method, `end` calls `onSent` for each part of the body. */
  write?(part: Buffer, onSent: (error?: Error | null) => void): unknown;
  end(body: string | Buffer, onSent: () => void): unknown;
  close(code?: number): void;
}

export interface Http2Session {
  readonly connecting: boolean;
  readonly closed: boolean;
  readonly destroyed: boolean;
  readonly alpnProtocol?: string;
  on(event: "error" | "close", listener: () => void): unknown;
  /** Without a `code`, `rstCode` alone says if a retry is safe. */
  on(event: "goaway", listener: (code?: number) => void): unknown;
  once(event: "connect" | "close", listener: () => void): unknown;
  request(headers: Record<string, string>, options: { endStream: boolean }): Http2Stream;
  ping(callback: (error: Error | null) => void): unknown;
  close(): void;
  destroy(error?: Error): void;
  ref(): void;
  unref(): void;
}

export interface Http2Module {
  constants: {
    NGHTTP2_CANCEL: number;
    NGHTTP2_NO_ERROR: number;
    NGHTTP2_REFUSED_STREAM: number;
  };
  connect(
    origin: string,
    options: { maxSessionMemory?: number; createConnection: () => TLSSocket },
  ): Http2Session;
}

export interface DirectModules {
  http2: Http2Module;
  tls: typeof import("node:tls");
  net: typeof import("node:net");
}

export interface DirectOptions {
  cache?: Pick<CachedLookup, "lookup" | "forget">;
  connectTimeoutMs?: number;
  stallTimeoutMs?: number;
  idleTimeoutMs?: number;
  earlyConnectTimeoutMs?: number;
  onProtocol?: (origin: string, protocol: "h2" | "http/1.1") => void;
}

export const CONNECT_TIMEOUT_MS = 10_000;
export const STALL_TIMEOUT_MS = 300_000;
export const IDLE_TIMEOUT_MS = 60_000;

// A TCP connect that waits for an answer keeps the process alive, and an
// unref of the socket does not change that.
export const EARLY_CONNECT_TIMEOUT_MS = 1_000;

// A refused stream is one that the server did not process, so a retry is safe
// for every method.
const MAX_RETRIES = 2;

const SWEEPS_PER_TIMEOUT = 10;

const UPLOAD_PART_BYTES = 64 * 1024;

// Node counts the unsent part of an upload as session memory. Above its
// default limit of 10 MB, it drops the answers of other requests, so a create
// that ran looks like one that failed.
const MAX_SESSION_MEMORY_MB = 2 ** 20;

interface Entry {
  session: Http2Session;
  inFlight: number;
  idleSince: number;
  socket: TLSSocket | undefined;
  http1: boolean;
  pinging: boolean;
  dead: boolean;
  failed: boolean;
  unfinishedUploads: number;
  answeredLargeUpload: boolean;
  limit?: ReturnType<typeof setTimeout>;
}

interface Waiting {
  seen: number;
  expire: () => void;
}

export function splitUrl(url: string): { origin: string; path: string } {
  const slash = url.indexOf("/", url.indexOf("//") + 2);
  return slash === -1
    ? { origin: url, path: "/" }
    : { origin: url.slice(0, slash), path: url.slice(slash) };
}

function requestHeaders(path: string, init: DirectInit): Record<string, string> {
  const headers: Record<string, string> = { ":method": init.method, ":path": path };
  for (const name in init.headers) {
    const lower = name.toLowerCase();
    if (lower !== "accept-encoding" && lower !== "connection")
      headers[lower] = init.headers[name] as string;
  }
  if (init.body !== undefined) headers["content-length"] = String(Buffer.byteLength(init.body));
  return headers;
}

export function toResponse(status: number, body: string | ArrayBuffer | Buffer): DirectResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    // HTTP/2 has no reason phrase.
    statusText: "",
    text() {
      if (typeof body === "string") return body;
      return (Buffer.isBuffer(body) ? body : Buffer.from(body)).toString("utf8");
    },
    arrayBuffer() {
      if (body instanceof ArrayBuffer) return body;
      const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body as string, "utf8");
      // A copy, because a small `Buffer` shares its memory with others.
      return bytes.buffer.slice(
        bytes.byteOffset,
        bytes.byteOffset + bytes.byteLength,
      ) as ArrayBuffer;
    },
  };
}

function timeoutError(message: string): Error {
  return Object.assign(new Error(message), { code: "ETIMEDOUT" });
}

/**
 * The error of the session, for a stream that waited for a session that
 * failed. Node rejects such a stream with a cancel, and puts the reason, for
 * example `ECONNREFUSED`, in its `cause`.
 */
function sessionError(error: unknown): unknown {
  const { code, cause } = error as { code?: unknown; cause?: unknown };
  return code === "ERR_HTTP2_STREAM_CANCEL" && cause instanceof Error ? cause : error;
}

export function createDirectSender(
  modules: DirectModules,
  options: DirectOptions = {},
  sessionsPerOrigin = 1,
): DirectSender {
  if (sessionsPerOrigin <= 1) return createSessionSender(modules, options);
  const senders = Array.from({ length: sessionsPerOrigin }, () =>
    createSessionSender(modules, options),
  );
  let next = 0;
  return {
    takes: (url) => senders.every((sender) => sender.takes(url)),
    send: (url, init) => (senders[next++ % sessionsPerOrigin] as DirectSender).send(url, init),
    open: (origin) => senders.map((sender) => sender.open(origin)).every(Boolean),
  };
}

function createSessionSender(
  { http2, tls, net }: DirectModules,
  {
    cache,
    connectTimeoutMs = CONNECT_TIMEOUT_MS,
    stallTimeoutMs = STALL_TIMEOUT_MS,
    idleTimeoutMs = IDLE_TIMEOUT_MS,
    earlyConnectTimeoutMs = EARLY_CONNECT_TIMEOUT_MS,
    onProtocol,
  }: DirectOptions,
): DirectSender {
  const { NGHTTP2_CANCEL, NGHTTP2_NO_ERROR, NGHTTP2_REFUSED_STREAM } = http2.constants;
  const sessions = new Map<string, Entry>();
  const http1Origins = new Set<string>();
  const tlsSessions = new Map<string, Buffer>();
  const http1Only = (origin: string, entry: Entry) => {
    entry.http1 = true;
    http1Origins.add(origin);
    onProtocol?.(origin, "http/1.1");
  };

  const sweepMs = Math.max(5, Math.min(stallTimeoutMs, idleTimeoutMs) / SWEEPS_PER_TIMEOUT);
  const stallSweeps = Math.ceil(stallTimeoutMs / sweepMs);
  const idleSweeps = Math.ceil(idleTimeoutMs / sweepMs);
  const waiting = new Set<Waiting>();
  let sweeps = 0;
  let sweeper: ReturnType<typeof setInterval> | undefined;
  function sweep() {
    sweeps++;
    for (const w of waiting) if (sweeps - w.seen >= stallSweeps) w.expire();
    for (const [origin, entry] of sessions) {
      if (entry.inFlight > 0 || sweeps - entry.idleSince < idleSweeps) continue;
      sessions.delete(origin);
      entry.session.close();
      endIfDone(entry);
    }
    if (sessions.size === 0 && waiting.size === 0) {
      clearInterval(sweeper);
      sweeper = undefined;
    }
  }
  function startSweeper() {
    if (sweeper) return;
    sweeper = setInterval(sweep, sweepMs);
    sweeper.unref();
  }

  function connect(origin: string, early: boolean): Entry {
    const { hostname, port } = new URL(origin);
    const host = hostname.replace(/^\[(.*)\]$/, "$1");
    let connected = false;
    let socket: TLSSocket | undefined;
    const session = http2.connect(origin, {
      maxSessionMemory: MAX_SESSION_MEMORY_MB,
      // The SDK makes the TLS socket so that it can offer HTTP/1.1 too, and
      // so learn from the handshake that a host speaks only HTTP/1.1. With
      // only `h2` offered, some servers end the handshake with an alert, and
      // others finish it with no protocol.
      createConnection: () => {
        socket = tls.connect({
          host,
          port: Number(port) || 443,
          ALPNProtocols: ["h2", "http/1.1"],
          ...(net.isIP(host) === 0 && { servername: host }),
          ...(cache && { lookup: cache.lookup as import("node:net").LookupFunction }),
          ...(tlsSessions.has(origin) && { session: tlsSessions.get(origin) }),
        });
        socket.on("session", (ticket: Buffer) => tlsSessions.set(origin, ticket));
        socket.once("error", (error) => {
          if (!connected) failedConnect(error);
        });
        return socket;
      },
    });
    const entry: Entry = {
      session,
      socket,
      inFlight: 0,
      idleSince: sweeps,
      http1: false,
      pinging: false,
      dead: false,
      failed: false,
      unfinishedUploads: 0,
      answeredLargeUpload: false,
    };
    entry.socket?.once("close", () => clearTimeout(entry.limit));
    const drop = () => {
      if (sessions.get(origin) === entry) sessions.delete(origin);
    };
    function failedConnect(error: unknown) {
      drop();
      if ((error as { code?: unknown })?.code === "ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL") {
        http1Only(origin, entry);
      } else {
        cache?.forget(host);
      }
    }
    // The socket must be destroyed itself: `destroy` on a session that still
    // connects leaves its socket and the pending TCP connect alone.
    const giveUp = (error: Error) => {
      failedConnect(error);
      socket?.destroy(error);
      session.destroy(error);
    };
    const timer = setTimeout(
      () =>
        giveUp(timeoutError(`The connection to ${origin} did not open in ${connectTimeoutMs} ms.`)),
      connectTimeoutMs,
    );
    timer.unref();
    if (early) {
      const earlyTimer = setTimeout(() => {
        if (socket?.connecting && entry.inFlight === 0) {
          giveUp(
            timeoutError(
              `The early connection to ${origin} did not open in ${earlyConnectTimeoutMs} ms.`,
            ),
          );
        }
      }, earlyConnectTimeoutMs);
      earlyTimer.unref();
      session.once("close", () => clearTimeout(earlyTimer));
    }

    // The check must wait for this event. A socket that the SDK destroys in
    // its own "secureConnect" listener, which runs before the one of
    // `node:http2`, stops the process on a failed assertion in Node.
    session.once("connect", () => {
      clearTimeout(timer);
      connected = true;
      if (session.alpnProtocol === "h2") {
        onProtocol?.(origin, "h2");
      } else {
        http1Only(origin, entry);
        session.destroy();
      }
    });
    session.on("error", () => {
      clearTimeout(timer);
      drop();
    });
    session.on("close", () => {
      clearTimeout(timer);
      drop();
    });
    session.on("goaway", (code) => {
      if (code) entry.failed = true;
      drop();
      setImmediate(endIfDone, entry);
    });
    startSweeper();
    session.unref();
    sessions.set(origin, entry);
    return entry;
  }

  function sessionFor(origin: string, early = false): Entry {
    const found = sessions.get(origin);
    if (found && !found.session.closed && !found.session.destroyed) return found;
    return connect(origin, early);
  }

  // A connection can die with no FIN and no RST, for example after a change of
  // the network path. A request that gets no answer is then the only sign of it.
  function ping(entry: Entry, origin: string) {
    const { session } = entry;
    if (entry.pinging || session.connecting || session.destroyed) return;
    entry.pinging = true;
    const timer = setTimeout(() => {
      // A long upload can also delay the answer, so the open requests keep the
      // connection, and only new ones go to another.
      entry.dead = true;
      if (sessions.get(origin) === entry) sessions.delete(origin);
      endIfDone(entry);
    }, connectTimeoutMs);
    timer.unref();
    session.ping((error) => {
      if (error) return;
      clearTimeout(timer);
      entry.pinging = false;
    });
  }

  // `session.destroy` waits for a write that a dead connection never finishes,
  // so this function must also destroy the socket.
  function discard({ session, socket }: Entry) {
    session.destroy();
    socket?.destroy();
  }

  // A server can answer before the end of an upload, and the rest must still
  // go out. The time limit is for a server that reads no more, or that never
  // closes its side.
  function endIfDone(entry: Entry) {
    const { session, socket, dead, failed, answeredLargeUpload } = entry;
    if (entry.inFlight > 0 || entry.unfinishedUploads > 0 || socket?.destroyed) return;
    if (!dead && !session.closed && !session.destroyed) return;
    // `close` can destroy the session. In an event of a stream, that can
    // corrupt the heap of Node 22.
    setImmediate(() => session.close());
    // The kernel can still hold megabytes of an answered upload, and a slow
    // server answers a ping late. The short limit would cut that upload.
    const limit = (dead || failed) && !answeredLargeUpload ? connectTimeoutMs : stallTimeoutMs;
    clearTimeout(entry.limit);
    entry.limit = setTimeout(discard, limit, entry);
    entry.limit.unref();
  }

  function retry(
    entry: Entry,
    { refused, closed }: { refused: number; closed: number },
  ): { refused: number; closed: number } | undefined {
    // Node closes a session when it gets a GOAWAY, so a closed session
    // means that the GOAWAY refused the stream, not the load of the server.
    if (entry.session.closed || entry.session.destroyed) {
      return closed < MAX_RETRIES ? { refused, closed: closed + 1 } : undefined;
    }
    return refused < MAX_RETRIES ? { refused: refused + 1, closed } : undefined;
  }

  function attempt(
    origin: string,
    headers: Record<string, string>,
    init: DirectInit,
    retries: { refused: number; closed: number },
  ): Promise<DirectResponse | "not-sent"> {
    return new Promise<DirectResponse | "not-sent">((resolve, reject) => {
      const signal = init.signal ?? undefined;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const entry = sessionFor(origin);
      const stream = entry.session.request(headers, {
        endStream: init.body === undefined,
      });
      if (entry.inFlight++ === 0) entry.session.ref();
      const chunks: Buffer[] = [];
      let length = 0;
      let status = 0;
      let declared: number | undefined;
      let settled = false;
      let sendsRest = false;
      let onAbort: (() => void) | undefined;
      const wait: Waiting = {
        seen: sweeps,
        expire: () => {
          fail(timeoutError(`${origin} sent no data for ${stallTimeoutMs} ms.`));
          endRest();
          ping(entry, origin);
          stream.close(NGHTTP2_CANCEL);
        },
      };
      waiting.add(wait);
      startSweeper();
      const progress = () => {
        wait.seen = sweeps;
      };
      // `stream.setTimeout` also restarts when another stream writes, so it
      // cannot end a stuck upload. The callback of a part sees only this one.
      const upload = (body: string | Buffer) => {
        progress();
        if (!stream.write || body.length <= UPLOAD_PART_BYTES) {
          stream.end(body, progress);
          return;
        }
        const bytes = typeof body === "string" ? Buffer.from(body) : body;
        stream.write(bytes.subarray(0, UPLOAD_PART_BYTES), (error) => {
          if (!error && stream.writable) upload(bytes.subarray(UPLOAD_PART_BYTES));
        });
      };
      const settle = (answered = false) => {
        if (settled) return false;
        settled = true;
        sendsRest = answered && !stream.writableFinished;
        if (answered && init.body && init.body.length > UPLOAD_PART_BYTES)
          entry.answeredLargeUpload = true;
        if (sendsRest) entry.unfinishedUploads++;
        else waiting.delete(wait);
        if (--entry.inFlight === 0) {
          entry.idleSince = sweeps;
          entry.session.unref();
        }
        endIfDone(entry);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
        return true;
      };
      const endRest = () => {
        if (!sendsRest) return;
        sendsRest = false;
        entry.unfinishedUploads--;
        waiting.delete(wait);
        endIfDone(entry);
      };
      const fail = (error: unknown) => {
        // Node also gives this code to each stream of a session that ended
        // with it, and the server can have processed those.
        const refused = status === 0 && !entry.failed && stream.rstCode === NGHTTP2_REFUSED_STREAM;
        if (!settle()) return;
        if (signal?.aborted) reject(signal.reason);
        else if (entry.http1) resolve("not-sent");
        else if (!refused) reject(sessionError(error));
        else {
          const next = http1Origins.has(origin) ? undefined : retry(entry, retries);
          resolve(next ? attempt(origin, headers, init, next) : "not-sent");
        }
      };
      if (signal) {
        onAbort = () => {
          fail(signal.reason);
          ping(entry, origin);
          stream.close(NGHTTP2_CANCEL);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      stream.on("response", (h) => {
        status = Number(h[":status"]);
        if (h["content-length"] !== undefined && init.method !== "HEAD" && status !== 304) {
          declared = Number(h["content-length"]);
        }
        progress();
      });
      stream.on("data", (chunk) => {
        chunks.push(chunk);
        length += chunk.length;
        progress();
      });
      const closedEarly = () => {
        fail(new Error(`${origin} closed the stream before its end (code ${stream.rstCode}).`));
        if (!stream.writableFinished) stream.close(NGHTTP2_CANCEL);
      };
      stream.on("end", () => {
        // Node ends a stream with no error when its connection closes, or when
        // the server resets it with CANCEL or NO_ERROR. A closed connection and
        // a CANCEL leave a reset code. After a NO_ERROR, only a content-length
        // can show that the body is not whole.
        if (
          status === 0 ||
          stream.rstCode !== NGHTTP2_NO_ERROR ||
          (declared !== undefined && length !== declared)
        ) {
          closedEarly();
          return;
        }
        if (!settle(true)) return;
        resolve(
          toResponse(
            status,
            chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, length),
          ),
        );
      });
      stream.on("error", fail);
      stream.on("close", () => {
        endRest();
        // Node 22 can emit only this event when the server resets an upload
        // with CANCEL.
        if (!settled) closedEarly();
      });
      if (init.body !== undefined) upload(init.body);
    });
  }

  const takes = (url: string) =>
    url.startsWith("https://") && !http1Origins.has(splitUrl(url).origin);

  return {
    takes,
    send(url, init) {
      if (!takes(url)) return Promise.resolve("not-sent");
      const { origin, path } = splitUrl(url);
      return attempt(origin, requestHeaders(path, init), init, { refused: 0, closed: 0 });
    },
    open(origin) {
      if (!origin.startsWith("https://") || http1Origins.has(origin)) return false;
      sessionFor(origin, true);
      return true;
    },
  };
}
