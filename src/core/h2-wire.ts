// SPDX-License-Identifier: BSD-3-Clause
// Copyright (c) 2026, Unikraft GmbH.

import type { TLSSocket } from "node:tls";
import type { AnswerHeaders, Http2Module, Http2Session, Http2Stream } from "./h2.js";

const DATA = 0x0;
const HEADERS = 0x1;
const RST_STREAM = 0x3;
const SETTINGS = 0x4;
const PUSH_PROMISE = 0x5;
const PING = 0x6;
const GOAWAY = 0x7;
const WINDOW_UPDATE = 0x8;
const CONTINUATION = 0x9;

const END_STREAM = 0x1;
const ACK = 0x1;
const END_HEADERS = 0x4;
const PADDED = 0x8;
const PRIORITY = 0x20;

const SETTINGS_HEADER_TABLE_SIZE = 0x1;
const SETTINGS_ENABLE_PUSH = 0x2;
const SETTINGS_MAX_CONCURRENT_STREAMS = 0x3;
const SETTINGS_INITIAL_WINDOW_SIZE = 0x4;

const NO_ERROR = 0x0;
const PROTOCOL_ERROR = 0x1;
const FLOW_CONTROL_ERROR = 0x3;
const FRAME_SIZE_ERROR = 0x6;
const REFUSED_STREAM = 0x7;
const CANCEL = 0x8;
const COMPRESSION_ERROR = 0x9;
const ENHANCE_YOUR_CALM = 0xb;

const FRAME_HEADER = 9;
const DEFAULT_WINDOW = 65_535;
const MAX_WINDOW = 0x7fff_ffff;
// Each side must take frames of this size, and larger ones need a setting of the
// receiver (RFC 9113, section 4.2).
const MAX_FRAME = 16_384;
const MAX_HEADER_PARTS = 64;
const DEFAULT_TABLE_SIZE = 4_096;
const LAST_STREAM_ID = 0x7fff_ffff;

// A server should allow at least this many (RFC 9113, section 6.5.2).
// `node:http2` takes it too, until the first SETTINGS.
const STREAMS_BEFORE_SETTINGS = 100;

const MAX_UNSENT_BYTES = 2 ** 20;

const PREFACE = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n";

// Indexes in the static table of HPACK (RFC 7541, appendix A).
const STATIC_FIELDS = new Map([
  [":method: GET", 2],
  [":method: POST", 3],
  [":path: /", 4],
  [":scheme: https", 7],
]);
const CONTENT_LENGTH_INDEX = 28;
const STATIC_NAMES = new Map([
  [":authority", 1],
  [":method", 2],
  [":path", 4],
  ["accept", 19],
  ["authorization", 23],
  ["content-length", CONTENT_LENGTH_INDEX],
  ["content-type", 31],
  ["user-agent", 58],
]);
const STATIC_STATUS = [200, 204, 206, 304, 400, 404, 500];
const FIRST_STATUS_INDEX = 8;
const LAST_STATUS_INDEX = 14;
/** `:status` as text and in the Huffman code of HPACK. */
const STATUS_NAMES = new Set([":status", "\xb8\x84\x8d\x36\xa3"]);
const LAST_STATIC_INDEX = 61;
const STATIC_TABLE_LENGTH = 61;

const FIELD_NAME = /^:?[!#$%&'*+\-.^_`|~0-9a-z]+$/;
const FIELD_VALUE = /^[^\0\r\n\u0100-\uffff]*$/;
// RFC 9113, section 8.2.2.
const HTTP1_ONLY_FIELDS = new Set([
  "connection",
  "http2-settings",
  "keep-alive",
  "proxy-connection",
  "transfer-encoding",
  "upgrade",
]);

const MAX_SHARED_PATH_LENGTH = 32;

function streamError(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

class FrameWriter {
  #bytes = Buffer.allocUnsafeSlow(4_096);
  length = 0;

  reserve(size: number): Buffer {
    const needed = this.length + size;
    if (needed > this.#bytes.length) {
      const grown = Buffer.allocUnsafeSlow(Math.max(needed, this.#bytes.length * 2));
      this.#bytes.copy(grown, 0, 0, this.length);
      this.#bytes = grown;
    }
    return this.#bytes;
  }

  byte(value: number): void {
    this.reserve(1)[this.length++] = value;
  }

  bytes(value: Uint8Array): void {
    this.reserve(value.length).set(value, this.length);
    this.length += value.length;
  }

  uint32(value: number): void {
    this.reserve(4).writeUInt32BE(value, this.length);
    this.length += 4;
  }

  uint16(value: number): void {
    this.reserve(2).writeUInt16BE(value, this.length);
    this.length += 2;
  }

  latin1(value: string): void {
    this.reserve(value.length).write(value, this.length, "latin1");
    this.length += value.length;
  }

  frame(type: number, flags: number, streamId: number): number {
    const start = this.length;
    this.reserve(FRAME_HEADER);
    this.length += 3;
    this.byte(type);
    this.byte(flags);
    this.uint32(streamId);
    return start;
  }

  endFrame(start: number): void {
    const size = this.length - start - FRAME_HEADER;
    this.#bytes.writeUIntBE(size, start, 3);
  }

  /** An integer with a prefix of `bits` bits (RFC 7541, section 5.1). */
  integer(first: number, bits: number, value: number): void {
    const max = (1 << bits) - 1;
    if (value < max) {
      this.byte(first | value);
      return;
    }
    this.byte(first | max);
    let rest = value - max;
    while (rest >= 128) {
      this.byte((rest & 127) | 128);
      rest >>>= 7;
    }
    this.byte(rest);
  }

  string(value: string): void {
    this.integer(0, 7, value.length);
    this.latin1(value);
  }

  takeFrom(start: number): Buffer {
    const block = Buffer.from(this.#bytes.subarray(start, this.length));
    this.length = start;
    return block;
  }

  take(): Buffer {
    const taken = this.#bytes.subarray(0, this.length);
    this.#bytes = Buffer.allocUnsafeSlow(4_096);
    this.length = 0;
    return taken;
  }
}

class HpackEncoder {
  #limit = DEFAULT_TABLE_SIZE;
  #size = 0;
  #smallestNewLimit: number | undefined;
  #inserted = 0;
  readonly #entries: { field: string; size: number }[] = [];
  readonly #positions = new Map<string, number>();

  setLimit(limit: number): void {
    const next = Math.min(limit, DEFAULT_TABLE_SIZE);
    if (next === this.#limit) return;
    this.#limit = next;
    this.#smallestNewLimit = Math.min(next, this.#smallestNewLimit ?? next);
    this.#evict(0);
  }

  start(out: FrameWriter): void {
    const smallest = this.#smallestNewLimit;
    if (smallest === undefined) return;
    this.#smallestNewLimit = undefined;
    // The server must see the smallest limit too, because it evicts what this
    // table evicted (RFC 7541, section 4.2).
    if (smallest < this.#limit) out.integer(0x20, 5, smallest);
    out.integer(0x20, 5, this.#limit);
  }

  encode(out: FrameWriter, name: string, value: string): void {
    const field = `${name}: ${value}`;
    const fixed = STATIC_FIELDS.get(field);
    if (fixed !== undefined) {
      out.integer(0x80, 7, fixed);
      return;
    }
    const position = this.#positions.get(field);
    if (position !== undefined) {
      out.integer(0x80, 7, STATIC_TABLE_LENGTH + this.#inserted - position);
      return;
    }
    const size = name.length + value.length + 32;
    const repeats =
      name !== "content-length" && !(name === ":path" && value.length > MAX_SHARED_PATH_LENGTH);
    const indexed = repeats && size <= this.#limit;
    const nameIndex = STATIC_NAMES.get(name) ?? 0;
    if (indexed) out.integer(0x40, 6, nameIndex);
    else out.integer(0x00, 4, nameIndex);
    if (nameIndex === 0) out.string(name);
    out.string(value);
    if (indexed) {
      this.#evict(size);
      this.#entries.push({ field, size });
      this.#size += size;
      this.#positions.set(field, this.#inserted++);
    }
  }

  #evict(room: number): void {
    while (this.#size + room > this.#limit) {
      const oldest = this.#entries.shift();
      if (!oldest) return;
      this.#size -= oldest.size;
      this.#positions.delete(oldest.field);
    }
  }
}

class FieldReader {
  at = 0;
  readonly block: Buffer;

  constructor(block: Buffer) {
    this.block = block;
  }

  /** An integer with a prefix of `bits` bits (RFC 7541, section 5.1). */
  integer(bits: number): number {
    const max = (1 << bits) - 1;
    let value = (this.block[this.at++] ?? 0) & max;
    if (value < max) return value;
    for (let scale = 1; ; scale *= 128) {
      const byte = this.block[this.at++] ?? 0;
      value += (byte & 127) * scale;
      if (byte < 128) return value;
    }
  }

  string(): { huffman: boolean; bytes: Buffer } {
    const huffman = ((this.block[this.at] ?? 0) & 0x80) !== 0;
    const start = this.integer(7) + this.at;
    const bytes = this.block.subarray(this.at, start);
    this.at = start;
    return { huffman, bytes };
  }

  digits(): string {
    const { huffman, bytes } = this.string();
    const digits = huffman ? huffmanDigits(bytes) : bytes.toString("latin1");
    return /^\d+$/.test(digits) ? digits : "";
  }
}

interface AnswerFields {
  status?: number;
  length?: number;
}

/**
 * `:status` is the first field of every answer (RFC 9113, sections 8.3 and
 * 8.3.2), also when the server spells its name out. The session tells the server
 * to keep an empty table, so no field can be an index in a dynamic table.
 * Returns `undefined` for a wrong index or a cut block.
 */
function readAnswer(block: Buffer): AnswerFields | undefined {
  const fields = new FieldReader(block);
  const answer: AnswerFields = {};
  let first = true;
  while (fields.at < block.length) {
    const byte = block[fields.at] as number;
    if ((byte & 0xe0) === 0x20) {
      fields.integer(5);
      continue;
    }
    if (byte & 0x80) {
      const index = fields.integer(7);
      if (index === 0 || index > LAST_STATIC_INDEX) return undefined;
      if (first) answer.status = STATIC_STATUS[index - FIRST_STATUS_INDEX];
      first = false;
      continue;
    }
    const nameIndex = fields.integer((byte & 0xc0) === 0x40 ? 6 : 4);
    if (nameIndex > LAST_STATIC_INDEX) return undefined;
    const name = nameIndex === 0 ? fields.string().bytes.toString("latin1") : "";
    if (first) {
      const isStatus =
        STATUS_NAMES.has(name) ||
        (nameIndex >= FIRST_STATUS_INDEX && nameIndex <= LAST_STATUS_INDEX);
      const digits = fields.digits();
      if (isStatus && digits.length === 3) answer.status = Number(digits);
      first = false;
    } else if (nameIndex === CONTENT_LENGTH_INDEX || name === "content-length") {
      const digits = fields.digits();
      if (digits) answer.length = Number(digits);
    } else {
      fields.string();
    }
  }
  return fields.at === block.length ? answer : undefined;
}

/**
 * In the Huffman code of HPACK (RFC 7541, appendix B), `0` to `2` have 5 bits,
 * and `3` to `9` have 6 bits.
 */
function huffmanDigits(value: Buffer): string {
  let digits = "";
  let bits = 0;
  let left = 0;
  for (const byte of value) {
    bits = ((bits & ((1 << left) - 1)) << 8) | byte;
    left += 8;
    while (left >= 5) {
      const five = (bits >> (left - 5)) & 0x1f;
      if (five <= 2) {
        digits += five;
        left -= 5;
        continue;
      }
      if (left < 6) break;
      const six = (bits >> (left - 6)) & 0x3f;
      // Ones fill the last byte (RFC 7541, section 5.2), and no digit starts
      // with six.
      if (six === 0x3f) return digits;
      if (six < 0x19 || six > 0x1f) return "";
      digits += six - 0x19 + 3;
      left -= 6;
    }
  }
  return digits;
}

type StreamEvent = "response" | "data" | "end" | "error" | "close";

class WireStream implements Http2Stream {
  id = 0;
  rstCode: number | undefined = NO_ERROR;
  body: string | Buffer | undefined;
  onSent: (() => void) | undefined;
  writableFinished: boolean;
  sent = 0;
  window = 0;
  status = 0;
  answered = false;
  unacknowledged = 0;
  readonly headers: Record<string, string>;
  readonly endStream: boolean;
  readonly #session: WireSession;
  readonly #listeners: Partial<Record<StreamEvent, (argument?: any) => void>> = {};

  constructor(session: WireSession, headers: Record<string, string>, endStream: boolean) {
    this.#session = session;
    this.headers = headers;
    this.endStream = endStream;
    this.writableFinished = endStream;
  }

  on(event: string, listener: (argument?: any) => void): this {
    this.#listeners[event as StreamEvent] = listener;
    return this;
  }

  emit(event: StreamEvent, argument?: unknown): void {
    this.#listeners[event]?.(argument);
  }

  end(body: string | Buffer, onSent: () => void): void {
    this.body = body;
    this.onSent = onSent;
  }

  close(code: number = NO_ERROR): void {
    this.#session.cancel(this, code);
  }
}

type SessionEvent = "connect" | "error" | "close" | "goaway";

interface HeaderBlock {
  id: number;
  endStream: boolean;
  parts: Buffer[];
}

class WireSession implements Http2Session {
  closed = false;
  destroyed = false;
  alpnProtocol: string | undefined;

  readonly #socket: TLSSocket;
  readonly #listeners: Partial<Record<SessionEvent, ((argument?: unknown) => void)[]>> = {};
  readonly #authority: string;
  readonly #encoder = new HpackEncoder();
  readonly #streams = new Map<number, WireStream>();
  readonly #unsent = new Set<WireStream>();
  readonly #blocked = new Set<WireStream>();
  #lastParts: WireStream[] = [];
  #pings: ((error: Error | null) => void)[] = [];
  #out = new FrameWriter();
  #flushing = false;
  #connected = false;
  #nextId = 1;
  #maxStreams = STREAMS_BEFORE_SETTINGS;
  #hasSettings = false;
  #streamWindow = DEFAULT_WINDOW;
  #sendWindow = DEFAULT_WINDOW;
  #unacknowledged = 0;
  #rest: Buffer | undefined;
  #headerBlock: HeaderBlock | undefined;
  #goAwayCode = NO_ERROR;

  constructor(origin: string, socket: TLSSocket) {
    this.#authority = new URL(origin).host;
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.once("secureConnect", () => {
      this.alpnProtocol = socket.alpnProtocol || undefined;
      if (this.alpnProtocol === "h2") {
        this.#connected = true;
        this.#hello();
        this.#flush();
      }
      this.#emit("connect");
    });
    socket.on("data", (chunk: Buffer) => this.#read(chunk));
    socket.on("drain", () => {
      if (this.#blocked.size > 0) this.#schedule();
    });
    socket.on("error", (error) => this.destroy(error));
    socket.on("end", () => this.destroy());
    socket.on("close", () => this.destroy());
  }

  on(event: string, listener: (argument?: any) => void): this {
    const listeners = this.#listeners[event as SessionEvent];
    if (listeners) listeners.push(listener);
    else this.#listeners[event as SessionEvent] = [listener];
    return this;
  }

  once(event: string, listener: (argument?: unknown) => void): this {
    let called = false;
    return this.on(event, (argument) => {
      if (called) return;
      called = true;
      listener(argument);
    });
  }

  #emit(event: SessionEvent, argument?: unknown): void {
    for (const listener of this.#listeners[event] ?? []) listener(argument);
  }

  get connecting(): boolean {
    return !this.#connected && !this.destroyed;
  }

  ref(): void {
    this.#socket.ref();
  }

  unref(): void {
    this.#socket.unref();
  }

  request(headers: Record<string, string>, { endStream }: { endStream: boolean }): Http2Stream {
    for (const name in headers) {
      if (!FIELD_NAME.test(name) || HTTP1_ONLY_FIELDS.has(name)) {
        throw streamError(`HTTP/2 does not allow the header "${name}".`, "ERR_INVALID_HTTP_TOKEN");
      }
      if (!FIELD_VALUE.test(headers[name] as string)) {
        throw streamError(
          `The value of the header "${name}" has a character that HTTP does not allow.`,
          "ERR_INVALID_CHAR",
        );
      }
    }
    const stream = new WireStream(this, headers, endStream);
    this.#unsent.add(stream);
    this.#schedule();
    return stream;
  }

  ping(callback: (error: Error | null) => void): void {
    this.#pings.push(callback);
    const start = this.#out.frame(PING, 0, 0);
    this.#out.bytes(new Uint8Array(8));
    this.#out.endFrame(start);
    this.#schedule();
  }

  cancel(stream: WireStream, code: number): void {
    if (this.#unsent.delete(stream)) return;
    if (!this.#streams.has(stream.id)) return;
    stream.rstCode = code;
    this.#blocked.delete(stream);
    this.#reset(stream.id, code);
    this.#forget(stream);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.#endIfDone();
  }

  destroy(error?: Error): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.closed = true;
    const streams = [...this.#streams.values(), ...this.#unsent];
    this.#streams.clear();
    this.#unsent.clear();
    this.#blocked.clear();
    this.#socket.destroy();
    const reason = error ?? this.#closedError();
    for (const stream of streams) {
      stream.rstCode = CANCEL;
      stream.emit("error", reason);
      stream.emit("close");
    }
    if (error) this.#emit("error", error);
    this.#emitClose();
  }

  #emitClose(): void {
    const pings = this.#pings;
    this.#pings = [];
    for (const callback of pings) {
      callback(streamError("The connection closed before the answer to a ping.", "ECONNRESET"));
    }
    this.#emit("close");
  }

  #hello(): void {
    const out = this.#out;
    out.latin1(PREFACE);
    const start = out.frame(SETTINGS, 0, 0);
    for (const [setting, value] of [
      [SETTINGS_HEADER_TABLE_SIZE, 0],
      [SETTINGS_ENABLE_PUSH, 0],
      [SETTINGS_INITIAL_WINDOW_SIZE, MAX_WINDOW],
    ] as const) {
      out.uint16(setting);
      out.uint32(value);
    }
    out.endFrame(start);
    this.#windowUpdate(0, MAX_WINDOW - DEFAULT_WINDOW);
  }

  #windowUpdate(id: number, increment: number): void {
    const start = this.#out.frame(WINDOW_UPDATE, 0, id);
    this.#out.uint32(increment);
    this.#out.endFrame(start);
    this.#schedule();
  }

  #reset(id: number, code: number): void {
    const start = this.#out.frame(RST_STREAM, 0, id);
    this.#out.uint32(code);
    this.#out.endFrame(start);
    this.#schedule();
  }

  #schedule(): void {
    if (this.#flushing || !this.#connected || this.destroyed) return;
    this.#flushing = true;
    process.nextTick(() => this.#flush());
  }

  #flush(): void {
    this.#flushing = false;
    if (this.destroyed) return;
    for (const stream of [...this.#blocked]) {
      if (this.#isFull()) break;
      this.#writeBody(stream);
    }
    for (const stream of this.#unsent) {
      if (this.closed || this.#streams.size >= this.#maxStreams) break;
      if (!stream.endStream && stream.body === undefined) continue;
      this.#unsent.delete(stream);
      this.#open(stream);
    }
    if (this.#out.length > 0) {
      const ended = this.#lastParts;
      if (ended.length > 0) this.#lastParts = [];
      this.#socket.write(this.#out.take(), () => {
        for (const stream of ended) this.#uploaded(stream);
      });
    }
    this.#endIfDone();
  }

  #uploaded(stream: WireStream): void {
    stream.writableFinished = true;
    if (stream.answered && this.#streams.has(stream.id)) this.#forget(stream);
  }

  #open(stream: WireStream): void {
    stream.id = this.#nextId;
    this.#nextId += 2;
    stream.window = this.#streamWindow;
    this.#streams.set(stream.id, stream);
    const out = this.#out;
    const flags = stream.endStream ? END_STREAM : 0;
    const start = out.frame(HEADERS, END_HEADERS | flags, stream.id);
    this.#encoder.start(out);
    const { ":method": method, ":path": path, host, ...fields } = stream.headers;
    this.#encoder.encode(out, ":method", method as string);
    this.#encoder.encode(out, ":scheme", "https");
    this.#encoder.encode(out, ":authority", host ?? this.#authority);
    this.#encoder.encode(out, ":path", path as string);
    for (const name in fields) this.#encoder.encode(out, name, fields[name] as string);
    if (out.length - start - FRAME_HEADER > MAX_FRAME) {
      const block = out.takeFrom(start).subarray(FRAME_HEADER);
      for (let at = 0; at < block.length; at += MAX_FRAME) {
        const last = at + MAX_FRAME >= block.length ? END_HEADERS : 0;
        const part = out.frame(
          at === 0 ? HEADERS : CONTINUATION,
          at === 0 ? flags : last,
          stream.id,
        );
        out.bytes(block.subarray(at, at + MAX_FRAME));
        out.endFrame(part);
      }
    } else {
      out.endFrame(start);
    }
    if (!stream.endStream) this.#writeBody(stream);
    // A connection cannot use a stream ID again (RFC 9113, section 5.1.1), so the
    // next request needs a new connection.
    if (this.#nextId > LAST_STREAM_ID) this.#retire(LAST_STREAM_ID);
  }

  #writeBody(stream: WireStream): void {
    const out = this.#out;
    if (typeof stream.body === "string") stream.body = Buffer.from(stream.body, "utf8");
    const body = stream.body as Buffer;
    this.#blocked.delete(stream);
    for (;;) {
      const left = body.length - stream.sent;
      const size = Math.min(left, MAX_FRAME, stream.window, this.#sendWindow);
      if (left > 0 && (size <= 0 || (stream.sent > 0 && this.#isFull()))) {
        this.#blocked.add(stream);
        return;
      }
      const last = size === left;
      const start = out.frame(DATA, last ? END_STREAM : 0, stream.id);
      out.bytes(body.subarray(stream.sent, stream.sent + size));
      out.endFrame(start);
      stream.sent += size;
      stream.window -= size;
      this.#sendWindow -= size;
      stream.onSent?.();
      if (last) {
        this.#lastParts.push(stream);
        return;
      }
    }
  }

  #isFull(): boolean {
    return (
      this.#sendWindow <= 0 || this.#socket.writableLength + this.#out.length >= MAX_UNSENT_BYTES
    );
  }

  #forget(stream: WireStream): void {
    this.#streams.delete(stream.id);
    stream.emit("close");
    if (this.#unsent.size > 0) this.#schedule();
    this.#endIfDone();
  }

  #endIfDone(): void {
    if (this.closed && !this.destroyed && this.#streams.size === 0 && this.#unsent.size === 0) {
      this.#goAway(NO_ERROR);
      this.destroyed = true;
      // Not `destroySoon`: when a frame arrives for a closed socket, the kernel
      // drops the unsent end of an upload.
      this.#socket.end();
      this.#emitClose();
    }
  }

  #goAway(code: number): void {
    if (!this.#connected) return;
    const start = this.#out.frame(GOAWAY, 0, 0);
    this.#out.uint32(0);
    this.#out.uint32(code);
    this.#out.endFrame(start);
    this.#socket.write(this.#out.take());
  }

  #fail(code: number, message: string): void {
    this.#goAway(code);
    this.destroy(streamError(message, "ERR_HTTP2_SESSION_ERROR"));
  }

  #retire(lastId: number): void {
    this.closed = true;
    this.#emit("goaway");
    // A server must not run a stream above the last ID (RFC 9113, section 6.8),
    // but Node's server runs one that arrives before its GOAWAY goes out. The
    // SDK takes that risk only after a GOAWAY with no error.
    const code = this.#goAwayCode === NO_ERROR ? REFUSED_STREAM : CANCEL;
    for (const stream of this.#streams.values()) if (stream.id > lastId) this.#drop(stream, code);
    for (const stream of this.#unsent) this.#drop(stream, REFUSED_STREAM);
    this.#endIfDone();
  }

  #drop(stream: WireStream, code: number): void {
    this.#unsent.delete(stream);
    this.#blocked.delete(stream);
    this.#streams.delete(stream.id);
    stream.rstCode = code;
    stream.emit("error", this.#closedError());
    stream.emit("close");
  }

  #closedError(): Error {
    const code = this.#goAwayCode === NO_ERROR ? "" : ` (code ${this.#goAwayCode})`;
    return streamError(`The connection closed before the answer${code}.`, "ECONNRESET");
  }

  #read(chunk: Buffer): void {
    if (this.destroyed) return;
    const bytes = this.#rest ? Buffer.concat([this.#rest, chunk]) : chunk;
    this.#rest = undefined;
    let at = 0;
    while (!this.destroyed && bytes.length - at >= FRAME_HEADER) {
      const size = bytes.readUIntBE(at, 3);
      if (size > MAX_FRAME) {
        this.#fail(FRAME_SIZE_ERROR, "The server sent a frame that is too long.");
        return;
      }
      const end = at + FRAME_HEADER + size;
      if (bytes.length < end) break;
      this.#frame(
        bytes[at + 3] as number,
        bytes[at + 4] as number,
        bytes.readUInt32BE(at + 5) & LAST_STREAM_ID,
        bytes.subarray(at + FRAME_HEADER, end),
      );
      at = end;
    }
    if (at < bytes.length) this.#rest = bytes.subarray(at);
    if (this.#unacknowledged > MAX_WINDOW / 2) {
      this.#windowUpdate(0, this.#unacknowledged);
      this.#unacknowledged = 0;
    }
  }

  #frame(type: number, flags: number, id: number, payload: Buffer): void {
    if (!hasValidSize(type, payload.length)) {
      this.#fail(FRAME_SIZE_ERROR, "The server sent a frame of a wrong size.");
      return;
    }
    if (this.#headerBlock && type !== CONTINUATION) {
      this.#fail(PROTOCOL_ERROR, "The server sent a frame inside a header block.");
      return;
    }
    switch (type) {
      case DATA: {
        this.#unacknowledged += payload.length;
        const stream = this.#streams.get(id);
        if (!stream || stream.answered) return;
        const data = flags & PADDED ? unpad(payload) : payload;
        if (data === undefined || stream.status === 0) {
          this.#fail(PROTOCOL_ERROR, "The server sent data that does not fit an answer.");
          return;
        }
        stream.unacknowledged += payload.length;
        if (data.length > 0) stream.emit("data", data);
        if (flags & END_STREAM) {
          this.#ended(stream);
        } else if (stream.unacknowledged > MAX_WINDOW / 2) {
          this.#windowUpdate(id, stream.unacknowledged);
          stream.unacknowledged = 0;
        }
        return;
      }
      case HEADERS: {
        let fragment = flags & PADDED ? unpad(payload) : payload;
        if (fragment && flags & PRIORITY) fragment = fragment.subarray(5);
        if (fragment === undefined) {
          this.#fail(PROTOCOL_ERROR, "The server sent a header block with wrong padding.");
          return;
        }
        this.#headerBlock = { id, endStream: (flags & END_STREAM) !== 0, parts: [fragment] };
        if (flags & END_HEADERS) this.#answer();
        return;
      }
      case CONTINUATION:
        if (this.#headerBlock?.id !== id) {
          this.#fail(PROTOCOL_ERROR, "The server sent a header block that does not start.");
          return;
        }
        if (this.#headerBlock.parts.push(payload) > MAX_HEADER_PARTS) {
          this.#fail(ENHANCE_YOUR_CALM, "The server sent a header block that is too long.");
          return;
        }
        if (flags & END_HEADERS) this.#answer();
        return;
      case RST_STREAM: {
        const stream = this.#streams.get(id);
        if (!stream) return;
        stream.rstCode = payload.readUInt32BE(0);
        this.#blocked.delete(stream);
        stream.emit(
          "error",
          streamError(
            `The server closed the stream before its end (code ${stream.rstCode}).`,
            "ERR_HTTP2_STREAM_ERROR",
          ),
        );
        this.#forget(stream);
        return;
      }
      case SETTINGS:
        if (!(flags & ACK)) this.#settings(payload);
        return;
      case PING:
        if (flags & ACK) {
          this.#pings.shift()?.(null);
        } else {
          const start = this.#out.frame(PING, ACK, 0);
          this.#out.bytes(payload);
          this.#out.endFrame(start);
          this.#schedule();
        }
        return;
      case GOAWAY:
        this.#goAwayCode ||= payload.readUInt32BE(4);
        this.#retire(payload.readUInt32BE(0) & LAST_STREAM_ID);
        return;
      case WINDOW_UPDATE: {
        const increment = payload.readUInt32BE(0) & MAX_WINDOW;
        const stream = this.#streams.get(id);
        if (id === 0) this.#sendWindow += increment;
        else if (stream) stream.window += increment;
        if (this.#sendWindow > MAX_WINDOW) {
          this.#fail(FLOW_CONTROL_ERROR, "The server opened a window that is too large.");
          return;
        }
        if (this.#blocked.size > 0) this.#schedule();
        return;
      }
      case PUSH_PROMISE:
        this.#fail(PROTOCOL_ERROR, "The server sent a push, which the SDK does not accept.");
        return;
    }
  }

  #settings(payload: Buffer): void {
    if (!this.#hasSettings) {
      this.#hasSettings = true;
      this.#maxStreams = Number.POSITIVE_INFINITY;
    }
    for (let at = 0; at + 6 <= payload.length; at += 6) {
      const value = payload.readUInt32BE(at + 2);
      switch (payload.readUInt16BE(at)) {
        case SETTINGS_HEADER_TABLE_SIZE:
          this.#encoder.setLimit(value);
          break;
        case SETTINGS_MAX_CONCURRENT_STREAMS:
          this.#maxStreams = value;
          break;
        case SETTINGS_INITIAL_WINDOW_SIZE:
          for (const stream of this.#streams.values()) stream.window += value - this.#streamWindow;
          this.#streamWindow = value;
          break;
      }
    }
    this.#out.endFrame(this.#out.frame(SETTINGS, ACK, 0));
    this.#schedule();
  }

  #answer(): void {
    const { id, endStream, parts } = this.#headerBlock as HeaderBlock;
    this.#headerBlock = undefined;
    const stream = this.#streams.get(id);
    if (!stream || stream.answered) return;
    const hasStatus = stream.status !== 0;
    if (!hasStatus) {
      const answer = readAnswer(parts.length === 1 ? (parts[0] as Buffer) : Buffer.concat(parts));
      if (!answer) {
        this.#fail(COMPRESSION_ERROR, "The server sent a header block that the SDK cannot read.");
        return;
      }
      const { status, length } = answer;
      if (status === undefined || status < 100 || (status < 200 && endStream)) {
        this.#refuseAnswer(stream);
        return;
      }
      if (status < 200) return;
      stream.status = status;
      stream.emit("response", { ":status": status, "content-length": length } as AnswerHeaders);
    }
    if (endStream) this.#ended(stream);
    else if (hasStatus) this.#refuseAnswer(stream);
  }

  #refuseAnswer(stream: WireStream): void {
    stream.emit(
      "error",
      streamError(
        "The server sent an answer that HTTP/2 does not allow.",
        "ERR_HTTP2_STREAM_ERROR",
      ),
    );
    this.cancel(stream, PROTOCOL_ERROR);
  }

  #ended(stream: WireStream): void {
    stream.answered = true;
    stream.emit("end");
    // A server can answer before it has the whole body, and still read the rest
    // (RFC 9113, section 8.1).
    if (stream.writableFinished) this.#forget(stream);
  }
}

function hasValidSize(type: number, size: number): boolean {
  switch (type) {
    case RST_STREAM:
    case WINDOW_UPDATE:
      return size === 4;
    case PING:
      return size === 8;
    case GOAWAY:
      return size >= 8;
    case SETTINGS:
      return size % 6 === 0;
    default:
      return true;
  }
}

function unpad(payload: Buffer): Buffer | undefined {
  const end = payload.length - (payload[0] ?? 0);
  return end < 1 ? undefined : payload.subarray(1, end);
}

export const wireHttp2: Http2Module = {
  constants: {
    NGHTTP2_CANCEL: CANCEL,
    NGHTTP2_NO_ERROR: NO_ERROR,
    NGHTTP2_REFUSED_STREAM: REFUSED_STREAM,
  },
  connect: (origin, { createConnection }) => new WireSession(origin, createConnection()),
};
