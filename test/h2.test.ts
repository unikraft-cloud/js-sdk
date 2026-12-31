// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.

import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import {
  constants,
  createSecureServer,
  type Http2Session,
  type Http2Stream,
  type IncomingHttpHeaders,
  type ServerHttp2Session,
  type ServerHttp2Stream,
} from "node:http2";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { connect as connectTcp, createServer as createTcpServer, type Socket } from "node:net";
import { createServer as createTlsServer, type TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DirectSender } from "../src/core/h2.js";
import { createWorkerSender } from "../src/core/h2-worker.js";
import {
  cachedLookup,
  createTransport,
  type LookupAddress,
  type LookupFunction,
  type Resolver,
  type Transport,
  type TransportDeps,
  type TransportOptions,
} from "../src/core/transport.js";
import { UnikraftCloud } from "../src/index.js";
import { cert, key } from "./fixtures/tls.js";

const engines = [{ http2Wire: false }, { http2Wire: true }];

const loopback: LookupAddress[] = [{ address: "127.0.0.1", family: 4 }];

beforeEach(() => {
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY"]) {
    vi.stubEnv(name, undefined);
    vi.stubEnv(name.toLowerCase(), undefined);
  }
  vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

interface Seen {
  session: number;
  method: string;
  path: string;
  version: string;
  authorization?: string;
  headers?: IncomingHttpHeaders;
  body: string;
}

type Handler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders, index: number) => void;

const oddHeaders = {
  Connection: "keep-alive",
  "Accept-Encoding": "gzip",
  Host: "other.test",
  "X-Count": 5,
  "X-None": undefined,
} as unknown as Record<string, string>;

function expectOddHeaders(seen: Seen | undefined) {
  const { headers = {} } = seen ?? {};
  expect(headers).toMatchObject({ "x-count": "5" });
  expect(headers[":authority"] ?? headers.host).toBe("other.test");
  for (const name of ["connection", "accept-encoding", "x-none"]) {
    expect(headers).not.toHaveProperty(name);
  }
}

const ok: Handler = (stream) => {
  stream.respond({ ":status": 200, "content-type": "application/json" });
  stream.end(JSON.stringify({ status: "success", op_time_us: 1 }));
};

const byPath: Handler = (stream, headers, index) => {
  if (headers[":path"] === "/unchanged") {
    stream.respond({ ":status": 304, "content-length": 20 }, { endStream: true });
  } else if (headers[":path"] === "/missing") {
    stream.respond({ ":status": 404, "content-type": "application/json" });
    stream.end(JSON.stringify({ status: "error", message: "no such instance" }));
  } else if (headers[":path"] === "/bytes") {
    stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
    stream.end(Buffer.from([0, 1, 255]));
  } else if (headers[":path"] === "/large") {
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(JSON.stringify({ status: "success", data: "x".repeat(300_000) }));
  } else if (/^\/status\/\d+$/.test(headers[":path"] as string)) {
    stream.respond({ ":status": Number(headers[":path"]?.slice("/status/".length)) });
    stream.end(JSON.stringify({ status: "error", message: "from the test" }));
  } else {
    ok(stream, headers, index);
  }
};

async function listenH2(handler: Handler = ok, onSession?: (session: Http2Session) => void) {
  const seen: Seen[] = [];
  const resumed: boolean[] = [];
  const sessions: Http2Session[] = [];
  const server = createSecureServer({ key, cert, allowHTTP1: true });
  let index = 0;
  server.on("session", (session) => {
    sessions.push(session);
    onSession?.(session);
  });
  server.on("secureConnection", (socket: TLSSocket) => resumed.push(socket.isSessionReused()));
  server.on("stream", (stream, headers) => {
    stream.on("error", () => {});
    let body = "";
    stream.setEncoding("utf8");
    stream.on("data", (chunk) => {
      body += chunk;
    });
    stream.on("end", () => {
      seen.push({
        session: sessions.indexOf(stream.session as Http2Session),
        method: headers[":method"] as string,
        path: headers[":path"] as string,
        version: "2.0",
        authorization: headers.authorization,
        headers,
        body,
      });
    });
    // The Node types give the event the base stream type, but a server
    // only gets server streams.
    handler(stream as ServerHttp2Stream, headers, index++);
  });
  server.on("request", (request, response) => {
    if (request.httpVersion === "2.0") return;
    seen.push({
      session: -1,
      method: request.method ?? "",
      path: request.url ?? "",
      version: request.httpVersion,
      body: "",
    });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ status: "success", op_time_us: 1 }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    port,
    seen,
    resumed,
    sessions,
    close: async () => {
      server.on("session", (session) => session.destroy());
      for (const session of sessions) session.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function listenFront(to: number) {
  const pairs = new Set<[Socket, Socket]>();
  const front = {
    to,
    port: 0,
    freeze: () => {
      for (const [socket] of pairs) socket.unpipe().pause();
    },
    thaw: () => {
      for (const [socket, onward] of pairs) socket.unpipe().pipe(onward);
    },
    close: () => {
      for (const pair of pairs) for (const end of pair) end.destroy();
      server.close();
    },
  };
  const server = createTcpServer((socket) => {
    const onward = connectTcp(front.to, "127.0.0.1");
    pairs.add([socket, onward]);
    for (const [end, other] of [
      [socket, onward],
      [onward, socket],
    ] as const) {
      end.on("error", () => other.destroy()).on("close", () => other.end());
      end.pipe(other);
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  front.port = (server.address() as AddressInfo).port;
  return front;
}

async function directTransport(
  options: Partial<TransportOptions>,
  deps: TransportDeps = {},
): Promise<Transport> {
  const transport = await createTransport(
    { proxyFromEnv: true, http2Direct: true, ...options },
    { resolve: async () => loopback, ...deps },
  );
  if (!transport?.direct) throw new Error("expected the direct HTTP/2 path");
  return transport;
}

type Requests = { request(args: { method: "GET"; path: string }): Promise<unknown> };

async function workerCarriesRequests(server: Awaited<ReturnType<typeof listenH2>>, api: Requests) {
  await vi.waitFor(() => expect(server.sessions).toHaveLength(1));
  await vi.waitFor(async () => {
    await api.request({ method: "GET", path: "/" });
    expect(server.seen.at(-1)?.session).toBe(0);
  });
}

async function sendDirect(transport: Transport, url: string, signal?: AbortSignal) {
  const answer = await transport.direct?.send(url, { method: "GET", headers: {}, signal });
  if (!answer || answer === "not-sent") throw new Error(`the direct path did not send ${url}`);
  return answer;
}

const notSent: DirectSender = {
  send: () => Promise.resolve("not-sent"),
  open: () => true,
  takes: () => true,
};

async function listenSilent() {
  const held = new Set<Socket>();
  const server = createTcpServer((socket) => held.add(socket));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    port: (server.address() as AddressInfo).port,
    close: async () => {
      for (const socket of held) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

// Fills the socket buffers, but not the windows of `widen`.
const largeBody = "x".repeat(2 ** 24);

/** Lets the client send a whole upload that the server does not read. */
const widen = (session: Http2Session | undefined) => {
  session?.settings({ initialWindowSize: 2 ** 25 });
  (session as ServerHttp2Session | undefined)?.setLocalWindowSize(2 ** 25);
};

function connectionsTo(port: number): number {
  const noProcess = "0";
  const remote = `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`;
  return readFileSync("/proc/net/tcp", "utf8")
    .split("\n")
    .map((line) => line.trim().split(/\s+/))
    .filter((fields) => fields[2] === remote && fields[9] !== noProcess).length;
}

const onLinux = <T>(row: T): T[] => (process.platform === "linux" ? [row] : []);

/**
 * A TCP listener that takes no new connection: a child process listens with
 * a backlog of 1 and stops itself, and two connections fill its queue. The
 * kernel then drops the SYN of the next connect, which stays pending. Linux
 * only, because the size of the queue differs on other systems. Node.js reads
 * a backlog of 0 as its default, so 1 is the smallest.
 */
async function listenStopped() {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `require("node:net").createServer().listen({ port: 0, host: "127.0.0.1", backlog: 1 }, function () {
        process.stdout.write(this.address().port + "\\n", () => process.kill(process.pid, "SIGSTOP"));
      });`,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const port = await new Promise<number>((resolve) =>
    child.stdout.once("data", (data) => resolve(Number(String(data)))),
  );
  const fillers = await Promise.all(
    [1, 2].map(
      () =>
        new Promise<Socket>((resolve) => {
          const socket = connectTcp(port, "127.0.0.1", () => resolve(socket));
        }),
    ),
  );
  return {
    port,
    close: async () => {
      for (const socket of fillers) socket.destroy();
      child.kill("SIGKILL");
      await new Promise((resolve) => child.once("exit", resolve));
    },
  };
}

describe.each(engines)("http2Direct with http2Wire $http2Wire", ({ http2Wire }) => {
  it("sends the requests of a burst over one HTTP/2 session and reads every kind of answer", async () => {
    const server = await listenH2(byPath);
    const api = new UnikraftCloud({
      token: "t",
      baseUrl: `https://127.0.0.1:${server.port}`,
      http2Direct: true,
      http2Wire,
    }).api.platform.instances;

    try {
      await Promise.all(
        Array.from({ length: 50 }, (_, k) =>
          api.request({ method: "POST", path: "/v1/instances", query: { k }, body: { k } }),
        ),
      );
      await expect(api.request({ method: "GET", path: "/missing" })).rejects.toMatchObject({
        kind: "http",
        status: 404,
        message: "no such instance",
      });
      await expect(api.request({ method: "GET", path: "/unchanged" })).rejects.toMatchObject({
        kind: "http",
        status: 304,
      });
      await expect(api.bytes({ method: "GET", path: "/bytes" })).resolves.toEqual(
        new Uint8Array([0, 1, 255]),
      );
      await expect(api.request({ method: "GET", path: "/large" })).resolves.toMatchObject({
        data: "x".repeat(300_000),
      });
      await api.request({ method: "GET", path: "/headers" }, { headers: oddHeaders });
      expectOddHeaders(server.seen.at(-1));
      const large = { text: "é".repeat(100_000) };
      await api.request({ method: "PUT", path: "/large", body: large });
      await vi.waitFor(() =>
        expect(server.seen.find((s) => s.method === "PUT")?.body.length).toBe(
          JSON.stringify(large).length,
        ),
      );

      expect(server.sessions).toHaveLength(1);
      expect(server.seen.filter((s) => s.method === "POST")).toHaveLength(50);
      expect(server.seen[0]).toMatchObject({
        version: "2.0",
        authorization: "Bearer t",
        path: expect.stringMatching(/^\/v1\/instances\?k=\d+$/),
        body: expect.stringMatching(/^\{"k":\d+\}$/),
      });
    } finally {
      await server.close();
    }
  });

  it.each([201, 400, 408, 429, 500, 502, 503, 504])("reports the status %i", async (status) => {
    const server = await listenH2(byPath);
    const transport = await directTransport({ http2Wire });

    try {
      await expect(
        sendDirect(transport, `https://api.metro.test:${server.port}/status/${status}`),
      ).resolves.toMatchObject({ status, ok: status < 300 });
    } finally {
      await server.close();
    }
  });

  it.each([{ http2Worker: false }, { http2Worker: true }])(
    "shares the requests between the sessions of http2Sessions (http2Worker: $http2Worker)",
    async ({ http2Worker }) => {
      const server = await listenH2();
      const api = new UnikraftCloud({
        token: "t",
        baseUrl: `https://127.0.0.1:${server.port}`,
        http2Worker,
        http2Wire,
        http2Direct: true,
        http2Sessions: 3,
      }).api.platform.instances;

      try {
        await vi.waitFor(async () => {
          const from = server.seen.length;
          await Promise.all([1, 2, 3].map(() => api.request({ method: "GET", path: "/" })));
          expect(new Set(server.seen.slice(from).map((s) => s.session)).size).toBe(3);
        });
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    {
      server: "refuses the first stream",
      handler: ((stream, headers, index) =>
        index === 0
          ? stream.close(constants.NGHTTP2_REFUSED_STREAM)
          : ok(stream, headers, index)) as Handler,
    },
    {
      // A GOAWAY that names stream 1 as the last one refuses streams 3 and 5.
      server: "sends a GOAWAY after the first stream",
      handler: ((stream, headers, index) =>
        index === 1
          ? stream.session?.goaway(constants.NGHTTP2_NO_ERROR, 1)
          : ok(stream, headers, index)) as Handler,
    },
    {
      server: "sends a GOAWAY, and then refuses each request two times on the new session",
      handler: (() => {
        const streamsOf = new Map<unknown, number>();
        return ((stream, headers, index) => {
          const nth = streamsOf.get(stream.session) ?? 0;
          streamsOf.set(stream.session, nth + 1);
          if (streamsOf.size === 1) return;
          if (nth < 6) stream.close(constants.NGHTTP2_REFUSED_STREAM);
          else ok(stream, headers, index);
        }) as Handler;
      })(),
      onSession: (session: Http2Session, nth: number) => {
        if (nth === 0) session.goaway(constants.NGHTTP2_NO_ERROR, 0);
      },
    },
  ])("sends a refused request again when the server $server", async ({ handler, onSession }) => {
    let sessionsSeen = 0;
    const server = await listenH2(handler, (session) => onSession?.(session, sessionsSeen++));
    const transport = await directTransport({ http2Wire });
    const url = `https://api.metro.test:${server.port}/v1/instances`;

    try {
      const answers = await Promise.all([1, 2, 3].map(() => sendDirect(transport, url)));
      expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    } finally {
      await server.close();
    }
  });

  it("fails a request, and does not send it again, after a GOAWAY with an error", async () => {
    const server = await listenH2((stream, _headers, index) => {
      if (index === 2) stream.session?.goaway(constants.NGHTTP2_INTERNAL_ERROR, 1);
    });
    const transport = await directTransport({ http2Wire });
    const url = `https://api.metro.test:${server.port}/v1/instances`;

    try {
      const [first, ...above] = [1, 2, 3].map(() => sendDirect(transport, url));
      first?.catch(() => {});
      const results = await Promise.allSettled(above);
      expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
      expect(server.seen).toHaveLength(3);
    } finally {
      await server.close();
    }
  });

  it.each(["POST", "post"])(
    "starts at most 4 creates (method %s) in each millisecond, drops an aborted one, and holds no other request",
    async (method) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
      vi.resetModules();
      const { UnikraftCloud: Fresh } = await import("../src/index.js");
      const server = await listenH2();
      const api = new Fresh({
        token: "t",
        baseUrl: `https://127.0.0.1:${server.port}`,
        http2Direct: true,
        http2Wire,
      }).api.platform.instances;
      const creates = () => server.seen.filter((s) => s.method === "POST").length;
      const sync = () => api.request({ method: "GET", path: "/v1/instances" });
      const create = (signal?: AbortSignal) =>
        api.request({ method, path: "/v1/instances" }, { signal });

      try {
        const first = Promise.all(Array.from({ length: 4 }, () => create()));
        const controller = new AbortController();
        const aborted = create(controller.signal);
        const rest = Promise.all(Array.from({ length: 6 }, () => create()));
        await sync();
        expect(creates()).toBe(4);
        const reason = new Error("stop");
        controller.abort(reason);
        await expect(aborted).rejects.toMatchObject({ kind: "network", cause: reason });
        await vi.advanceTimersByTimeAsync(1);
        await sync();
        expect(creates()).toBe(8);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all([first, rest]);
        expect(creates()).toBe(10);
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    { createsPerMs: 6, sent: 6 },
    { createsPerMs: 0, sent: 10 },
  ])(
    "starts $sent of 10 creates at once with createsPerMs $createsPerMs",
    async ({ createsPerMs, sent }) => {
      vi.useFakeTimers({ toFake: ["setTimeout", "performance"] });
      vi.resetModules();
      const { UnikraftCloud: Fresh } = await import("../src/index.js");
      const server = await listenH2();
      const api = new Fresh({
        token: "t",
        baseUrl: `https://127.0.0.1:${server.port}`,
        http2Direct: true,
        http2Wire,
        createsPerMs,
      }).api.platform.instances;

      try {
        const creates = Array.from({ length: 10 }, () =>
          api.request({ method: "POST", path: "/v1/instances" }),
        );
        await api.request({ method: "GET", path: "/v1/instances" });
        expect(server.seen.filter((s) => s.method === "POST")).toHaveLength(sent);
        await vi.advanceTimersByTimeAsync(1);
        await Promise.all(creates);
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    { old: "answers", worker: false },
    { old: "answers", worker: true },
    { old: "closes", worker: false },
    { old: "closes", worker: true },
  ])(
    "sends a create one time when its connection $old after a new one speaks only HTTP/1.1 (worker: $worker)",
    async ({ old, worker }) => {
      let finish: (() => void) | undefined;
      const server = await listenH2((stream, headers, index) => {
        if (headers[":method"] !== "POST") return ok(stream, headers, index);
        stream.session?.goaway(constants.NGHTTP2_NO_ERROR, stream.id);
        finish = () => (old === "answers" ? ok(stream, headers, index) : stream.session?.destroy());
      });
      const http1 = vi.fn((_request: unknown, response: ServerResponse) => {
        response.end(JSON.stringify({ status: "success", op_time_us: 1 }));
      });
      const http1Server = createHttpsServer({ key, cert }, http1);
      await new Promise<void>((resolve) => http1Server.listen(0, "127.0.0.1", resolve));
      const front = await listenFront(server.port);
      const api = new UnikraftCloud({
        token: "t",
        baseUrl: `https://127.0.0.1:${front.port}`,
        http2Direct: true,
        http2Wire,
        http2Worker: worker,
      }).api.platform.instances;

      try {
        await workerCarriesRequests(server, api);
        front.to = (http1Server.address() as AddressInfo).port;
        const create = api.request({ method: "POST", path: "/v1/instances" }).then(
          () => "answered",
          () => "failed",
        );
        await vi.waitFor(() => expect(finish).toBeDefined());
        await api.request({ method: "GET", path: "/" });
        finish?.();

        await expect(create).resolves.toBe(old === "answers" ? "answered" : "failed");
        expect(http1.mock.calls.map(([request]) => (request as { method: string }).method)).toEqual(
          ["GET"],
        );
      } finally {
        await server.close();
        http1Server.closeAllConnections();
        http1Server.close();
        front.close();
      }
    },
  );

  it.each(
    [
      {
        sign: "answers a part of it before a GOAWAY that refuses it",
        refuse: (stream: ServerHttp2Stream) => {
          stream.respond({ ":status": 200 });
          stream.write("part", () => stream.session?.goaway(constants.NGHTTP2_NO_ERROR, 1));
        },
      },
      {
        sign: "ends the connection with the code of a refused stream",
        refuse: ({ session, id }: ServerHttp2Stream) => {
          session?.goaway(constants.NGHTTP2_REFUSED_STREAM, id);
          session?.ping(() => session.destroy());
        },
      },
    ].flatMap((row) => [
      { ...row, thread: "the main thread", worker: false },
      { ...row, thread: "the worker", worker: true },
    ]),
  )("sends a create on $thread one time when the server $sign", async ({ refuse, worker }) => {
    let creates = 0;
    const server = await listenH2((stream, headers, index) => {
      if (headers[":method"] === "GET") return ok(stream, headers, index);
      creates++;
      refuse(stream);
    });
    const sender = worker
      ? createWorkerSender(notSent, Worker, { wire: http2Wire })
      : (await directTransport({ http2Wire })).direct;
    const url = `https://127.0.0.1:${server.port}/`;

    try {
      await vi.waitFor(async () =>
        expect(await sender?.send(url, { method: "GET", headers: {} })).toHaveProperty("ok"),
      );
      await expect(sender?.send(url, { method: "POST", headers: {}, body: "{}" })).rejects.toThrow(
        /code (7|NGHTTP2_REFUSED_STREAM)|closed before the answer/,
      );
      expect(creates).toBe(1);
    } finally {
      await server.close();
    }
  });

  it.each([
    { thread: "the main thread", worker: false },
    { thread: "the worker", worker: true },
  ])(
    "sends a request on $thread through fetch when the server refuses it each time",
    async ({ worker }) => {
      const server = await listenH2((stream, headers, index) => {
        const fromFetch = "sec-fetch-mode" in headers;
        if (headers[":method"] === "GET" || fromFetch) ok(stream, headers, index);
        else stream.close(constants.NGHTTP2_REFUSED_STREAM);
      });
      const api = new UnikraftCloud({
        token: "t",
        baseUrl: `https://127.0.0.1:${server.port}`,
        http2Direct: true,
        http2Wire,
        http2Worker: worker,
      }).api.platform.instances;

      try {
        if (worker) await workerCarriesRequests(server, api);
        await expect(api.request({ method: "POST", path: "/v1/instances" })).resolves.toMatchObject(
          { status: "success" },
        );
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    { thread: "the main thread", worker: false },
    { thread: "the worker", worker: true },
  ])(
    "finishes a request on $thread whose connection answers a ping too late",
    async ({ worker }) => {
      let finish: (() => void) | undefined;
      const server = await listenH2((stream, headers, index) => {
        if (headers[":path"] === "/held") finish = () => ok(stream, headers, index);
        else ok(stream, headers, index);
      });
      const front = await listenFront(server.port);
      const timeouts = { connectTimeoutMs: 200 };
      const sender = worker
        ? createWorkerSender(notSent, Worker, { ...timeouts, wire: http2Wire })
        : (await directTransport({ http2Wire }, { direct: timeouts })).direct;
      const send = (path: string, signal?: AbortSignal) =>
        sender?.send(`https://127.0.0.1:${front.port}${path}`, {
          method: "GET",
          headers: {},
          signal,
        });
      const answered = () =>
        vi.waitFor(async () =>
          expect(await send("/", AbortSignal.timeout(100))).toHaveProperty("ok"),
        );

      try {
        await answered();
        const held = send("/held");
        await vi.waitFor(() => expect(finish).toBeDefined());
        front.freeze();
        await answered();
        front.thaw();
        finish?.();
        await expect(held).resolves.toMatchObject({ status: 200 });
        await vi.waitFor(() => expect(server.sessions[0]?.closed).toBe(true));
      } finally {
        front.close();
        await server.close();
      }
    },
  );

  const { NGHTTP2_NO_ERROR: noError, NGHTTP2_INTERNAL_ERROR: internalError } = constants;
  it.runIf(process.platform === "linux").each([
    { thread: "the main thread", worker: false },
    { thread: "the main thread, GOAWAY", worker: false, before: noError },
    { thread: "the main thread, GOAWAY with an error", worker: false, before: internalError },
    { thread: "the main thread, GOAWAY after the abort", worker: false, after: internalError },
    {
      thread: "the main thread, GOAWAY after an early answer",
      worker: false,
      before: noError,
      early: true,
    },
    { thread: "the worker", worker: true },
    { thread: "the worker, GOAWAY", worker: true, before: noError },
    { thread: "the worker, GOAWAY with an error", worker: true, before: internalError },
    { thread: "the worker, GOAWAY after the abort", worker: true, after: internalError },
    {
      thread: "the worker, GOAWAY after an early answer",
      worker: true,
      before: noError,
      early: true,
    },
  ])(
    "closes the socket of a dead connection that has an unfinished upload: $thread",
    async ({ worker, before, after, early }) => {
      let session: Http2Session | undefined;
      const server = await listenH2((stream, headers, index) => {
        const isUpload = headers[":method"] === "PUT";
        if (!isUpload || early) ok(stream, headers, index);
        if (!isUpload) return;
        stream.pause();
        session = stream.session;
      });
      const front = await listenFront(server.port);
      const timeouts = { connectTimeoutMs: 100, ...(early && { stallTimeoutMs: 100 }) };
      const sender = worker
        ? createWorkerSender(notSent, Worker, { ...timeouts, wire: http2Wire })
        : (await directTransport({ http2Wire }, { direct: timeouts })).direct;
      const url = `https://127.0.0.1:${front.port}/`;

      try {
        await vi.waitFor(async () =>
          expect(await sender?.send(url, { method: "GET", headers: {} })).toHaveProperty("ok"),
        );
        const controller = new AbortController();
        const { signal } = controller;
        const upload = sender?.send(url, { method: "PUT", headers: {}, body: largeBody, signal });
        upload?.catch(() => {});
        await vi.waitFor(() => expect(session).toBeDefined());
        front.freeze();
        widen(session);
        const goaway = (code: number) => session?.goaway(code, 2 ** 31 - 1);
        if (before !== undefined) goaway(before);
        if (early) {
          await expect(upload).resolves.toMatchObject({ status: 200 });
        } else {
          setTimeout(() => controller.abort(new Error("stop")), 100);
          await expect(upload).rejects.toThrow(/stop|error code 2/);
        }
        if (after !== undefined) goaway(after);
        await vi.waitFor(() => expect(connectionsTo(front.port)).toBe(0));
      } finally {
        front.close();
        await server.close();
      }
    },
  );

  it.each([
    { thread: "the main thread", worker: false },
    { thread: "the worker", worker: true },
  ])("answers a request on $thread while a large upload waits", async ({ worker }) => {
    let uploading = false;
    const server = await listenH2((stream, headers, index) => {
      if (headers[":method"] !== "PUT") return ok(stream, headers, index);
      stream.pause();
      uploading = true;
    });
    const sender = worker
      ? createWorkerSender(notSent, Worker, { wire: http2Wire })
      : (await directTransport({ http2Wire })).direct;
    const url = `https://127.0.0.1:${server.port}/`;
    const post = () => sender?.send(url, { method: "POST", headers: {}, body: "{}" });
    const upload = new AbortController();

    try {
      await vi.waitFor(async () => expect(await post()).toHaveProperty("ok"));
      const body = "x".repeat(2 ** 24);
      const { signal } = upload;
      const sent = sender?.send(url, { method: "PUT", headers: {}, body, signal });
      sent?.catch(() => {});
      await vi.waitFor(() => expect(uploading).toBe(true));
      await expect(post()).resolves.toMatchObject({ status: 200 });
    } finally {
      upload.abort();
      await server.close();
    }
  });

  it.each([
    { thread: "the main thread", worker: false },
    { thread: "the worker", worker: true },
  ])("does not fail a slow upload on $thread that still makes progress", async ({ worker }) => {
    const server = await listenH2((stream, headers, index) => {
      const timer = setInterval(() => stream.resume(), 20);
      stream.on("data", () => stream.pause());
      stream.on("end", () => {
        clearInterval(timer);
        ok(stream, headers, index);
      });
    });
    const timeouts = { stallTimeoutMs: 500 };
    const sender = worker
      ? createWorkerSender(notSent, Worker, { ...timeouts, wire: http2Wire })
      : (await directTransport({ http2Wire }, { direct: timeouts })).direct;
    const url = `https://127.0.0.1:${server.port}/`;

    try {
      await vi.waitFor(async () =>
        expect(await sender?.send(url, { method: "GET", headers: {} })).toHaveProperty("ok"),
      );
      await expect(
        sender?.send(url, { method: "PUT", headers: {}, body: "x".repeat(512 * 1024) }),
      ).resolves.toMatchObject({ status: 200 });
    } finally {
      await server.close();
    }
  });

  it.each([
    { thread: "the main thread", worker: false, answer: "no answer" },
    { thread: "the main thread", worker: false, answer: "an early answer" },
    { thread: "the worker", worker: true, answer: "no answer" },
    { thread: "the worker", worker: true, answer: "an early answer" },
  ])(
    "cancels an upload on $thread with $answer that the server stops to read, also while other requests go on",
    async ({ worker, answer }) => {
      let code: number | undefined;
      const server = await listenH2((stream, headers, index) => {
        if (headers[":method"] !== "PUT") return ok(stream, headers, index);
        stream.pause();
        (stream as Http2Stream).on("close", () => {
          code = stream.rstCode;
        });
        if (answer === "an early answer") ok(stream, headers, index);
      });
      const timeouts = { stallTimeoutMs: 200 };
      const sender = worker
        ? createWorkerSender(notSent, Worker, { ...timeouts, wire: http2Wire })
        : (await directTransport({ http2Wire }, { direct: timeouts })).direct;
      const url = `https://127.0.0.1:${server.port}/`;
      const get = () => sender?.send(url, { method: "GET", headers: {} });

      try {
        await vi.waitFor(async () => expect(await get()).toHaveProperty("ok"));
        const upload = sender
          ?.send(url, { method: "PUT", headers: {}, body: "x".repeat(200_000) })
          .then(
            () => "an early answer",
            (error) => error.code,
          );
        while (code === undefined) await get();
        expect(code).toBe(constants.NGHTTP2_CANCEL);
        await expect(upload).resolves.toBe(answer === "no answer" ? "ETIMEDOUT" : answer);
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    {
      thread: "the main thread",
      worker: false,
      mib: 0.5,
      next: "sends a GOAWAY",
      goaway: true,
      held: false,
    },
    {
      thread: "the main thread",
      worker: false,
      mib: 0.5,
      next: "sends a GOAWAY, next to an aborted request",
      goaway: true,
      held: true,
    },
    {
      thread: "the main thread",
      worker: false,
      mib: 16,
      next: "sends a GOAWAY, next to an aborted request",
      goaway: true,
      held: true,
    },
    {
      thread: "the main thread",
      worker: false,
      mib: 16,
      next: "answers a ping too late",
      goaway: false,
      held: true,
    },
    {
      thread: "the worker",
      worker: true,
      mib: 0.5,
      next: "sends a GOAWAY",
      goaway: true,
      held: false,
    },
    {
      thread: "the worker",
      worker: true,
      mib: 0.5,
      next: "sends a GOAWAY, next to an aborted request",
      goaway: true,
      held: true,
    },
    {
      thread: "the worker",
      worker: true,
      mib: 16,
      next: "sends a GOAWAY, next to an aborted request",
      goaway: true,
      held: true,
    },
    {
      thread: "the worker",
      worker: true,
      mib: 16,
      next: "answers a ping too late",
      goaway: false,
      held: true,
    },
  ])(
    "sends a whole upload of $mib MiB on $thread when the server answers it early and $next",
    async ({ worker, mib, goaway, held }) => {
      const body = "x".repeat(mib * 2 ** 20);
      let upload: ServerHttp2Stream | undefined;
      const server = await listenH2((stream, headers, index) => {
        if (headers[":path"] === "/held") return;
        ok(stream, headers, index);
        if (headers[":method"] !== "PUT") return;
        stream.pause();
        upload = stream;
        if (goaway) stream.session?.goaway();
      });
      const front = await listenFront(server.port);
      const timeouts = { connectTimeoutMs: 200 };
      const sender = worker
        ? createWorkerSender(notSent, Worker, { ...timeouts, wire: http2Wire })
        : (await directTransport({ http2Wire }, { direct: timeouts })).direct;
      const url = `https://127.0.0.1:${front.port}/`;
      const get = (path = "", signal = AbortSignal.timeout(100)) =>
        sender?.send(url + path, { method: "GET", headers: {}, signal });
      const answered = () => vi.waitFor(async () => expect(await get()).toHaveProperty("ok"));
      const controller = new AbortController();

      try {
        await answered();
        const beside = held && get("held", controller.signal);
        await expect(
          sender?.send(url, { method: "PUT", headers: {}, body }),
        ).resolves.toMatchObject({ status: 200 });
        front.freeze();
        widen(upload?.session);
        // Only a new connection can answer now.
        await answered();
        controller.abort(new Error("stop"));
        if (beside) await expect(beside).rejects.toThrow("stop");
        // If the client closed its socket, this frame makes the kernel drop the
        // unsent part of the upload.
        upload?.session?.ping(() => {});
        front.thaw();
        upload?.resume();
        await vi.waitFor(() =>
          expect(server.seen.find(({ method }) => method === "PUT")?.body.length).toBe(body.length),
        );
      } finally {
        front.close();
        await server.close();
      }
    },
  );

  it.each([
    { thread: "the main thread", worker: false, sign: "stalls" },
    { thread: "the main thread", worker: false, sign: "is aborted" },
    { thread: "the worker", worker: true, sign: "stalls" },
    { thread: "the worker", worker: true, sign: "is aborted" },
  ])(
    "opens a new connection on $thread when the open one is dead and a request on it $sign",
    async ({ worker, sign }) => {
      const server = await listenH2();
      const front = await listenFront(server.port);
      const timeouts = { connectTimeoutMs: 200, stallTimeoutMs: sign === "stalls" ? 50 : 5000 };
      const sender = worker
        ? createWorkerSender(notSent, Worker, { ...timeouts, wire: http2Wire })
        : (await directTransport({ http2Wire }, { direct: timeouts })).direct;
      const send = (signal?: AbortSignal) =>
        sender?.send(`https://127.0.0.1:${front.port}/`, { method: "GET", headers: {}, signal });
      const answered = () =>
        vi.waitFor(async () => expect(await send(AbortSignal.timeout(100))).toHaveProperty("ok"));

      try {
        await answered();
        front.freeze();
        await expect(send(AbortSignal.timeout(sign === "stalls" ? 5000 : 50))).rejects.toThrow(
          sign === "stalls" ? "sent no data for 50 ms" : "aborted",
        );
        await answered();
        expect(server.sessions).toHaveLength(2);
      } finally {
        front.close();
        await server.close();
      }
    },
  );

  it("opens a new session, which resumes the TLS session, after the server closes the idle one", async () => {
    const server = await listenH2();
    const transport = await directTransport({ http2Wire });
    const url = `https://api.metro.test:${server.port}/`;

    try {
      await sendDirect(transport, url);
      const [first] = server.sessions;
      await new Promise<void>((resolve) => first?.close(resolve));
      await expect(sendDirect(transport, url)).resolves.toMatchObject({ status: 200 });

      expect(server.sessions).toHaveLength(2);
      expect(server.resumed).toEqual([false, true]);
    } finally {
      await server.close();
    }
  });

  it.each([
    { server: "answers only HTTP/1.1", http1: true, worker: false },
    { server: "answers only HTTP/1.1, with the worker", http1: true, worker: true },
    { server: "is reached through an http: base URL", http1: false, worker: false },
  ])("sends the requests through fetch when the server $server", async ({ http1, worker }) => {
    const server = http1
      ? createHttpsServer({ key, cert }, (_request, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "success", op_time_us: 1 }));
        })
      : (await import("node:http")).createServer((_request, response) => {
          response.writeHead(200, { "content-type": "application/json" });
          response.end(JSON.stringify({ status: "success", op_time_us: 1 }));
        });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const api = new UnikraftCloud({
      token: "t",
      baseUrl: `${http1 ? "https" : "http"}://127.0.0.1:${port}`,
      http2Direct: true,
      http2Wire,
      http2Worker: worker,
    }).api.platform.instances;

    try {
      for (let k = 0; k < 2; k++) {
        await expect(api.request({ method: "GET", path: "/" })).resolves.toEqual({
          status: "success",
          op_time_us: 1,
        });
      }
    } finally {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it.each([
    { what: "a header that is longer than a frame", value: "x".repeat(17_000), tableSizes: [] },
    { what: "a header table that shrinks and grows again", value: "x", tableSizes: [0, 4096] },
  ])("shares one session between requests with $what", async ({ value, tableSizes }) => {
    const server = await listenH2((stream, headers, index) => {
      if (index === 0)
        for (const size of tableSizes) stream.session?.settings({ headerTableSize: size });
      ok(stream, headers, index);
    });
    const { direct } = await directTransport({ http2Wire });
    const url = `https://api.metro.test:${server.port}/`;
    const send = (headers: Record<string, string>) => direct?.send(url, { method: "GET", headers });

    try {
      await send({ authorization: "Bearer t" });
      const answers = await Promise.all([
        send({ authorization: "Bearer t", "x-value": value }),
        send({ authorization: "Bearer t" }),
      ]);
      expect(answers).toMatchObject([{ status: 200 }, { status: 200 }]);
      expect(server.seen.map((s) => [s.session, s.authorization])).toEqual(
        Array(3).fill([0, "Bearer t"]),
      );
    } finally {
      await server.close();
    }
  });

  it("holds back no request on a server that names no limit of streams", async () => {
    const held: (() => void)[] = [];
    const server = await listenH2((stream, headers, index) => {
      if (index === 0) return ok(stream, headers, index);
      if (held.push(() => ok(stream, headers, index)) === 150) for (const answer of held) answer();
    });
    const transport = await directTransport({ http2Wire });
    const url = `https://api.metro.test:${server.port}/`;

    try {
      await sendDirect(transport, url);
      await Promise.all(Array.from({ length: 150 }, () => sendDirect(transport, url)));
      expect(server.sessions).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it.each([
    { stage: "the TLS handshake", server: listenSilent, lookup: "answers" },
    ...onLinux({ stage: "the TCP connect", server: listenStopped, lookup: "answers" }),
    { stage: "the address lookup", server: listenSilent, lookup: "never answers" },
  ])(
    "fails a connection that stalls in $stage, and resolves the host again",
    async ({ server, lookup }) => {
      const silent = await server();
      const resolve = vi.fn<Resolver>(() =>
        lookup === "answers" ? Promise.resolve(loopback) : new Promise(() => {}),
      );
      const transport = await directTransport(
        { http2Wire },
        { resolve, direct: { connectTimeoutMs: 50 } },
      );
      const url = `https://api.metro.test:${silent.port}/`;

      try {
        await expect(sendDirect(transport, url)).rejects.toMatchObject({ code: "ETIMEDOUT" });
        await expect(sendDirect(transport, url)).rejects.toMatchObject({ code: "ETIMEDOUT" });
        expect(resolve).toHaveBeenCalledTimes(2);
        await vi.waitFor(() =>
          expect(process.getActiveResourcesInfo()).not.toContain("ConnectWrap"),
        );
      } finally {
        await silent.close();
      }
    },
  );

  it("gives up an early session that is still connecting, so that a later request opens a new one", async () => {
    const server = await listenH2();
    const resolve = vi
      .fn<Resolver>()
      .mockReturnValueOnce(new Promise(() => {}))
      .mockResolvedValue(loopback);
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    const transport = await directTransport(
      { http2Wire },
      { resolve, direct: { earlyConnectTimeoutMs: 50 } },
    );
    const origin = `https://api.metro.test:${server.port}`;

    try {
      transport.direct?.open(origin);
      await vi.advanceTimersByTimeAsync(50);
      vi.useRealTimers();
      await expect(sendDirect(transport, `${origin}/`)).resolves.toMatchObject({ status: 200 });
      expect(resolve).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });

  it("fails a request whose answer does not come in time, and keeps the session for the next", async () => {
    const server = await listenH2((stream, headers, index) => {
      if (index > 0) ok(stream, headers, index);
    });
    const transport = await directTransport({ http2Wire }, { direct: { stallTimeoutMs: 50 } });
    const url = `https://api.metro.test:${server.port}/`;

    try {
      await expect(sendDirect(transport, url)).rejects.toMatchObject({ code: "ETIMEDOUT" });
      await expect(sendDirect(transport, url)).resolves.toMatchObject({ status: 200 });
      expect(server.sessions).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it.each([
    { thread: "the main thread", worker: false },
    { thread: "the worker", worker: true },
  ])(
    "fails a request on $thread when the connection closes in the middle of the answer",
    async ({ worker }) => {
      const server = await listenH2((stream, headers, index) => {
        if (headers[":path"] !== "/cut") return ok(stream, headers, index);
        stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
        stream.write("part", () => stream.session?.destroy());
      });
      const api = new UnikraftCloud({
        token: "t",
        baseUrl: `https://127.0.0.1:${server.port}`,
        http2Direct: true,
        http2Wire,
        http2Worker: worker,
      }).api.platform.instances;

      try {
        if (worker) await workerCarriesRequests(server, api);
        await expect(api.bytes({ method: "GET", path: "/cut" })).rejects.toMatchObject({
          kind: "network",
        });
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    { thread: "the main thread", worker: false },
    { thread: "the worker", worker: true },
  ])(
    "fails a request on $thread when the server resets the stream with NO_ERROR before the whole body",
    async ({ worker }) => {
      const server = await listenH2((stream) => {
        stream.respond({ ":status": 200, "content-length": 20 });
        stream.write("part", () => stream.destroy());
      });
      const sender = worker
        ? createWorkerSender(notSent, Worker, {
            wire: http2Wire,
            cache: cachedLookup(async () => loopback),
          })
        : (await directTransport({ http2Wire })).direct;
      const url = `https://api.metro.test:${server.port}/`;

      try {
        await vi.waitFor(() =>
          expect(sender?.send(url, { method: "GET", headers: {} })).rejects.toThrow(
            /closed the stream before its end \(code 0\)/,
          ),
        );
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    { thread: "the main thread", worker: false },
    { thread: "the worker", worker: true },
  ])(
    "rejects on $thread with the reason of an aborted signal and resets the stream",
    async ({ worker }) => {
      let reset: Promise<number> | undefined;
      const server = await listenH2((stream, headers, index) => {
        if (headers[":path"] !== "/hang") return ok(stream, headers, index);
        reset = new Promise((resolve) =>
          (stream as Http2Stream).on("close", () => resolve(stream.rstCode)),
        );
      });
      const transport = await directTransport({ http2Wire, http2Worker: worker });
      const origin = `https://api.metro.test:${server.port}`;
      const controller = new AbortController();

      try {
        if (worker) {
          transport.direct?.open(origin);
          await workerCarriesRequests(server, {
            request: ({ path }) => sendDirect(transport, origin + path),
          });
        }
        const sent = sendDirect(transport, `${origin}/hang`, controller.signal);
        await vi.waitFor(() => expect(reset).toBeDefined());
        controller.abort(new Error("stop"));
        await expect(sent).rejects.toThrow("stop");
        await expect(reset).resolves.toBe(constants.NGHTTP2_CANCEL);
      } finally {
        await server.close();
      }
    },
  );

  it.each([
    { when: "a proxy variable is set", env: { HTTPS_PROXY: "http://127.0.0.1:9" }, bun: false },
    { when: "the runtime is Bun", env: {}, bun: true },
  ])("is off when $when", async ({ env, bun }) => {
    for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
    if (bun) Object.defineProperty(process.versions, "bun", { value: "1.3.0", configurable: true });
    try {
      const transport = await createTransport({ proxyFromEnv: true, http2Direct: true });
      expect(transport?.direct).toBeUndefined();
    } finally {
      if (bun) delete (process.versions as Record<string, string>).bun;
    }
  });
});

type Frame = { type: number; stream: number };

async function listenRaw(onFrame: (frame: Frame, socket: TLSSocket) => void = () => {}) {
  const received: Buffer[] = [];
  const sockets: TLSSocket[] = [];
  const server = createTlsServer({ key, cert, ALPNProtocols: ["h2"] }, (socket) => {
    sockets.push(socket);
    socket.on("error", () => {});
    socket.setNoDelay(true);
    socket.write(Buffer.from("000000040000000000", "hex"));
    let rest = Buffer.alloc(0);
    let preface = 24;
    socket.on("data", (chunk: Buffer) => {
      received.push(chunk);
      rest = Buffer.concat([rest, chunk]);
      if (preface > 0 && rest.length >= preface) {
        rest = rest.subarray(preface);
        preface = 0;
      }
      while (preface === 0 && rest.length >= 9 && rest.length >= 9 + rest.readUIntBE(0, 3)) {
        const size = 9 + rest.readUIntBE(0, 3);
        onFrame({ type: rest[3] as number, stream: rest.readUInt32BE(5) }, socket);
        rest = rest.subarray(size);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return {
    url: `https://api.metro.test:${(server.address() as AddressInfo).port}/`,
    received: () => Buffer.concat(received).toString("latin1"),
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

const DATA_FRAME = 0x0;
const HEADERS_FRAME = 0x1;
const SETTINGS_FRAME = 0x4;

describe("http2Wire", () => {
  it("reads an answer with padding, a split header block and a Huffman status, in pieces of one byte", async () => {
    const frame = (type: number, flags: number, payload: string) => {
      const size = (payload.length / 2).toString(16).padStart(6, "0");
      const byte = (n: number) => n.toString(16).padStart(2, "0");
      return `${size}${byte(type)}${byte(flags)}00000001${payload}`;
    };
    const tableSizeUpdate = "20";
    const huffmanStatus502 = "48826c02";
    const answer = [
      frame(HEADERS_FRAME, 0x8, `02${tableSizeUpdate}${huffmanStatus502.slice(0, 4)}0000`),
      frame(0x9, 0x4, huffmanStatus502.slice(4)),
      frame(0x0, 0x9, `03${Buffer.from("down").toString("hex")}000000`),
    ].join("");
    const server = await listenRaw(async ({ type }, socket) => {
      if (type !== HEADERS_FRAME) return;
      for (const byte of Buffer.from(answer, "hex")) {
        await new Promise((resolve) => socket.write(Buffer.of(byte), resolve));
      }
    });

    try {
      const got = await sendDirect(await directTransport({ http2Wire: true }), server.url);
      expect(got).toMatchObject({ status: 502, ok: false });
      expect(got.text()).toBe("down");
    } finally {
      await server.close();
    }
  });

  it.each([
    { answer: "a RST_STREAM that is too short", bytes: "000000030000000001" },
    { answer: "a WINDOW_UPDATE that is too short", bytes: "000000080000000000" },
    { answer: "a GOAWAY that is too short", bytes: "00000407000000000000000000" },
    {
      answer: "a body of 4 bytes with a content-length of 10",
      bytes: "000006010400000001880f0d023130" + "00000400010000000170617274",
      error: /closed the stream before its end/,
    },
    { answer: "a PING that is too long", bytes: `000010060000000000${"00".repeat(16)}` },
    { answer: "a SETTINGS that is cut", bytes: "000005040000000000" + "0003000000" },
    {
      answer: "an index of an empty table",
      bytes: "000002010500000001" + "88be",
      error: /header block that the SDK cannot read/,
    },
    {
      answer: "a text that is cut",
      bytes: "000004010500000001" + "88005f61",
      error: /header block that the SDK cannot read/,
    },
    {
      answer: "a header block that does not end",
      bytes: `000000010000000001${"000000090000000001".repeat(64)}`,
      error: /header block that is too long/,
    },
  ])("fails the request, and not the process, on $answer", async ({ bytes, error }) => {
    const server = await listenRaw(({ type }, socket) => {
      if (type === HEADERS_FRAME) socket.write(Buffer.from(bytes, "hex"));
    });

    try {
      const sent = sendDirect(await directTransport({ http2Wire: true }), server.url);
      await expect(sent).rejects.toThrow(error ?? /sent a frame of a wrong size/);
    } finally {
      await server.close();
    }
  });

  it.each([
    { answer: "no status", bytes: "000001010400000001" + "90" },
    { answer: "a status below 100", bytes: "000005010400000001" + "0803303939" },
    { answer: "a 1xx status at its end", bytes: "000005010500000001" + "0803313033" },
    {
      answer: "a first field that is not the status",
      bytes: "00000a010500000001" + "0004" + "782d6964" + "03323030",
    },
    {
      answer: "trailers that do not end the stream",
      bytes: "000001010400000001" + "88" + "000001010400000001" + "88",
    },
  ])("fails only the request that gets an answer with $answer", async ({ bytes }) => {
    const server = await listenRaw(({ type, stream }, socket) => {
      if (type === HEADERS_FRAME && stream === 3) {
        socket.write(Buffer.from(`${bytes}00000101050000000388`, "hex"));
      }
    });
    const transport = await directTransport({ http2Wire: true });

    try {
      const sent = [1, 2].map(() => sendDirect(transport, server.url));
      const [first, second] = await Promise.allSettled(sent);
      expect(first).toMatchObject({ reason: { code: "ERR_HTTP2_STREAM_ERROR" } });
      expect(second).toMatchObject({ value: { status: 200 } });
    } finally {
      await server.close();
    }
  });

  it("sends two large uploads in turns, so that neither waits for the end of the other", async () => {
    const uploads: number[] = [];
    const frames = (2 * (3 * 2 ** 20)) / 16_384;
    const largeWindows = "00000604000000000000047fffffff" + "0000040800000000007fff0000";
    const server = await listenRaw(({ type, stream }, socket) => {
      if (type === SETTINGS_FRAME && uploads.length === 0) {
        socket.write(Buffer.from(largeWindows, "hex"));
      }
      if (type === DATA_FRAME) uploads.push(stream);
    });
    const transport = await directTransport({ http2Wire: true });
    const init = { method: "PUT", headers: {}, body: "x".repeat(3 * 2 ** 20) };

    try {
      const sent = [1, 2].map(() => transport.direct?.send(server.url, init));
      const settled = Promise.allSettled(sent);
      await vi.waitFor(() => expect(uploads.length).toBeGreaterThanOrEqual(frames), 4000);
      const half = uploads.slice(0, frames / 2);
      expect(half.filter((stream) => stream === 3).length).toBeGreaterThan(frames / 8);
      await server.close();
      await settled;
    } finally {
      await server.close().catch(() => {});
    }
  });

  it("sends a header that repeats, such as the token, one time on a connection", async () => {
    let requests = 0;
    const server = await listenRaw(({ type }) => {
      if (type === HEADERS_FRAME) requests++;
    });
    const transport = await directTransport({ http2Wire: true });
    const init = { method: "GET", headers: { authorization: "Bearer the-token" } };

    try {
      const sent = [1, 2, 3].map(() => transport.direct?.send(server.url, init));
      await vi.waitFor(() => expect(requests).toBe(3));
      expect(server.received().split("Bearer the-token")).toHaveLength(2);
      await server.close();
      await expect(Promise.all(sent)).rejects.toMatchObject({ code: "ECONNRESET" });
    } finally {
      await server.close().catch(() => {});
    }
  });
});

function runChild(body: string): Promise<{ code: number | null; stderr: string }> {
  const index = fileURLToPath(new URL("../src/index.ts", import.meta.url));
  const hooks = fileURLToPath(new URL("./fixtures/ts-hooks.mjs", import.meta.url));
  const code = `import { UnikraftCloud } from ${JSON.stringify(index)};\n${body}`;
  const child = spawn(
    process.execPath,
    ["--import", hooks, "--input-type=module", "--eval", code],
    {
      env: { ...process.env, NODE_NO_WARNINGS: "1", NODE_TLS_REJECT_UNAUTHORIZED: "0" },
      timeout: 4000,
    },
  );
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve) => {
    child.on("exit", (code) => resolve({ code, stderr }));
  });
}

describe.each(engines)("the early session with http2Wire $http2Wire", ({ http2Wire }) => {
  it("opens the direct session when the client is made, and the first request uses it", async () => {
    const server = await listenH2();
    const ukc = new UnikraftCloud({
      token: "t",
      baseUrl: `https://127.0.0.1:${server.port}`,
      http2Direct: true,
      http2Wire,
    });

    try {
      await vi.waitFor(() => expect(server.sessions).toHaveLength(1));
      await ukc.api.platform.instances.request({ method: "GET", path: "/" });
      expect(server.sessions).toHaveLength(1);
    } finally {
      await server.close();
    }
  });

  it("does not throw for a host that refuses the connection, and the request reports the failure", async () => {
    const silent = await listenSilent();
    await silent.close();
    const ukc = new UnikraftCloud({
      token: "t",
      baseUrl: `https://127.0.0.1:${silent.port}`,
      http2Direct: true,
      http2Wire,
    });

    await expect(
      ukc.api.platform.instances.request({ method: "GET", path: "/" }),
    ).rejects.toMatchObject({ kind: "network", message: expect.stringContaining("ECONNREFUSED") });
  });

  async function listenClosed() {
    const server = await listenSilent();
    await server.close();
    return { port: server.port, close: async () => {} };
  }

  it.each(
    [false, true].flatMap((worker) => [
      { client: "sends a request and returns", server: () => listenH2(), request: true, worker },
      {
        client: "connects to a host that never ends the handshake",
        server: listenSilent,
        request: false,
        worker,
      },
      { client: "connects to a port that refuses", server: listenClosed, request: false, worker },
      ...onLinux({
        client: "connects to an address that never answers",
        server: listenStopped,
        request: false,
        worker,
      }),
    ]),
  )(
    "lets the process exit by itself when the client $client (worker: $worker)",
    async ({ server: listen, request, worker }) => {
      const server = await listen();
      const options = `{ token: "t", baseUrl: "https://127.0.0.1:${server.port}", http2Wire: ${http2Wire}, http2Direct: true, http2Worker: ${worker} }`;
      const body = request
        ? `const ukc = new UnikraftCloud(${options});
         await ukc.api.platform.instances.request({ method: "GET", path: "/" });`
        : `new UnikraftCloud(${options});`;

      try {
        await expect(runChild(body)).resolves.toEqual({ code: 0, stderr: "" });
      } finally {
        await server.close();
      }
    },
  );
});

describe.each(engines)("http2Worker with http2Wire $http2Wire", ({ http2Wire }) => {
  it("carries the requests on the worker's session once it is up, and reads every kind of answer", async () => {
    const server = await listenH2(byPath);
    const api = new UnikraftCloud({
      token: "t",
      baseUrl: `https://127.0.0.1:${server.port}`,
      http2Worker: true,
      http2Wire,
    }).api.platform.instances;

    try {
      await workerCarriesRequests(server, api);
      const before = server.sessions.length;
      await Promise.all(
        Array.from({ length: 50 }, (_, k) =>
          api.request({ method: "POST", path: "/v1/instances", body: { k } }),
        ),
      );
      await api.request({ method: "GET", path: "/headers" }, { headers: oddHeaders });
      expectOddHeaders(server.seen.at(-1));
      await expect(api.request({ method: "GET", path: "/missing" })).rejects.toMatchObject({
        kind: "http",
        status: 404,
        message: "no such instance",
      });
      await expect(api.request({ method: "GET", path: "/unchanged" })).rejects.toMatchObject({
        kind: "http",
        status: 304,
      });
      await expect(api.bytes({ method: "GET", path: "/bytes" })).resolves.toEqual(
        new Uint8Array([0, 1, 255]),
      );

      expect(server.sessions).toHaveLength(before);
      expect(server.seen.filter((s) => s.method === "POST").map((s) => s.session)).toEqual(
        Array(50).fill(0),
      );
    } finally {
      await server.close();
    }
  });

  it("connects to the next address when the first refuses, and asks the main thread for the addresses of each session", async () => {
    const server = await listenH2();
    const lookup = vi.fn<LookupFunction>((_hostname, _options, callback) =>
      callback(null, [{ address: "::1", family: 6 }, ...loopback]),
    );
    const sender = createWorkerSender(notSent, Worker, {
      wire: http2Wire,
      cache: { lookup, forget: vi.fn() },
    });
    const send = () =>
      sender.send(`https://api.metro.test:${server.port}/`, { method: "GET", headers: {} });

    try {
      await vi.waitFor(() => expect(send()).resolves.toMatchObject({ status: 200 }));
      const [first] = server.sessions;
      await new Promise<void>((resolve) => first?.close(resolve));
      await expect(send()).resolves.toMatchObject({ status: 200 });
      expect(server.sessions).toHaveLength(2);
      expect(lookup).toHaveBeenCalledTimes(2);
    } finally {
      await server.close();
    }
  });

  it("answers the next request, and opens no connection, when an answer of the DNS comes too late", async () => {
    const server = await listenH2();
    let late: (() => void) | undefined;
    const lookup = vi.fn<LookupFunction>((_hostname, _options, callback) => {
      const answer = () => callback(null, loopback);
      if (lookup.mock.calls.length === 2) late = answer;
      else answer();
    });
    const sender = createWorkerSender(notSent, Worker, {
      connectTimeoutMs: 200,
      wire: http2Wire,
      cache: { lookup, forget: vi.fn() },
    });
    const send = () =>
      sender.send(`https://api.metro.test:${server.port}/`, { method: "GET", headers: {} });

    try {
      await vi.waitFor(() => expect(send()).resolves.toMatchObject({ status: 200 }));
      await new Promise<void>((resolve) => server.sessions[0]?.close(resolve));
      await expect(send()).rejects.toMatchObject({ code: "ETIMEDOUT" });
      await expect(send()).resolves.toMatchObject({ status: 200 });
      late?.();
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(lookup).toHaveBeenCalledTimes(3);
      expect(server.sessions).toHaveLength(2);
    } finally {
      await server.close();
    }
  });

  it("fails the requests in a worker that stops, and sends the next requests on the main thread", async () => {
    class FakeWorker extends EventEmitter {
      static last?: FakeWorker;
      constructor() {
        super();
        FakeWorker.last = this;
      }
      postMessage() {}
      ref() {}
      unref() {}
      terminate() {
        return Promise.resolve(0);
      }
    }
    const main: DirectSender = {
      send: vi.fn(() => Promise.resolve({ ok: true, status: 200 } as never)),
      open: () => true,
      takes: () => true,
    };
    const sender = createWorkerSender(main, FakeWorker as unknown as typeof Worker);
    const origin = "https://api.metro.test";

    sender.open(origin);
    const worker = FakeWorker.last as FakeWorker;
    worker.emit("message", [{ t: "up" }]);
    const sent = sender.send(`${origin}/v1/instances`, { method: "GET", headers: {} });
    worker.emit("exit", 1);

    await expect(sent).rejects.toThrow(/stopped \(exit code 1\)/);
    await expect(
      sender.send(`${origin}/v1/instances`, { method: "GET", headers: {} }),
    ).resolves.toMatchObject({ status: 200 });
    expect(main.send).toHaveBeenCalledOnce();
  });
});
