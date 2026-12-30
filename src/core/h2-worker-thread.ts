// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.

// The program of the HTTP/2 worker. `scripts/generate-h2-worker.mjs` compiles
// this file, `h2.ts` and `h2-wire.ts` into the string that `h2-worker.ts` gives
// to the worker.

import dns from "node:dns";
import http2 from "node:http2";
import net from "node:net";
import tls from "node:tls";
import { type MessagePort, parentPort, workerData } from "node:worker_threads";
import { CONNECT_TIMEOUT_MS, createDirectSender } from "./h2.js";
import { wireHttp2 } from "./h2-wire.js";
import type { FromWorker, ToWorker, WorkerConfig } from "./h2-worker.js";
import type { LookupAddress, LookupFunction } from "./transport.js";

const port = parentPort as MessagePort;
const { origin, wire, sessions, ...timeouts } = workerData as WorkerConfig;

let group: FromWorker[] = [];
function flush() {
  const messages = group;
  group = [];
  port.postMessage(messages);
}
function postSoon(message: FromWorker) {
  if (group.push(message) === 1) process.nextTick(flush);
}

let firstListUses = sessions ?? 1;
let addresses: LookupAddress[] | undefined;
const waiting = new Map<number, (list: LookupAddress[]) => void>();
let nextLookup = 1;
const lookup: LookupFunction = (hostname, options, callback) => {
  const answer = (list: LookupAddress[]) => {
    const [first] = list;
    if (!first) dns.lookup(hostname, options, callback);
    else if (options.all) callback(null, list);
    else callback(null, first.address, first.family);
  };
  if (addresses) {
    const list = addresses;
    if (--firstListUses <= 0) addresses = undefined;
    answer(list);
  } else {
    const id = nextLookup++;
    waiting.set(id, answer);
    postSoon({ t: "lookup", id });
  }
};

const sender = createDirectSender(
  { http2: wire ? wireHttp2 : http2, tls, net },
  {
    ...timeouts,
    // The process does not wait for a worker, so a connection with no request
    // gets the same time as one with a request.
    earlyConnectTimeoutMs: timeouts.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
    cache: {
      lookup,
      forget: () => {
        addresses = undefined;
        postSoon({ t: "forget" });
      },
    },
    onProtocol: (_origin, protocol) => postSoon({ t: protocol === "h2" ? "up" : "http1" }),
  },
  sessions,
);

const cancels = new Map<number, AbortController>();

function receive(m: ToWorker) {
  if (m.t === "addr") {
    if (m.id === undefined) {
      addresses = m.addresses;
      sender.open(origin);
    } else {
      waiting.get(m.id)?.(m.addresses);
      waiting.delete(m.id);
    }
  } else if (m.t === "cancel") {
    cancels.get(m.id)?.abort();
  } else {
    const { id, path, cancellable, bytes, ...init } = m;
    const cancel = cancellable ? new AbortController() : undefined;
    if (cancel) cancels.set(id, cancel);
    const settle = (message: FromWorker) => {
      if (cancel) cancels.delete(id);
      if (!cancel?.signal.aborted) postSoon(message);
    };
    sender
      .send(origin + path, { ...init, signal: cancel?.signal })
      .then((answer) => {
        if (answer === "not-sent") return settle({ t: "not-sent", id });
        const body = bytes ? answer.arrayBuffer() : answer.text();
        settle({ t: "res", id, status: answer.status, body });
      })
      .catch((error: { message?: unknown; code?: string }) =>
        settle({ t: "err", id, message: String(error?.message), code: error?.code }),
      );
  }
}

port.on("message", (messages: ToWorker[]) => messages.forEach(receive));
