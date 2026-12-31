// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.

import type { Worker } from "node:worker_threads";
import {
  type DirectInit,
  type DirectOptions,
  type DirectResponse,
  type DirectSender,
  splitUrl,
  toResponse,
} from "./h2.js";
import { WORKER_SOURCE } from "./h2-worker-source.js";
import type { CachedLookup, LookupAddress } from "./transport.js";

export type ToWorker =
  | { t: "addr"; id?: number; addresses: LookupAddress[] }
  | {
      t: "req";
      id: number;
      path: string;
      method: string;
      headers: Record<string, string>;
      body?: string;
      bytes?: boolean;
      cancellable?: boolean;
    }
  | { t: "cancel"; id: number };

export type FromWorker =
  | { t: "up" }
  | { t: "http1" }
  | { t: "forget" }
  | { t: "lookup"; id: number }
  | { t: "not-sent"; id: number }
  | { t: "res"; id: number; status: number; body: string | ArrayBuffer }
  | { t: "err"; id: number; message: string; code?: string };

export interface WorkerConfig extends Omit<DirectOptions, "cache" | "onProtocol"> {
  origin: string;
  wire?: boolean;
  sessions?: number;
}

interface Pending {
  resolve: (response: DirectResponse | "not-sent") => void;
  reject: (error: unknown) => void;
}

const EARLY_FLUSH_LENGTH = 8;

interface WorkerEntry {
  post(message: ToWorker): void;
  worker: Worker;
  up: boolean;
  retired: boolean;
  pending: Map<number, Pending>;
}

export interface WorkerSenderOptions extends Omit<WorkerConfig, "origin"> {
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
    const host = new URL(origin).hostname.replace(/^\[(.*)\]$/, "$1");
    // The worker runs from a string with `eval: true`, not from a file. A file
    // next to this module is missing when a bundler packs the SDK, and has the
    // wrong extension when the SDK runs from its TypeScript sources. The worker
    // gets no `execArgv`, so it does not load a loader of the parent, for
    // example tsx, a second time.
    const worker = new WorkerClass(WORKER_SOURCE, {
      eval: true,
      execArgv: [],
      workerData: { origin, ...timeouts } satisfies WorkerConfig,
    });
    let group: ToWorker[] = [];
    const flush = () => {
      if (group.length === 0) return;
      const messages = group;
      group = [];
      worker.postMessage(messages);
    };
    const post = (message: ToWorker) => {
      if (group.push(message) === 1) process.nextTick(flush);
      else if (group.length === EARLY_FLUSH_LENGTH) flush();
    };
    const entry: WorkerEntry = { worker, post, up: false, retired: false, pending: new Map() };
    workers.set(origin, entry);

    const die = (error: unknown) => {
      entry.retired = true;
      for (const pending of entry.pending.values()) pending.reject(error);
      entry.pending.clear();
    };
    const sendAddresses = (id?: number) => {
      const answer = (addresses: LookupAddress[]) => post({ t: "addr", id, addresses });
      if (!cache) return answer([]);
      cache.lookup(host, { all: true }, (error, addresses) => {
        answer(!error && Array.isArray(addresses) ? addresses : []);
      });
    };
    const receive = (m: FromWorker) => {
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
        if (m.t === "res") pending.resolve(toResponse(m.status, m.body));
        else if (m.t === "not-sent") pending.resolve("not-sent");
        else pending.reject(Object.assign(new Error(m.message), m.code ? { code: m.code } : {}));
      }
    };
    worker.on("message", (messages: FromWorker[]) => messages.forEach(receive));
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
          entry.post({ t: "cancel", id });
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
      entry.post({
        t: "req",
        id,
        path,
        method: init.method,
        headers: init.headers,
        ...(init.body !== undefined && { body: init.body }),
        ...(init.bytes && { bytes: true }),
        ...(signal && { cancellable: true }),
      });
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
