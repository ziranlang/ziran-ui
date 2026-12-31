// A WebTransport session owns its streams until FIN, reset or session close.
class WebTransportError extends DOMException {
  constructor(options = {}, secret, message = "") {
    const code = dictionary(options, "WebTransportErrorOptions").streamErrorCode;
    super(message, "WebTransportError");
    states.set(this, {
      kind: "transport error",
      source: secret === SECRET ? "session" : "stream",
      streamErrorCode: code == null ? null : Number(code) & 255
    });
  }
}
readable(WebTransportError, "transport error", "source", "streamErrorCode");
class WebTransportBidirectionalStream {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
}
readable(WebTransportBidirectionalStream, "transport pair", "readable", "writable");
class WebTransportDatagramDuplexStream {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
}
readable(
  WebTransportDatagramDuplexStream,
  "datagrams",
  "readable",
  "writable",
  "maxDatagramSize"
);
for (const direction of ["incoming", "outgoing"]) {
  for (const suffix of ["HighWaterMark", "MaxAge"]) {
    const key = direction + suffix;
    Object.defineProperty(WebTransportDatagramDuplexStream.prototype, key, {
      configurable: true,
      get() {
        return own(this, "datagrams")[key];
      },
      set(value) {
        const d = own(this, "datagrams");
        const n = Number(value);
        if (suffix === "HighWaterMark") {
          d[key] = Math.max(1, n | 0);
        } else {
          if (!Number.isFinite(n)) {
            throw new TypeError("Expected a finite age");
          }
          if (n < 0) {
            throw new RangeError("Negative age");
          }
          d[key] = n || null;
        }
      }
    });
  }
}

function bytesOf(value) {
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (value instanceof ArrayBuffer) {
    return new Uint8Array(value);
  }
  throw new TypeError("Expected a BufferSource");
}

function command(s, op, id = 0, code = 0, bytes) {
  if (s.handle) {
    host("transport", op, s.handle, id, code, bytes);
  }
}

function sessionError(message) {
  return new WebTransportError({}, SECRET, message);
}

function receive(s, id) {
  const input = {};
  s.inputs.set(id, input);
  return new ReadableStream({
    start(controller) {
      input.controller = controller;
    },
    pull() {
      input.pull = deferred();
      command(s, "read", id);
      return input.pull.promise;
    },
    cancel(reason) {
      s.inputs.delete(id);
      input.pull?.resolve();
      command(s, "cancel", id, reason?.streamErrorCode ?? 0);
    }
  });
}

function send(s, id) {
  const output = {};
  s.outputs.set(id, output);
  function issue(op, bytes) {
    if (s.ended) {
      throw sessionError("Session closed");
    }
    output.pending = deferred();
    command(s, op, id, 0, bytes);
    return output.pending.promise;
  }
  return new WritableStream({
    start(controller) {
      output.controller = controller;
    },
    write(chunk) {
      return issue("write", bytesOf(chunk));
    },
    close() {
      return issue("finish").then(() => s.outputs.delete(id));
    },
    abort(reason) {
      s.outputs.delete(id);
      command(s, "abort", id, reason?.streamErrorCode ?? 0);
    }
  });
}

function pair(s, id) {
  return make(WebTransportBidirectionalStream, {
    kind: "transport pair",
    readable: receive(s, id),
    writable: send(s, id)
  });
}

function incoming(s, key) {
  return new ReadableStream({
    start(controller) {
      s[key] = controller;
    },
    cancel() {
      s[key] = null;
    }
  });
}

function datagrams(s) {
  const d = (s.data = {
    kind: "datagrams",
    maxDatagramSize: 1024,
    incomingHighWaterMark: 1,
    outgoingHighWaterMark: 1,
    incomingMaxAge: null,
    outgoingMaxAge: null,
    queue: [],
    writes: []
  });
  d.readable = new ReadableStream(
    {
      start(c) {
        d.input = c;
      },
      pull() {
        d.waiting = true;
        deliver(d);
      },
      cancel() {
        d.input = null;
        d.queue = [];
      }
    },
    { highWaterMark: 0 }
  );
  d.writable = new WritableStream({
    start(c) {
      d.output = c;
    },
    write(chunk) {
      const data = bytesOf(chunk).slice();
      if (data.length > d.maxDatagramSize) {
        return;
      }
      const time = Date.now();
      return s.ready.promise.then(() => {
        if (s.ended) {
          throw sessionError("Session closed");
        }
        if (d.outgoingMaxAge !== null && Date.now() - time > d.outgoingMaxAge) {
          return;
        }
        const p = deferred();
        d.writes.push(p);
        command(s, "send", -1, 0, data);
        if (d.writes.length >= d.outgoingHighWaterMark) {
          return p.promise;
        }
        quiet(p.promise);
      });
    }
  });
  return make(WebTransportDatagramDuplexStream, d);
}

function deliver(d) {
  while (d.queue.length) {
    const item = d.queue[0];
    if (
      d.queue.length > d.incomingHighWaterMark ||
      (d.incomingMaxAge !== null && Date.now() - item.time > d.incomingMaxAge)
    ) {
      d.queue.shift();
      continue;
    }
    if (d.waiting && d.input) {
      d.waiting = false;
      d.input.enqueue(d.queue.shift().bytes);
    }
    break;
  }
}

function finish(s, error, info) {
  if (s.ended) {
    return;
  }
  s.ended = true;
  command(s, "dispose");
  s.handle = null;
  const reason = error || sessionError("Session closed");
  if (error) {
    s.ready.reject(error);
    s.closed.reject(error);
  } else {
    s.closed.resolve(info);
  }
  for (const controller of [s.bidi, s.uni, s.data.input]) {
    if (controller) {
      if (error) {
        controller.error(error);
      } else {
        controller.close();
      }
    }
  }
  s.data.output.error(reason);
  for (const pending of s.data.writes) {
    pending.reject(reason);
  }
  for (const pending of s.opens.values()) {
    pending.reject(reason);
  }
  for (const input of s.inputs.values()) {
    input.controller.error(reason);
    input.pull?.resolve();
  }
  for (const output of s.outputs.values()) {
    output.controller.error(reason);
    output.pending?.reject(reason);
  }
  s.opens.clear();
  s.inputs.clear();
  s.outputs.clear();
  s.data.queue = [];
  s.data.writes = [];
}

function handleEvent(s, meta, bytes) {
  const [op, id, code, text] = JSON.parse(meta);
  if (op === "ready") {
    s.connected = true;
    s.protocol = text;
    s.ready.resolve();
  } else if (op === "failed") {
    finish(s, sessionError(text));
  } else if (op === "closed") {
    finish(s, null, { closeCode: code, reason: text });
  } else if (op === "datagram") {
    if (s.data.input) {
      s.data.queue.push({ bytes, time: Date.now() });
      deliver(s.data);
    }
  } else if (op === "incoming-bidi") {
    if (s.bidi) {
      s.bidi.enqueue(pair(s, id));
    } else {
      command(s, "abort", id);
      command(s, "cancel", id);
    }
  } else if (op === "incoming-uni") {
    if (s.uni) {
      s.uni.enqueue(receive(s, id));
    } else {
      command(s, "cancel", id);
    }
  } else if (op === "bidi" || op === "uni" || op === "open-error") {
    const pending = s.opens.get(id);
    s.opens.delete(id);
    if (op === "open-error") {
      pending.reject(sessionError("Could not open stream"));
    } else {
      pending.resolve(op === "bidi" ? pair(s, code) : send(s, code));
    }
  } else if (op === "bytes" || op === "fin" || op === "read-error") {
    const input = s.inputs.get(id);
    if (!input) {
      return;
    }
    if (op === "bytes") {
      input.controller.enqueue(bytes);
    } else {
      s.inputs.delete(id);
      if (op === "fin") {
        input.controller.close();
      } else {
        input.controller.error(streamError(code, text));
      }
    }
    input.pull?.resolve();
  } else {
    const pending = id === -1 ? s.data.writes.shift() : s.outputs.get(id)?.pending;
    if (op === "sent") {
      pending?.resolve();
    } else {
      pending?.reject(streamError(code, text));
    }
  }
}

function streamError(code, text) {
  return new WebTransportError({ streamErrorCode: code < 0 ? null : code }, null, text);
}

function pump(s) {
  for (let i = 0; i < 64 && !s.ended; i++) {
    const event = host("transport", "poll", s.handle);
    if (!event) {
      break;
    }
    handleEvent(s, event[0], event[1]);
  }
  if (!s.ended) {
    setTimeout(() => pump(s), 5);
  }
}

function openStream(s, op) {
  if (!s.connected || s.ended) {
    return Promise.reject(
      new DOMException("The WebTransport connection is not open.", "InvalidStateError")
    );
  }
  const id = ++s.next;
  const pending = deferred();
  s.opens.set(id, pending);
  command(s, op, id);
  return pending.promise;
}

class WebTransport {
  constructor(url, options = {}) {
    const init = dictionary(options, "WebTransportOptions");
    const protocols = Array.from(init.protocols ?? [], String);
    const hashes = Array.from(init.serverCertificateHashes ?? [], (entry) => {
      const algorithm = String(entry.algorithm);
      const value = entry.value;
      return algorithm === "sha-256" && value != null ? Array.from(bytesOf(value)) : [];
    });
    let target;
    try {
      target = new URL(String(url));
    } catch {
      throw new DOMException("Invalid URL", "SyntaxError");
    }
    if (target.protocol !== "https:" || target.href.includes("#")) {
      throw new DOMException("Expected an HTTPS URL without a fragment", "SyntaxError");
    }
    if (
      new Set(protocols).size !== protocols.length ||
      protocols.some((p) => !p.length || p.length > 512 || /[^\x20-\x7e]/.test(p))
    ) {
      throw new DOMException("Invalid WebTransport protocol", "SyntaxError");
    }
    const config = JSON.stringify({ url: target.href, protocols, hashes });
    const s = {
      kind: "transport",
      ready: deferred(),
      closed: deferred(),
      inputs: new Map(),
      outputs: new Map(),
      opens: new Map(),
      next: 0,
      protocol: ""
    };
    states.set(this, s);
    s.incomingBidirectionalStreams = incoming(s, "bidi");
    s.incomingUnidirectionalStreams = incoming(s, "uni");
    s.datagrams = datagrams(s);
    task(() => {
      if (s.ended) {
        return;
      }
      s.handle = host("transport", "start", config);
      if (!s.handle) {
        finish(
          s,
          sessionError(
            "Cannot start HTTP/3. Check the URL and libzx-webtransport.so beside zx-html.so."
          )
        );
        return;
      }
      pump(s);
    });
  }
  get ready() {
    return own(this, "transport").ready.promise;
  }
  get closed() {
    return own(this, "transport").closed.promise;
  }
  createBidirectionalStream() {
    return openStream(own(this, "transport"), "bidi");
  }
  createUnidirectionalStream() {
    return openStream(own(this, "transport"), "uni");
  }
  close(options = {}) {
    const s = own(this, "transport");
    const info = dictionary(options, "WebTransportCloseInfo");
    const closeCode = Number(info.closeCode) >>> 0;
    const reason = String(info.reason ?? "");
    if (s.ended) {
      return;
    }
    if (!s.connected) {
      finish(s, sessionError("close() is called while connecting."));
      return;
    }
    const data = new TextEncoder().encode(reason);
    let n = Math.min(1024, data.length);
    while (n < data.length && (data[n] & 192) === 128) {
      n--;
    }
    command(s, "close", 0, closeCode, data.subarray(0, n));
    s.handle = null;
    finish(s, null, { closeCode, reason });
  }
}
readable(
  WebTransport,
  "transport",
  "incomingBidirectionalStreams",
  "incomingUnidirectionalStreams",
  "datagrams",
  "protocol"
);
return web({
  WebTransport,
  WebTransportError,
  WebTransportBidirectionalStream,
  WebTransportDatagramDuplexStream
});
