// The one transport of a connection: ICE below, then DTLS, then media in SRTP and
// messages in SCTP.
const DTLS_STATES = ["connecting", "connected", "closed", "failed"];
const KEY = 16;
const SALT = 14;
const BUDGET = { least: 60000, most: 10000000, start: 1000000 };

class Transport {
  constructor(certificate, events) {
    this.certificate = certificate;
    this.events = events;
    this.id = newId("T");
    this.state = "new";
    this.early = [];
    this.budget = BUDGET.start;
    this.senders = new Set();
    this.receivers = new Set();
    this.routes = new Map();
    this.stats = { bytesReceived: 0, bytesSent: 0, packetsReceived: 0, packetsSent: 0 };
    this.ice = new Ice({
      candidate: events.candidate,
      data: (bytes) => this.receive(bytes),
      gathering: events.gathering,
      noAnswer: events.noAnswer,
      pair: events.pair,
      state: (state) => {
        events.ice(state);
        if (state === "failed" && this.state === "connecting") {
          this.fail();
        }
      }
    });
    this.sctp = new Association({
      closed: events.messagesClosed,
      data: events.message,
      opened: events.messagesOpened,
      reset: events.streamReset,
      send: (bytes) =>
        peer("write", this.dtls, bytes).forEach((record) => this.send(record))
    });
  }

  send(bytes) {
    if (this.ice.send(bytes)) {
      this.stats.bytesSent += bytes.length;
      this.stats.packetsSent++;
    }
  }

  setState(state) {
    if (this.state !== state && this.state !== "closed") {
      this.state = state;
      this.events.state(state);
    }
  }

  fail() {
    this.setState("failed");
  }

  /** Starts DTLS. CLIENT says whether this side speaks first. */
  start(client, fingerprints) {
    this.fingerprints = fingerprints;
    if (this.dtls) {
      return;
    }
    this.client = client;
    this.dtls = peer("dtls", this.certificate.handle, client);
    this.setState("connecting");
  }

  step(bytes) {
    const [state, records, messages, wait] = peer("step", this.dtls, bytes);
    records.forEach((record) => this.send(record));
    this.nextStep = wait < 0 ? undefined : performance.now() + wait;
    if (DTLS_STATES[state] === "connected" && this.state === "connecting") {
      this.secured();
    }
    const now = performance.now();
    messages.forEach((message) => this.sctp.receive(message, now));
    if (state > 1) {
      this.setState(DTLS_STATES[state]);
      this.sctp.end();
    }
  }

  secured() {
    const [certificate, keys, cipher, version] = peer("info", this.dtls) ?? [];
    const print = certificate && peer("fingerprint", certificate);
    if (
      !this.fingerprints.some(
        ({ algorithm, value }) => algorithm === "sha-256" && value === print
      )
    ) {
      peer("write", this.dtls).forEach((record) => this.send(record));
      this.fail();
      return;
    }
    const part = (key, salt) =>
      peer(
        "srtp",
        join(keys.subarray(key, key + KEY), keys.subarray(salt, salt + SALT))
      );
    const first = part(0, 2 * KEY);
    const second = part(KEY, 2 * KEY + SALT);
    this.sealer = this.client ? first : second;
    this.opener = this.client ? second : first;
    Object.assign(this, { cipher, print, remoteCertificate: certificate, version });
    this.setState("connected");
    if (this.wantsMessages) {
      this.sctp.connect();
    }
  }

  connectMessages() {
    this.wantsMessages = true;
    if (this.state === "connected") {
      this.sctp.connect();
    }
  }

  receive(bytes) {
    this.stats.bytesReceived += bytes.length;
    this.stats.packetsReceived++;
    if (bytes[0] >= 20 && bytes[0] < 64) {
      if (this.dtls && this.state !== "failed") {
        this.step(bytes);
      } else if (this.early.length < 16) {
        this.early.push(bytes);
      }
    } else if (bytes[0] >> 6 === 2 && bytes.length >= 8 && this.opener) {
      const isControl = bytes[1] >= 192 && bytes[1] < 224;
      const packet = peer("srtp packet", this.opener, bytes, true, isControl);
      if (packet) {
        (isControl ? this.readReports : this.readMedia).call(this, packet);
      }
    }
  }

  // ---- Media

  sendMedia(bytes) {
    if (this.sealer) {
      const packet = peer("srtp packet", this.sealer, bytes, false, false);
      if (packet) {
        this.send(packet);
      }
    }
  }

  sendControl(bytes) {
    if (this.sealer) {
      const packet = peer("srtp packet", this.sealer, bytes, false, true);
      if (packet) {
        this.send(packet);
      }
    }
  }

  readMedia(bytes) {
    if (bytes.length < 12) {
      return;
    }
    const packet = readRtp(bytes);
    let receiver = this.routes.get(packet.source);
    if (!receiver || !this.receivers.has(receiver)) {
      const all = [...this.receivers].filter(({ agreed }) => agreed);
      receiver =
        all.find(({ agreed }) => {
          const mid = packet.extensions.get(agreed.extensions.get(MID));
          return mid && decoder.decode(mid) === agreed.mid;
        }) ??
        all.find(({ agreed }) => agreed.sources.includes(packet.source)) ??
        all.find(({ agreed }) =>
          [agreed.type, agreed.repairType, agreed.toneType].includes(packet.type)
        );
      if (!receiver) {
        return;
      }
      this.routes.set(packet.source, receiver);
    }
    receiver.take(packet, performance.now());
  }

  readReports(bytes) {
    const now = performance.now();
    for (const { body, count, type } of readControl(bytes)) {
      if (type === 200 || type === 201) {
        const start = type === 200 ? 24 : 4;
        if (type === 200) {
          this.senderReport(body, now);
        }
        for (let i = 0; i < count && start + 24 * (i + 1) <= body.length; i++) {
          this.block(readBlock(body, start + 24 * i));
        }
      } else if (type === 205 || type === 206) {
        this.feedback(type, count, body, now);
      }
    }
  }

  stream(source) {
    for (const { incoming } of this.receivers) {
      const stream = incoming.get(source);
      if (stream) {
        return stream;
      }
    }
    return undefined;
  }

  encoding(source) {
    for (const sender of this.senders) {
      const encoding = sender.find(source);
      if (encoding) {
        return [sender, encoding];
      }
    }
    return [];
  }

  senderReport(body, now) {
    const stream = this.stream(word(body, 0));
    if (stream) {
      const seconds = word(body, 4);
      const part = word(body, 8);
      stream.report = {
        at: now,
        bytesSent: word(body, 20),
        mediaTime: word(body, 12),
        middle: middle([seconds, part]),
        packetsSent: word(body, 16),
        remoteTimestamp: (seconds - EPOCH + part / 2 ** 32) * 1000,
        reportsSent: (stream.report?.reportsSent ?? 0) + 1
      };
    }
  }

  block(block) {
    const [sender, encoding] = this.encoding(block.source);
    if (!sender) {
      return;
    }
    sender.reported(encoding, block);
    const lost = block.fraction / 256;
    if (lost > 0.1) {
      this.budget *= 1 - lost / 2;
    } else if (lost < 0.02) {
      this.budget *= 1.08;
    }
    this.budget = Math.min(BUDGET.most, Math.max(BUDGET.least, this.budget));
  }

  feedback(type, format, body, now) {
    if (type === 206 && format === 4) {
      for (let at = 8; at + 8 <= body.length; at += 8) {
        const [, encoding] = this.encoding(word(body, at));
        if (encoding) {
          encoding.needsKey = true;
          encoding.stats.firCount++;
        }
      }
      return;
    }
    const [sender, encoding] = this.encoding(word(body, 4));
    if (!sender) {
      return;
    }
    if (type === 206 && format === 1) {
      encoding.needsKey = true;
      encoding.stats.pliCount++;
    } else if (type === 205 && format === 1) {
      const lost = [];
      for (let at = 8; at + 4 <= body.length; at += 4) {
        const sequence = short(body, at);
        const more = short(body, at + 2);
        lost.push(sequence);
        for (let i = 0; i < 16; i++) {
          if ((more >> i) & 1) {
            lost.push((sequence + i + 1) & 0xffff);
          }
        }
      }
      sender.again(encoding, lost, now);
    }
  }

  report(now) {
    const blocks = [];
    for (const { incoming } of this.receivers) {
      for (const stream of incoming.values()) {
        if (now - stream.lastPacket < 5000) {
          blocks.push(stream.block(now));
        }
      }
    }
    const packets = [];
    let source;
    let cname;
    for (const sender of this.senders) {
      for (const encoding of sender.encodings) {
        const { packetsSent, bytesSent } = encoding.stats;
        if (!sender.agreed || !packetsSent) {
          continue;
        }
        source ??= encoding.source;
        cname ??= sender.cname;
        const some = blocks.splice(0, 31);
        const rate = sender.kind === "audio" ? SOUND_RATE : 90000;
        packets.push(
          control(
            200,
            some.length,
            join(
              words(encoding.source, ...ntp()),
              words(
                sender.kind === "audio" ? encoding.last : encoding.time(now, rate),
                packetsSent,
                bytesSent
              ),
              ...some
            )
          )
        );
      }
    }
    if (blocks.length) {
      const some = blocks.splice(0, 31);
      packets.push(control(201, some.length, join(words(source ?? 1), ...some)));
    }
    if (packets.length) {
      packets.push(describeSource(source ?? 1, cname ?? this.events.cname()));
      this.sendControl(join(...packets));
    }
  }

  /** Does what is due and gives the milliseconds after which to call this again. */
  tick() {
    const now = performance.now();
    this.ice.tick(now);
    const count = this.ice.read(now);
    if (
      this.dtls &&
      this.state !== "closed" &&
      this.state !== "failed" &&
      this.ice.way()
    ) {
      const { early } = this;
      this.early = [];
      early.forEach((bytes) => this.step(bytes));
      if (!this.greeted || (this.nextStep !== undefined && now >= this.nextStep)) {
        this.greeted = true;
        this.step();
      }
    }
    if (this.state !== "connected") {
      return this.state === "connecting" || this.ice.gathering === "gathering" ? 5 : 50;
    }
    this.sctp.tick(now);
    let media = false;
    for (const sender of this.senders) {
      sender.tick(sender.track, now);
      media ||= Boolean(sender.agreed);
    }
    for (const receiver of this.receivers) {
      receiver.tick(now);
      media ||= Boolean(receiver.agreed);
    }
    if (media && now >= (this.nextReport ?? 0)) {
      this.nextReport = now + REPORT_MS;
      this.report(now);
    }
    return count || this.sctp.sent.length || this.sctp.waiting.length
      ? 1
      : media
        ? 5
        : 10;
  }

  close() {
    if (this.dtls && this.state === "connected") {
      this.sctp.abort();
      peer("write", this.dtls).forEach((record) => this.send(record));
    }
    this.state = "closed";
    this.ice.close();
  }
}
