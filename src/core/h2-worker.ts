// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.

import type { Worker } from "node:worker_threads";
import {
  CONNECT_TIMEOUT_MS,
  type DirectInit,
  type DirectOptions,
  type DirectResponse,
  type DirectSender,
  IDLE_TIMEOUT_MS,
  requestHeaders,
  STALL_TIMEOUT_MS,
  splitUrl,
  toResponse,
} from "./h2.js";
import type { CachedLookup, LookupAddress } from "./transport.js";

type ToWorker =
  | { t: "addr"; id?: number; addresses: LookupAddress[] }
  | { t: "req"; id: number; h: Record<string, string>; b?: string }
  | { t: "cancel"; id: number };

type FromWorker =
  | { t: "up" }
  | { t: "http1" }
  | { t: "forget" }
  | { t: "lookup"; id: number }
  | { t: "res"; id: number; s: number; b: ArrayBuffer }
  | { t: "not-sent"; id: number }
  | { t: "err"; id: number; m: string; c?: string };

interface WorkerConfig {
  origin: string;
  host: string;
  port: number;
  connectTimeoutMs: number;
  stallTimeoutMs: number;
  idleTimeoutMs: number;
}

// The worker runs from this source with `eval: true`, not from a file. A file
// next to this module is missing when a bundler packs the SDK, and has the
// wrong extension when the SDK runs from its TypeScript sources. The worker
// gets no `execArgv`, so it does not load a loader of the parent, for example
// tsx, a second time.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("node:worker_threads");
const http2 = require("node:http2");
const tls = require("node:tls");
const net = require("node:net");
const dns = require("node:dns");
const { NGHTTP2_CANCEL, NGHTTP2_NO_ERROR, NGHTTP2_REFUSED_STREAM } = http2.constants;
const { origin, host, port, connectTimeoutMs, stallTimeoutMs, idleTimeoutMs } = workerData;
const MAX_RETRIES = 2;
const UPLOAD_PART_BYTES = 64 * 1024;
// Node counts the unsent part of an upload as session memory. Above its
// default limit of 10 MB, it drops the answers of other requests.
const MAX_SESSION_MEMORY_MB = 2 ** 20;
const post = (message, transfer) => parentPort.postMessage(message, transfer);

let addresses;
const waiting = new Map();
let nextLookup = 1;
let session;
let tlsTicket;
let http1 = false;
const entries = new WeakMap();
const cancels = new Map();

function lookup(hostname, options, callback) {
  const answer = (list) => {
    if (list.length === 0) dns.lookup(hostname, options, callback);
    else if (options.all) callback(null, list);
    else callback(null, list[0].address, list[0].family);
  };
  if (addresses) {
    const list = addresses;
    addresses = undefined;
    answer(list);
  } else {
    const id = nextLookup++;
    waiting.set(id, answer);
    post({ t: "lookup", id });
  }
}

function timeoutError(message) {
  return Object.assign(new Error(message), { code: "ETIMEDOUT" });
}

function sessionError(error) {
  return error && error.code === "ERR_HTTP2_STREAM_CANCEL" && error.cause instanceof Error
    ? error.cause
    : error;
}

function connect() {
  let connected = false;
  let socket;
  const s = http2.connect(origin, {
    maxSessionMemory: MAX_SESSION_MEMORY_MB,
    createConnection: () => {
      socket = tls.connect({
        host,
        port,
        ALPNProtocols: ["h2", "http/1.1"],
        ...(net.isIP(host) === 0 ? { servername: host } : {}),
        lookup,
        ...(tlsTicket ? { session: tlsTicket } : {}),
      });
      socket.on("session", (ticket) => { tlsTicket = ticket; });
      socket.once("error", (error) => { if (!connected) failedConnect(error); });
      return socket;
    },
  });
  const entry = { socket, inFlight: 0, http1: false, pinging: false, dead: false, failed: false, unfinishedUploads: 0, answeredLargeUpload: false, limit: undefined };
  socket.once("close", () => clearTimeout(entry.limit));
  entries.set(s, entry);
  const drop = () => { if (session === s) session = undefined; };
  const http1Only = () => {
    http1 = true;
    entry.http1 = true;
    post({ t: "http1" });
  };
  const failedConnect = (error) => {
    drop();
    if (error && error.code === "ERR_SSL_TLSV1_ALERT_NO_APPLICATION_PROTOCOL") {
      http1Only();
    } else {
      addresses = undefined;
      post({ t: "forget" });
    }
  };
  const timer = setTimeout(() => {
    const error = timeoutError("The connection to " + origin + " did not open in " + connectTimeoutMs + " ms.");
    failedConnect(error);
    // destroy() on a session that still connects leaves its socket alone.
    if (socket) socket.destroy(error);
    s.destroy(error);
  }, connectTimeoutMs);
  s.once("connect", () => {
    clearTimeout(timer);
    connected = true;
    if (s.alpnProtocol !== "h2") {
      http1Only();
      s.destroy();
      return;
    }
    post({ t: "up" });
  });
  s.on("error", () => { clearTimeout(timer); drop(); });
  s.on("close", () => { clearTimeout(timer); drop(); });
  s.on("goaway", (code) => {
    if (code !== NGHTTP2_NO_ERROR) entry.failed = true;
    drop();
    setImmediate(endIfDone, s);
  });
  const onIdle = () => {
    if (entry.inFlight > 0) {
      s.setTimeout(idleTimeoutMs, onIdle);
      return;
    }
    s.close();
    endIfDone(s);
  };
  s.setTimeout(idleTimeoutMs, onIdle);
  session = s;
  return s;
}

// A connection can die with no FIN and no RST, for example after a change of
// the network path. A request that gets no answer is then the only sign of it.
function ping(s) {
  const entry = entries.get(s);
  if (!entry || entry.pinging || s.connecting || s.destroyed) return;
  entry.pinging = true;
  const timer = setTimeout(() => {
    // A long upload can also delay the answer, so the open requests keep the
    // connection, and only new ones go to another.
    entry.dead = true;
    if (session === s) session = undefined;
    endIfDone(s);
  }, connectTimeoutMs);
  s.ping((error) => {
    if (error) return;
    clearTimeout(timer);
    entry.pinging = false;
  });
}

// s.destroy() waits for a write that a dead connection never finishes, so this
// function must also destroy the socket.
function discard(s) {
  s.destroy();
  entries.get(s).socket.destroy();
}

// A server can answer before the end of an upload, and the rest must still go
// out. The time limit is for a server that reads no more, or that never closes
// its side.
function endIfDone(s) {
  const entry = entries.get(s);
  const { socket, dead, failed, answeredLargeUpload } = entry;
  if (entry.inFlight > 0 || entry.unfinishedUploads > 0 || socket.destroyed) return;
  if (!dead && !s.closed && !s.destroyed) return;
  // s.close() can destroy the session. In an event of a stream, that can
  // corrupt the heap of Node 22.
  setImmediate(() => s.close());
  // The kernel can still hold megabytes of an answered upload, and a slow
  // server answers a ping late. The short limit would cut that upload.
  const limit = (dead || failed) && !answeredLargeUpload ? connectTimeoutMs : stallTimeoutMs;
  clearTimeout(entry.limit);
  entry.limit = setTimeout(discard, limit, s);
}

function retry(s, retries) {
  if (s.closed || s.destroyed) {
    return retries.closed < MAX_RETRIES ? { refused: retries.refused, closed: retries.closed + 1 } : undefined;
  }
  return retries.refused < MAX_RETRIES ? { refused: retries.refused + 1, closed: retries.closed } : undefined;
}

function attempt(id, headers, body, retries) {
  if (http1) {
    post({ t: "not-sent", id });
    return;
  }
  const s = session && !session.closed && !session.destroyed ? session : connect();
  let stream;
  try {
    stream = s.request(headers, { endStream: body === undefined });
  } catch (error) {
    post({ t: "err", id, m: String(error.message), c: error.code });
    return;
  }
  const entry = entries.get(s);
  entry.inFlight++;
  const chunks = [];
  let length = 0;
  let status = 0;
  let declared;
  let settled = false;
  let sendsRest = false;
  const stall = setTimeout(() => {
    fail(timeoutError(origin + " sent no data for " + stallTimeoutMs + " ms."));
    endRest();
    ping(s);
    stream.close(NGHTTP2_CANCEL);
  }, stallTimeoutMs);
  let watched = true;
  const progress = () => { if (watched) stall.refresh(); };
  const unwatch = () => { watched = false; clearTimeout(stall); };
  // stream.setTimeout() also restarts when another stream writes, so it cannot
  // end a stuck upload. The callback of a part sees only this one.
  const upload = (body) => {
    progress();
    if (body.length <= UPLOAD_PART_BYTES) return stream.end(body, progress);
    const bytes = typeof body === "string" ? Buffer.from(body) : body;
    stream.write(bytes.subarray(0, UPLOAD_PART_BYTES), (error) => {
      if (!error && stream.writable) upload(bytes.subarray(UPLOAD_PART_BYTES));
    });
  };
  const settle = (answered = false) => {
    if (settled) return false;
    settled = true;
    cancels.delete(id);
    sendsRest = answered && !stream.writableFinished;
    if (answered && body && body.length > UPLOAD_PART_BYTES) entry.answeredLargeUpload = true;
    if (sendsRest) entry.unfinishedUploads++;
    else unwatch();
    entry.inFlight--;
    endIfDone(s);
    return true;
  };
  const endRest = () => {
    if (!sendsRest) return;
    sendsRest = false;
    entry.unfinishedUploads--;
    unwatch();
    endIfDone(s);
  };
  cancels.set(id, () => {
    settle();
    ping(s);
    stream.close(NGHTTP2_CANCEL);
  });
  const fail = (error) => {
    // Node also gives this code to each stream of a session that ended with it,
    // and the server can have processed those.
    const refused = status === 0 && !entry.failed && stream.rstCode === NGHTTP2_REFUSED_STREAM;
    if (!settle()) return;
    if (entry.http1) return post({ t: "not-sent", id });
    if (refused) {
      const next = http1 ? undefined : retry(s, retries);
      return next ? attempt(id, headers, body, next) : post({ t: "not-sent", id });
    }
    const cause = sessionError(error);
    post({ t: "err", id, m: String(cause && cause.message), c: cause && cause.code });
  };
  const closedEarly = () => {
    fail(new Error(origin + " closed the stream before its end (code " + stream.rstCode + ")."));
    if (!stream.writableFinished) stream.close(NGHTTP2_CANCEL);
  };
  stream.on("response", (h) => {
    status = Number(h[":status"]);
    progress();
    if (h["content-length"] !== undefined && headers[":method"] !== "HEAD" && status !== 304) declared = Number(h["content-length"]);
  });
  stream.on("data", (chunk) => { chunks.push(chunk); length += chunk.length; progress(); });
  stream.on("end", () => {
    if (status === 0 || stream.rstCode !== NGHTTP2_NO_ERROR || (declared !== undefined && length !== declared)) {
      return closedEarly();
    }
    if (!settle(true)) return;
    // The chunks can be views of a shared pool, so they go into one buffer of
    // their own, which the post then transfers without a copy.
    const out = new ArrayBuffer(length);
    const view = new Uint8Array(out);
    let at = 0;
    for (const chunk of chunks) { view.set(chunk, at); at += chunk.length; }
    post({ t: "res", id, s: status, b: out }, [out]);
  });
  stream.on("error", fail);
  stream.on("close", () => {
    endRest();
    // Node 22 can emit only this event when the server resets an upload with
    // CANCEL.
    if (!settled) closedEarly();
  });
  if (body !== undefined) upload(body);
}

parentPort.on("message", (m) => {
  if (m.t === "addr") {
    if (m.id === undefined) {
      addresses = m.addresses;
      connect();
    } else {
      waiting.get(m.id)(m.addresses);
      waiting.delete(m.id);
    }
  } else if (m.t === "req") {
    attempt(m.id, m.h, m.b, { refused: 0, closed: 0 });
  } else if (m.t === "cancel") {
    const cancel = cancels.get(m.id);
    if (cancel) cancel();
  }
});
`;

interface Pending {
  resolve: (response: DirectResponse | "not-sent") => void;
  reject: (error: unknown) => void;
}

interface WorkerEntry {
  worker: Worker;
  up: boolean;
  retired: boolean;
  pending: Map<number, Pending>;
}

export interface WorkerSenderOptions extends Omit<DirectOptions, "cache"> {
  cache?: CachedLookup;
}

export function createWorkerSender(
  main: DirectSender,
  WorkerClass: typeof Worker,
  { cache, ...timeouts }: WorkerSenderOptions = {},
): DirectSender {
  const workers = new Map<string, WorkerEntry | undefined>();
  let nextId = 1;

  function entryFor(origin: string): WorkerEntry | undefined {
    if (workers.has(origin)) return workers.get(origin);
    try {
      return start(origin);
    } catch {
      workers.set(origin, undefined);
      return undefined;
    }
  }

  function rest({ worker, pending, retired }: WorkerEntry): void {
    if (pending.size > 0) return;
    if (retired) worker.terminate().catch(() => {});
    else worker.unref();
  }

  function start(origin: string): WorkerEntry {
    const { hostname, port } = new URL(origin);
    const host = hostname.replace(/^\[(.*)\]$/, "$1");
    const config: WorkerConfig = {
      origin,
      host,
      port: Number(port) || 443,
      connectTimeoutMs: timeouts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
      stallTimeoutMs: timeouts.stallTimeoutMs ?? STALL_TIMEOUT_MS,
      idleTimeoutMs: timeouts.idleTimeoutMs ?? IDLE_TIMEOUT_MS,
    };
    const worker = new WorkerClass(WORKER_SOURCE, { eval: true, execArgv: [], workerData: config });
    const entry: WorkerEntry = { worker, up: false, retired: false, pending: new Map() };
    workers.set(origin, entry);

    const die = (error: unknown) => {
      entry.retired = true;
      for (const pending of entry.pending.values()) pending.reject(error);
      entry.pending.clear();
    };
    const sendAddresses = (id?: number) => {
      const post = (addresses: LookupAddress[]) =>
        worker.postMessage({ t: "addr", id, addresses } satisfies ToWorker);
      if (!cache) return post([]);
      cache.lookup(host, { all: true }, (error, addresses) => {
        post(!error && Array.isArray(addresses) ? addresses : []);
      });
    };
    worker.on("message", (m: FromWorker) => {
      if (m.t === "up") {
        entry.up = true;
      } else if (m.t === "http1") {
        // The worker still reports each request that it has. The host can answer
        // one of them on an older connection, and a second send would repeat it.
        entry.retired = true;
        rest(entry);
      } else if (m.t === "forget") {
        cache?.forget(host);
      } else if (m.t === "lookup") {
        sendAddresses(m.id);
      } else {
        const pending = entry.pending.get(m.id);
        if (!pending) return;
        entry.pending.delete(m.id);
        rest(entry);
        if (m.t === "res") pending.resolve(toResponse(m.s, Buffer.from(m.b)));
        else if (m.t === "not-sent") pending.resolve("not-sent");
        else pending.reject(Object.assign(new Error(m.m), m.c ? { code: m.c } : {}));
      }
    });
    worker.on("error", die);
    worker.on("exit", (code) =>
      die(new Error(`The HTTP/2 worker of the SDK stopped (exit code ${code}).`)),
    );
    // The call must come after the "message" listener, because Node refs the
    // port of the worker again when a "message" listener is added.
    worker.unref();

    sendAddresses();
    return entry;
  }

  function viaWorker(
    entry: WorkerEntry,
    path: string,
    init: DirectInit,
  ): Promise<DirectResponse | "not-sent"> {
    return new Promise<DirectResponse | "not-sent">((resolve, reject) => {
      const signal = init.signal ?? undefined;
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      const id = nextId++;
      let onAbort: (() => void) | undefined;
      const done = () => {
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      };
      if (signal) {
        onAbort = () => {
          if (!entry.pending.delete(id)) return;
          entry.worker.postMessage({ t: "cancel", id } satisfies ToWorker);
          rest(entry);
          reject(signal.reason);
        };
        signal.addEventListener("abort", onAbort, { once: true });
      }
      if (entry.pending.size === 0) entry.worker.ref();
      entry.pending.set(id, {
        resolve: (response) => {
          done();
          resolve(response);
        },
        reject: (error) => {
          done();
          reject(error);
        },
      });
      entry.worker.postMessage({
        t: "req",
        id,
        h: requestHeaders(path, init),
        ...(init.body !== undefined && { b: init.body }),
      } satisfies ToWorker);
    });
  }

  return {
    takes: (url) => main.takes(url),
    send(url, init) {
      if (!url.startsWith("https://")) return Promise.resolve("not-sent");
      const { origin, path } = splitUrl(url);
      const entry = entryFor(origin);
      if (!entry || entry.retired || !entry.up) return main.send(url, init);
      return viaWorker(entry, path, init);
    },
    open(origin) {
      if (!origin.startsWith("https://")) return false;
      entryFor(origin);
      return true;
    },
  };
}
