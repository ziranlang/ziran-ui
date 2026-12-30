// SCTP over DTLS, RFC 9260 and RFC 8831: messages in streams, whole and, where wanted, in
// order. It has the parts that data channels need: fragments, retransmission, messages
// that may get lost (RFC 3758) and the end of single streams (RFC 6525).
const CHUNK = {
  abort: 6,
  cookie: 10,
  cookieDone: 11,
  data: 0,
  forward: 192,
  heartbeat: 4,
  heartbeatDone: 5,
  init: 1,
  initDone: 2,
  reset: 130,
  sack: 3,
  shutdown: 7,
  shutdownComplete: 14,
  shutdownDone: 8
};
const FRAGMENT = 1120;
const PACKET = 1160;
const WINDOW = 1 << 20;
const STREAMS = 65535;
const LAST = 1;
const FIRST = 2;
const UNORDERED = 4;
const RTO_LEAST = 300;
const RTO_MOST = 10000;

/** How far the number A is after B, where the numbers start again after 32 bits. */
const after = (a, b) => (a - b) | 0;
const next32 = (value) => (value + 1) >>> 0;

function chunk(type, flags, body) {
  return join(
    [type, flags],
    shorts(4 + body.length),
    body,
    new Uint8Array(-body.length & 3)
  );
}

class Association {
  constructor({ closed, data, opened, reset, send }) {
    Object.assign(this, { closed, data, opened, reset, send });
    this.state = "closed";
    this.tag = randomWord() || 1;
    this.tsn = this.initial = randomWord();
    this.control = [];
    this.waiting = [];
    this.waitingBytes = 0;
    this.sent = [];
    this.outgoing = new Map();
    this.incoming = new Map();
    this.fragments = new Map();
    this.window = 10 * PACKET;
    this.threshold = WINDOW;
    this.peerWindow = WINDOW;
    this.rto = 1000;
    this.resets = { next: this.tsn, sending: undefined, wanted: new Set() };
    this.stats = { congestionWindow: this.window, unacked: 0 };
  }

  connect() {
    if (this.state === "closed") {
      this.state = "waiting";
      this.sendInit();
    }
  }

  parameters() {
    return join(
      words(this.tag, WINDOW),
      shorts(STREAMS, STREAMS),
      words(this.initial),
      shorts(0xc000, 4), // some messages may get lost
      shorts(0x8008, 6),
      [CHUNK.reset, CHUNK.forward, 0, 0]
    );
  }

  sendInit() {
    this.packet([chunk(CHUNK.init, 0, this.parameters())], 0);
    this.retry = performance.now() + this.rto;
  }

  packet(chunks, tag = this.peerTag) {
    const bytes = join(shorts(5000, 5000), words(tag ?? 0, 0), ...chunks);
    const sum = peer("sum", bytes, true);
    // The only number here with its low byte first.
    bytes.set([sum & 255, (sum >>> 8) & 255, (sum >>> 16) & 255, sum >>> 24], 8);
    this.send(bytes);
  }

  receive(bytes, now) {
    if (bytes.length < 16) {
      return;
    }
    const plain = bytes.slice();
    plain.set([0, 0, 0, 0], 8);
    const sum = peer("sum", plain, true);
    if (
      !same(bytes.subarray(8, 12), [
        sum & 255,
        (sum >>> 8) & 255,
        (sum >>> 16) & 255,
        sum >>> 24
      ])
    ) {
      return;
    }
    const tag = word(bytes, 4);
    let answer = false;
    for (let at = 12; at + 4 <= bytes.length;) {
      const size = short(bytes, at + 2);
      const type = bytes[at];
      if (size < 4 || at + size > bytes.length) {
        return;
      }
      if (tag === this.tag || (type === CHUNK.init && tag === 0)) {
        const body = bytes.subarray(at + 4, at + size);
        answer = this.chunk(type, bytes[at + 1], body, now) || answer;
      }
      at += size + (-size & 3);
    }
    if (answer) {
      this.acknowledge();
    }
  }

  greet(body) {
    this.peerTag = word(body, 0);
    this.peerWindow = word(body, 4);
    if (this.cumulative === undefined) {
      this.cumulative = (word(body, 12) - 1) >>> 0;
      this.resets.expected = word(body, 12);
    }
  }

  established() {
    if (this.state !== "open") {
      this.state = "open";
      this.retry = undefined;
      this.opened();
    }
  }

  chunk(type, flags, body, now) {
    switch (type) {
      case CHUNK.init:
        if (body.length >= 16) {
          // What the cookie says comes back, so nothing has to be kept until then.
          const cookie = body.slice(0, 16);
          this.packet(
            [
              chunk(
                CHUNK.initDone,
                0,
                join(this.parameters(), shorts(7, 4 + cookie.length), cookie)
              )
            ],
            word(body, 0)
          );
        }
        return false;
      case CHUNK.initDone: {
        if (this.state !== "waiting") {
          return false;
        }
        for (let at = 16; at + 4 <= body.length;) {
          const size = short(body, at + 2);
          if (short(body, at) === 7) {
            this.greet(body);
            this.cookie = body.slice(at + 4, at + size);
            this.state = "echoing";
            this.packet([chunk(CHUNK.cookie, 0, this.cookie)]);
            this.retry = now + this.rto;
            break;
          }
          at += Math.max(4, size + (-size & 3));
        }
        return false;
      }
      case CHUNK.cookie:
        if (body.length >= 16) {
          this.greet(body);
          this.packet([chunk(CHUNK.cookieDone, 0, new Uint8Array(0))]);
          this.established();
        }
        return false;
      case CHUNK.cookieDone:
        if (this.state === "echoing") {
          this.established();
        }
        return false;
      case CHUNK.heartbeat:
        this.packet([chunk(CHUNK.heartbeatDone, 0, body)]);
        return false;
      case CHUNK.data:
        return this.fragment(flags, body);
      case CHUNK.sack:
        this.acknowledged(body, now);
        return false;
      case CHUNK.forward:
        return this.skip(body);
      case CHUNK.reset:
        this.readReset(body);
        return false;
      case CHUNK.shutdown:
        this.packet([chunk(CHUNK.shutdownDone, 0, new Uint8Array(0))]);
        return false;
      case CHUNK.shutdownDone:
        this.packet([chunk(CHUNK.shutdownComplete, 0, new Uint8Array(0))]);
        this.end();
        return false;
      case CHUNK.shutdownComplete:
      case CHUNK.abort:
        this.end();
        return false;
      default:
        return false;
    }
  }

  end() {
    if (this.state !== "ended") {
      this.state = "ended";
      this.closed();
    }
  }

  abort() {
    if (this.state !== "ended" && this.peerTag !== undefined) {
      this.packet([chunk(CHUNK.abort, 0, new Uint8Array(0))]);
    }
    this.state = "ended";
  }

  // ---- What comes in

  stream(id) {
    let stream = this.incoming.get(id);
    if (!stream) {
      stream = { next: 0, ready: new Map() };
      this.incoming.set(id, stream);
    }
    return stream;
  }

  fragment(flags, body) {
    const tsn = word(body, 0);
    if (this.cumulative === undefined || body.length < 12) {
      return false;
    }
    if (after(tsn, this.cumulative) <= 0 || this.fragments.has(tsn)) {
      return true;
    }
    this.fragments.set(tsn, {
      data: body.slice(12),
      flags,
      order: short(body, 6),
      protocol: word(body, 8),
      stream: short(body, 4)
    });
    while (this.fragments.has(next32(this.cumulative))) {
      this.cumulative = next32(this.cumulative);
    }
    this.whole(tsn);
    this.laterResets();
    return true;
  }

  /** Delivers the message around the fragment TSN if all of it is there. */
  whole(tsn) {
    let end = tsn;
    while (!(this.fragments.get(end).flags & LAST)) {
      end = next32(end);
      if (!this.fragments.get(end)?.data) {
        return;
      }
    }
    let start = tsn;
    while (!(this.fragments.get(start).flags & FIRST)) {
      start = (start - 1) >>> 0;
      if (!this.fragments.get(start)?.data) {
        return;
      }
    }
    const parts = [];
    const { flags, order, protocol, stream: id } = this.fragments.get(start);
    for (let at = start; ; at = next32(at)) {
      const part = this.fragments.get(at);
      parts.push(part.data);
      part.data = undefined;
      if (at === end) {
        break;
      }
    }
    this.forget();
    const message = { data: join(...parts), protocol };
    if (flags & UNORDERED) {
      this.data(id, message.protocol, message.data);
      return;
    }
    const stream = this.stream(id);
    stream.ready.set(order, message);
    this.inOrder(id, stream);
  }

  inOrder(id, stream) {
    for (let message; (message = stream.ready.get(stream.next));) {
      stream.ready.delete(stream.next);
      stream.next = (stream.next + 1) & 0xffff;
      this.data(id, message.protocol, message.data);
    }
  }

  /** Drops what is delivered and cannot come again. */
  forget() {
    for (const [tsn, { data }] of this.fragments) {
      if (!data && after(tsn, this.cumulative) <= 0) {
        this.fragments.delete(tsn);
      }
    }
  }

  skip(body) {
    const tsn = word(body, 0);
    if (this.cumulative === undefined) {
      return false;
    }
    if (after(tsn, this.cumulative) > 0) {
      this.cumulative = tsn;
      for (const [key, { data }] of this.fragments) {
        if (data && after(key, tsn) <= 0) {
          this.fragments.delete(key);
        }
      }
      while (this.fragments.has(next32(this.cumulative))) {
        this.cumulative = next32(this.cumulative);
      }
      for (let at = 4; at + 4 <= body.length; at += 4) {
        const id = short(body, at);
        const order = short(body, at + 2);
        const stream = this.stream(id);
        for (const [key, message] of [...stream.ready].sort(([a], [b]) => a - b)) {
          if (((order - key) & 0xffff) < 0x8000) {
            stream.ready.delete(key);
            this.data(id, message.protocol, message.data);
          }
        }
        if (((order - stream.next) & 0xffff) < 0x8000) {
          stream.next = (order + 1) & 0xffff;
        }
        this.inOrder(id, stream);
      }
      this.forget();
      this.laterResets();
    }
    return true;
  }

  acknowledge() {
    const gaps = [];
    const later = [...this.fragments.keys()]
      .map((tsn) => after(tsn, this.cumulative))
      .filter((distance) => distance > 0)
      .sort((a, b) => a - b);
    for (const distance of later) {
      const last = gaps.at(-1);
      if (last?.[1] === distance - 1) {
        last[1] = distance;
      } else {
        gaps.push([distance, distance]);
      }
    }
    gaps.length = Math.min(gaps.length, 200);
    let held = 0;
    for (const { data } of this.fragments.values()) {
      held += data?.length ?? 0;
    }
    this.packet([
      chunk(
        CHUNK.sack,
        0,
        join(
          words(this.cumulative, Math.max(0, WINDOW - held)),
          shorts(gaps.length, 0, ...gaps.flat())
        )
      )
    ]);
  }

  // ---- What goes out

  /** Queues a message. LIMIT says when to give it up: { tries, until }. */
  post(stream, protocol, data, ordered, limit = {}) {
    this.waiting.push({ at: 0, data, limit, ordered, protocol, stream });
    this.waitingBytes += data.length;
  }

  flying() {
    let size = 0;
    for (const { acked, dropped, lost, length } of this.sent) {
      if (!acked && !dropped && !lost) {
        size += length;
      }
    }
    return size;
  }

  transmit(now) {
    if (this.state !== "open") {
      return;
    }
    let flying = this.flying();
    let packet = [];
    let size = 0;
    const flush = () => {
      if (packet.length) {
        this.packet(packet);
        packet = [];
        size = 0;
      }
    };
    const put = (item) => {
      const bytes = item.make();
      if (size + bytes.length > PACKET) {
        flush();
      }
      packet.push(bytes);
      size += bytes.length;
      item.time = now;
      item.lost = false;
      flying += item.length;
    };
    for (const item of this.sent) {
      if (item.lost && !item.dropped && !item.acked) {
        if (flying >= this.window) {
          break;
        }
        item.tries++;
        put(item);
      }
    }
    while (
      this.waiting.length &&
      flying < Math.min(this.window, this.peerWindow || 1)
    ) {
      const [message] = this.waiting;
      const { data, limit, ordered, protocol, stream } = message;
      if (message.at === 0 && limit.until !== undefined && now > limit.until) {
        this.waiting.shift();
        this.waitingBytes -= data.length;
        continue;
      }
      if (message.at === 0) {
        const place = this.outgoing.get(stream) ?? 0;
        message.order = ordered ? place : 0;
        if (ordered) {
          this.outgoing.set(stream, (place + 1) & 0xffff);
        }
      }
      const part = data.subarray(message.at, message.at + FRAGMENT);
      const flags =
        (message.at === 0 ? FIRST : 0) |
        (message.at + part.length >= data.length ? LAST : 0) |
        (ordered ? 0 : UNORDERED);
      const { tsn } = this;
      this.tsn = next32(tsn);
      const { order } = message;
      const item = {
        length: part.length,
        make: () =>
          chunk(
            CHUNK.data,
            flags,
            join(words(tsn), shorts(stream, order), words(protocol), part)
          ),
        message,
        missing: 0,
        tries: 0,
        tsn
      };
      this.sent.push(item);
      put(item);
      message.at += part.length;
      this.waitingBytes -= part.length;
      if (flags & LAST) {
        this.waiting.shift();
      }
    }
    flush();
    if (this.sent.length && this.retry === undefined) {
      this.retry = now + this.rto;
    }
    this.stats.congestionWindow = this.window;
    this.stats.unacked = this.sent.length;
  }

  acknowledged(body, now) {
    const cumulative = word(body, 0);
    this.peerWindow = word(body, 4);
    const gaps = short(body, 8);
    let done = 0;
    let highest = cumulative;
    const newly = (item) => {
      if (!item.acked) {
        item.acked = true;
        done += item.length;
        if (item.tries === 0 && item.time !== undefined) {
          this.measure(now - item.time);
        }
      }
    };
    while (this.sent.length && after(this.sent[0].tsn, cumulative) <= 0) {
      newly(this.sent.shift());
    }
    for (let i = 0; i < gaps && 12 + 4 * i + 4 <= body.length; i++) {
      const from = (cumulative + short(body, 12 + 4 * i)) >>> 0;
      const to = (cumulative + short(body, 14 + 4 * i)) >>> 0;
      highest = to;
      for (const item of this.sent) {
        if (after(item.tsn, from) >= 0 && after(item.tsn, to) <= 0) {
          newly(item);
        }
      }
    }
    if (done) {
      this.window +=
        this.window < this.threshold
          ? Math.min(done, PACKET)
          : Math.ceil((PACKET * done) / this.window);
      this.window = Math.min(this.window, WINDOW);
      this.retry = this.sent.length ? now + this.rto : undefined;
      let lost = false;
      for (const item of this.sent) {
        if (!item.acked && !item.lost && after(item.tsn, highest) < 0) {
          if (++item.missing === 3) {
            item.lost = true;
            lost = true;
          }
        }
      }
      if (lost) {
        this.threshold = Math.max(this.window / 2, 4 * PACKET);
        this.window = this.threshold;
      }
    }
    if (!this.sent.length) {
      this.retry = undefined;
    }
    this.giveUp(now, cumulative);
  }

  measure(time) {
    if (this.smooth === undefined) {
      this.smooth = time;
      this.vary = time / 2;
    } else {
      this.vary = 0.75 * this.vary + 0.25 * Math.abs(this.smooth - time);
      this.smooth = 0.875 * this.smooth + 0.125 * time;
    }
    this.rto = Math.min(
      RTO_MOST,
      Math.max(RTO_LEAST, this.smooth + Math.max(10, 4 * this.vary))
    );
  }

  /** Stops with messages that are late, and tells the other side not to wait for them. */
  giveUp(now, cumulative) {
    for (const item of this.sent) {
      const { limit } = item.message;
      if (
        item.lost &&
        !item.dropped &&
        ((limit.tries !== undefined && item.tries >= limit.tries) ||
          (limit.until !== undefined && now > limit.until))
      ) {
        const { message } = item;
        this.sent.forEach((other) => {
          other.dropped ||= other.message === message;
        });
        if (this.waiting[0] === message) {
          // The rest is not sent, but its number has to be used.
          this.waiting.shift();
          this.waitingBytes -= message.data.length - message.at;
        }
      }
    }
    let end;
    const streams = new Map();
    while (
      this.sent.length &&
      (this.sent[0].dropped || (end !== undefined && this.sent[0].acked))
    ) {
      const { message, tsn } = this.sent.shift();
      end = tsn;
      if (message.ordered) {
        streams.set(message.stream, message.order);
      }
    }
    if (end !== undefined) {
      this.forward = { cumulative: end, streams };
    }
    if (this.forward) {
      if (cumulative !== undefined && after(cumulative, this.forward.cumulative) >= 0) {
        this.forward = undefined;
      } else {
        this.packet([
          chunk(
            CHUNK.forward,
            0,
            join(
              words(this.forward.cumulative),
              shorts(...[...this.forward.streams].flat())
            )
          )
        ]);
        this.retry ??= now + this.rto;
      }
    }
  }

  // ---- The end of streams

  /** Ends the stream ID when everything in it has gone. */
  close(id) {
    this.resets.wanted.add(id);
  }

  sendResets(now) {
    const { resets } = this;
    if (this.state !== "open") {
      return;
    }
    if (!resets.sending) {
      const ready = [...resets.wanted].filter(
        (id) =>
          !this.waiting.some(({ stream }) => stream === id) &&
          !this.sent.some(({ message }) => message.stream === id)
      );
      if (!ready.length) {
        return;
      }
      ready.forEach((id) => resets.wanted.delete(id));
      resets.sending = { ids: ready, number: resets.next, time: -Infinity };
      resets.next = next32(resets.next);
    }
    if (now - resets.sending.time > this.rto) {
      const { ids, number } = resets.sending;
      resets.sending.time = now;
      const body = join(
        words(number, ((resets.expected ?? 0) - 1) >>> 0, (this.tsn - 1) >>> 0),
        shorts(...ids)
      );
      this.packet([chunk(CHUNK.reset, 0, join(shorts(13, 4 + body.length), body))]);
    }
  }

  readReset(body) {
    for (let at = 0; at + 4 <= body.length;) {
      const size = short(body, at + 2);
      const type = short(body, at);
      if (size < 4) {
        return;
      }
      if (type === 13 && size >= 16) {
        const request = {
          ids: [],
          number: word(body, at + 4),
          tsn: word(body, at + 12)
        };
        for (let i = at + 16; i + 2 <= at + size; i += 2) {
          request.ids.push(short(body, i));
        }
        this.resets.waiting = request;
        this.laterResets();
      } else if (type === 16 && size >= 12) {
        const { sending } = this.resets;
        const result = word(body, at + 8);
        if (sending?.number === word(body, at + 4)) {
          if (result === 6) {
            sending.time = performance.now(); // The other side still waits for data.
          } else {
            this.resets.sending = undefined;
            sending.ids.forEach((id) => {
              this.outgoing.delete(id);
              this.reset(id, "outgoing");
            });
          }
        }
      }
      at += size + (-size & 3);
    }
  }

  laterResets() {
    const { resets } = this;
    const request = resets.waiting;
    if (!request) {
      return;
    }
    const early = after(request.tsn, this.cumulative) > 0;
    this.packet([
      chunk(CHUNK.reset, 0, join(shorts(16, 12), words(request.number, early ? 6 : 1)))
    ]);
    if (early) {
      return;
    }
    resets.waiting = undefined;
    if (after(request.number, resets.expected) >= 0) {
      resets.expected = next32(request.number);
      const ids = request.ids.length ? request.ids : [...this.incoming.keys()];
      ids.forEach((id) => {
        this.incoming.delete(id);
        this.reset(id, "incoming");
      });
    }
  }

  tick(now) {
    if (this.state === "ended" || this.state === "closed") {
      return;
    }
    if (this.retry !== undefined && now >= this.retry) {
      this.retry = undefined;
      this.rto = Math.min(RTO_MOST, this.rto * 2);
      if (this.state === "waiting") {
        this.sendInit();
      } else if (this.state === "echoing") {
        this.packet([chunk(CHUNK.cookie, 0, this.cookie)]);
        this.retry = now + this.rto;
      } else {
        for (const item of this.sent) {
          item.lost ||= !item.acked;
          item.missing = 0;
        }
        this.threshold = Math.max(this.window / 2, 4 * PACKET);
        this.window = PACKET;
        this.giveUp(now);
      }
    }
    this.transmit(now);
    this.sendResets(now);
  }
}
