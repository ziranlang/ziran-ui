// Media over RTP, RFC 3550: Opus (RFC 7587) and VP8 (RFC 7741), with reports, lost packets
// sent again (RFC 4585, RFC 4588), key frames on request and tones (RFC 4733).
const EXTENSIONS = {
  audio: [
    "urn:ietf:params:rtp-hdrext:ssrc-audio-level",
    "urn:ietf:params:rtp-hdrext:sdes:mid"
  ],
  video: [
    "urn:ietf:params:rtp-hdrext:sdes:mid",
    "urn:ietf:params:rtp-hdrext:sdes:rtp-stream-id",
    "urn:ietf:params:rtp-hdrext:sdes:repaired-rtp-stream-id"
  ]
};
const [LEVEL, MID] = EXTENSIONS.audio;
const [, RID, REPAIRED] = EXTENSIONS.video;
const SOUND_RATE = 48000;
const PACKET_FRAMES = 960; // 20 ms
const PAYLOAD = 1100;
const KEPT = 512;
const RTX_WAIT_MS = 60;
const SKIP_MS = 600;
const REPORT_MS = 500;
const EPOCH = 2208988800; // seconds from 1900 to 1970
const VIDEO_COLOR = {
  fullRange: false,
  matrix: "smpte170m",
  primaries: "smpte170m",
  transfer: "smpte170m"
};
const TONES = "0123456789*#ABCD";

const ntp = () => {
  const now = (performance.timeOrigin + performance.now()) / 1000 + EPOCH;
  return [Math.floor(now) >>> 0, Math.floor((now % 1) * 2 ** 32) >>> 0];
};
const middle = ([seconds, part]) => (((seconds & 0xffff) << 16) | (part >>> 16)) >>> 0;

function writeRtp({ extensions, marker, payload, sequence, source, time, type }) {
  const list = extensions.flatMap(([id, value]) => [
    [(id << 4) | (value.length - 1)],
    value
  ]);
  const size = list.reduce((sum, { length }) => sum + length, 0);
  return join(
    [list.length ? 0x90 : 0x80, (marker ? 128 : 0) | type],
    shorts(sequence),
    words(time, source),
    ...(list.length
      ? [shorts(0xbede, (size + 3) >> 2), ...list, new Uint8Array(-size & 3)]
      : []),
    payload
  );
}

function readRtp(bytes) {
  let at = 12 + 4 * (bytes[0] & 15);
  const extensions = new Map();
  if (bytes[0] & 16) {
    const end = at + 4 + 4 * short(bytes, at + 2);
    const long = short(bytes, at) !== 0xbede;
    for (at += 4; at < end;) {
      if (bytes[at] === 0) {
        at++;
        continue;
      }
      const id = long ? bytes[at] : bytes[at] >> 4;
      const size = long ? bytes[at + 1] : (bytes[at] & 15) + 1;
      at += long ? 2 : 1;
      extensions.set(id, bytes.subarray(at, at + size));
      at += size;
    }
    at = end;
  }
  const padding = bytes[0] & 32 ? bytes.at(-1) : 0;
  return {
    extensions,
    header: at,
    marker: bytes[1] >> 7 === 1,
    padding,
    payload: bytes.subarray(at, bytes.length - padding),
    sequence: short(bytes, 2),
    size: bytes.length,
    source: word(bytes, 8),
    time: word(bytes, 4),
    type: bytes[1] & 127
  };
}

// ---- VP8

const isKeyFrame = (data) => data.length > 9 && !(data[0] & 1);

/** The quantizer of a frame, from the start of its header: RFC 6386, 9.2 to 9.6. */
function quantizer(data) {
  const key = isKeyFrame(data);
  let at = key ? 10 : 3;
  let value = (data[at] << 8) | data[at + 1];
  let range = 255;
  let shift = 0;
  at += 2;
  const bit = (chance = 128) => {
    const split = 1 + (((range - 1) * chance) >> 8);
    const high = split << 8;
    const one = value >= high;
    if (one) {
      range -= split;
      value -= high;
    } else {
      range = split;
    }
    while (range < 128) {
      value <<= 1;
      range <<= 1;
      if (++shift === 8) {
        shift = 0;
        value |= data[at++] ?? 0;
      }
    }
    return one ? 1 : 0;
  };
  const bits = (count) => {
    let result = 0;
    for (let i = 0; i < count; i++) {
      result = result * 2 + bit();
    }
    return result;
  };
  const optional = (count, size) => {
    for (let i = 0; i < count; i++) {
      if (bit()) {
        bits(size);
      }
    }
  };
  if (key) {
    bits(2);
  }
  if (bit()) {
    const map = bit();
    if (bit()) {
      bit();
      optional(4, 8);
      optional(4, 7);
    }
    if (map) {
      optional(3, 8);
    }
  }
  bits(10);
  if (bit() && bit()) {
    optional(8, 7);
  }
  bits(2);
  return bits(7);
}

/** The descriptor before a part of a frame: { start, size }. */
function readDescriptor(payload) {
  let at = 1;
  if (payload[0] & 128) {
    const flags = payload[at++];
    if (flags & 128) {
      at += payload[at] & 128 ? 2 : 1;
    }
    at += flags & 64 ? 1 : 0;
    at += flags & 48 ? 1 : 0;
  }
  return { size: at, start: (payload[0] & 0x17) === 0x10 };
}

// ---- Sound

/** The loudness of SAMPLES as RFC 6464 has it: 0 is the loudest and 127 is silence. */
function soundLevel(samples) {
  let sum = 0;
  for (const sample of samples) {
    sum += sample * sample;
  }
  const energy = sum / Math.max(1, samples.length);
  return energy > 0
    ? Math.min(127, Math.max(0, Math.round(-10 * Math.log10(energy))))
    : 127;
}
const levelValue = (level) => (level >= 127 ? 0 : 10 ** (-level / 20));

// ---- Senders

const evenSize = (size, scale) => Math.max(2, Math.floor(size / scale));

class Encoding {
  constructor(settings) {
    this.settings = settings;
    this.source = randomWord() || 1;
    this.repair = randomWord() || 1;
    this.sequence = randomWord() & 0x7fff;
    this.repairSequence = randomWord() & 0x7fff;
    this.offset = randomWord();
    this.picture = randomWord() & 0x7fff;
    this.frame = 0;
    this.sent = new Map();
    this.needsKey = true;
    this.id = newId("O");
    this.remoteId = newId("RI");
    this.target = 0;
    this.stats = {
      bytesSent: 0,
      firCount: 0,
      framesEncoded: 0,
      framesSent: 0,
      headerBytesSent: 0,
      hugeFramesSent: 0,
      keyFramesEncoded: 0,
      nackCount: 0,
      packetsSent: 0,
      pliCount: 0,
      qpSum: 0,
      qualityLimitationResolutionChanges: 0,
      retransmittedBytesSent: 0,
      retransmittedPacketsSent: 0,
      totalEncodeTime: 0,
      totalEncodedBytesTarget: 0,
      totalPacketSendDelay: 0
    };
  }

  time(now, rate) {
    return (this.offset + Math.floor((now * rate) / 1000)) >>> 0;
  }
}

/** Sends the track of a sender in all its encodings. */
class MediaSender {
  constructor(kind, encodings) {
    this.kind = kind;
    this.encodings = encodings.map((settings) => new Encoding(settings));
    this.cname = undefined;
    this.source = undefined;
    this.tones = [];
    this.sourceId = newId("S");
    this.sourceStats = { frames: 0, samples: 0, totalAudioEnergy: 0 };
  }

  /** The names of RTP that both sides agreed on, or nothing to send nothing. */
  configure(agreed) {
    this.agreed = agreed;
    if (!agreed) {
      this.place = undefined;
      this.left = undefined;
    }
  }

  extensions(encoding, level, repair = false) {
    const { extensions, mid } = this.agreed;
    const list = [];
    const add = (uri, value) => {
      const id = extensions.get(uri);
      if (id && value.length) {
        list.push([id, value]);
      }
    };
    if (level !== undefined) {
      add(LEVEL, [level | (level < 127 ? 128 : 0)]);
    }
    add(MID, encoder.encode(mid));
    if (encoding.settings.rid !== undefined && this.agreed.rids) {
      add(repair ? REPAIRED : RID, encoder.encode(encoding.settings.rid));
    }
    return list;
  }

  packet(encoding, { level, marker, payload, time, type }) {
    const { sequence, source, stats } = encoding;
    encoding.sequence = (sequence + 1) & 0xffff;
    const extensions = this.extensions(encoding, level);
    const bytes = writeRtp({
      extensions,
      marker,
      payload,
      sequence,
      source,
      time,
      type
    });
    encoding.sent.set(sequence, {
      bytes,
      header: bytes.length - payload.length,
      time: 0
    });
    if (encoding.sent.size > KEPT) {
      encoding.sent.delete(encoding.sent.keys().next().value);
    }
    encoding.last = time;
    stats.packetsSent++;
    stats.bytesSent += payload.length;
    stats.headerBytesSent += bytes.length - payload.length;
    this.send(bytes);
  }

  // ---- Pictures

  takePicture(track, now) {
    const { frameRate = 60 } = track.getSettings();
    if (now < (this.nextPicture ?? 0)) {
      return;
    }
    const wanted = this.encodings.some(
      ({ needsKey, settings }) => needsKey && settings.active
    );
    const image = host("track frame", track, wanted);
    if (!image) {
      return;
    }
    this.nextPicture = now + Math.max(5, 1000 / Math.max(1, frameRate) - 5);
    const { height, width } = track.getSettings();
    this.sourceStats.frames++;
    this.sourceStats.width = width;
    this.sourceStats.height = height;
    for (const encoding of this.encodings) {
      const { active, maxFramerate, scaleResolutionDownBy = 1 } = encoding.settings;
      const space = maxFramerate ? 1000 / maxFramerate - 5 : 0;
      if (active && now >= (encoding.previous ?? -Infinity) + space) {
        this.encode(
          encoding,
          image,
          evenSize(width, scaleResolutionDownBy),
          evenSize(height, scaleResolutionDownBy),
          now
        );
      }
    }
  }

  encode(encoding, image, width, height, now) {
    const { settings, stats } = encoding;
    const most = Math.min(
      settings.maxBitrate ?? Infinity,
      Math.max(150000, width * height * 3)
    );
    const target = Math.max(
      30000,
      Math.min(most, this.budget() / this.encodings.length)
    );
    const resized = encoding.width !== width || encoding.height !== height;
    // A new size, or a rate that is far from the one of the encoder, needs a new encoder.
    if (
      !encoding.engine ||
      resized ||
      target < encoding.target / 1.5 ||
      (target > encoding.target * 2 && now - encoding.opened > 3000)
    ) {
      encoding.engine = host("codec", "vpx encoder", {
        bitrate: target,
        constant: true,
        height,
        width
      });
      if (!encoding.engine) {
        return;
      }
      if (encoding.width && resized) {
        stats.qualityLimitationResolutionChanges++;
      }
      Object.assign(encoding, { height, needsKey: true, opened: now, target, width });
    }
    encoding.limited = target < most;
    const start = performance.now();
    const elapsed = Math.max(1, Math.min(1000, now - (encoding.previous ?? now - 40)));
    const result = host(
      "frame",
      encoding.engine,
      host("pixels", image, width, height),
      elapsed * 1000,
      encoding.needsKey ? 1 : 0,
      VIDEO_COLOR
    );
    if (!Array.isArray(result)) {
      return;
    }
    const [data, key] = result;
    stats.totalEncodeTime += (performance.now() - start) / 1000;
    encoding.needsKey = false;
    encoding.rate = encoding.previous === undefined ? 0 : 1000 / elapsed;
    encoding.previous = now;
    stats.framesEncoded++;
    stats.keyFramesEncoded += key ? 1 : 0;
    stats.qpSum += quantizer(data);
    stats.totalEncodedBytesTarget += Math.round((encoding.target * elapsed) / 8000);
    this.offer(encoding, data, { key, time: encoding.time(now, 90000) });
  }

  /** Sends an encoded frame, or gives it to the transform that is to change it first. */
  offer(encoding, data, { key, level, time }) {
    const { transform } = this;
    if (!transform) {
      this.ship(encoding, data, { level, time });
      return;
    }
    const sound = this.kind === "audio";
    const metadata = {
      contributingSources: [],
      mimeType: sound ? "audio/opus" : "video/VP8",
      payloadType: this.agreed.type,
      rtpTimestamp: time,
      synchronizationSource: encoding.source
    };
    if (sound) {
      metadata.sequenceNumber = encoding.sequence;
      metadata.audioLevel = levelValue(level);
    } else {
      const frameId = encoding.frame++;
      Object.assign(metadata, {
        dependencies: key ? [] : [frameId - 1],
        frameId,
        height: encoding.height,
        spatialIndex: 0,
        temporalIndex: 0,
        width: encoding.width
      });
    }
    transform.give(this, sound, data, metadata, time, key ? "key" : "delta");
  }

  /** Takes a frame back from a transform. */
  changed(frame) {
    const { rtpTimestamp, synchronizationSource } = frame.getMetadata();
    const encoding = this.encodings.find(
      ({ source }) => source === synchronizationSource
    );
    const data = peer("bytes", frame);
    if (encoding && data && this.agreed) {
      this.ship(encoding, data, { level: 127, time: rtpTimestamp });
    }
  }

  ship(encoding, data, { level, time }) {
    const { stats } = encoding;
    const { type } = this.agreed;
    if (this.kind === "audio") {
      this.packet(encoding, {
        level,
        marker: !encoding.last,
        payload: data,
        time,
        type
      });
      return;
    }
    encoding.picture = (encoding.picture + 1) & 0x7fff;
    for (let at = 0; at < data.length; at += PAYLOAD) {
      const part = data.subarray(at, at + PAYLOAD);
      this.packet(encoding, {
        marker: at + PAYLOAD >= data.length,
        payload: join(
          [at ? 0x80 : 0x90, 0x80],
          shorts(0x8000 | encoding.picture),
          part
        ),
        time,
        type
      });
    }
    stats.framesSent++;
    if (data.length > 2.5 * (encoding.average ?? data.length)) {
      stats.hugeFramesSent++;
    }
    encoding.average = 0.9 * (encoding.average ?? data.length) + 0.1 * data.length;
  }

  // ---- Sound

  takeSound(track, now) {
    const [encoding] = this.encodings;
    this.engine ??= host("codec", "opus encoder", {
      bitrate: encoding.settings.maxBitrate ?? 64000,
      fec: 1,
      numberOfChannels: 2,
      sampleRate: SOUND_RATE
    });
    if (!this.engine) {
      return;
    }
    this.since ??= now;
    this.packets ??= 0;
    const [place, data] = host("track sound", track, this.place ?? -1, SOUND_RATE);
    this.place = place;
    this.left = join32(this.left, data);
    const due = Math.floor((now - this.since) / 20);
    if (due - this.packets > 50) {
      this.packets = due - 1;
    }
    while (this.packets < due) {
      const ready = this.left.length >= 2 * PACKET_FRAMES;
      // What plays comes in larger parts than this sends. Only later is it silence.
      if (!ready && due - this.packets < 4) {
        break;
      }
      const samples = ready
        ? this.left.slice(0, 2 * PACKET_FRAMES)
        : new Float32Array(2 * PACKET_FRAMES);
      this.left = ready ? this.left.slice(2 * PACKET_FRAMES) : this.left;
      const time = (encoding.offset + this.packets * PACKET_FRAMES) >>> 0;
      this.packets++;
      const level = soundLevel(samples);
      const loud = levelValue(level);
      this.sourceStats.samples += PACKET_FRAMES;
      this.sourceStats.audioLevel = loud;
      this.sourceStats.totalAudioEnergy += loud * loud * 0.02;
      if (this.tone(encoding, time)) {
        continue;
      }
      if (encoding.settings.active) {
        const bytes = host("frame", this.engine, samples);
        if (typeof bytes !== "string") {
          this.offer(encoding, bytes, { key: true, level, time });
        }
      }
    }
    if (this.left.length > SOUND_RATE / 2) {
      this.left = this.left.slice(-2 * PACKET_FRAMES);
    }
  }

  /** Sends the part of a tone that is due. A tone takes the place of the sound. */
  tone(encoding, time) {
    const [tone] = this.tones;
    if (!tone || !this.agreed.toneType) {
      return false;
    }
    if (tone.gap) {
      tone.gap -= 20;
      if (tone.gap <= 0) {
        this.tones.shift();
      }
      return true;
    }
    if (!tone.started) {
      tone.started = true;
      tone.time = time;
      tone.played = 0;
      tone.onstart?.();
    }
    if (tone.event === undefined) {
      tone.played += 20;
      if (tone.played >= tone.duration) {
        this.tones.shift();
      }
      return true;
    }
    tone.played += 20;
    const end = tone.played >= tone.duration;
    for (let i = 0; i < (end ? 3 : 1); i++) {
      this.packet(encoding, {
        level: 127,
        marker: tone.played === 20,
        payload: join(
          [tone.event, (end ? 128 : 0) | 10],
          shorts(Math.min(65535, tone.played * 48))
        ),
        time: tone.time,
        type: this.agreed.toneType
      });
    }
    if (end) {
      tone.gap = Math.max(30, tone.space);
    }
    return true;
  }

  // ---- What the other side says

  find(source) {
    return this.encodings.find((each) => each.source === source);
  }

  again(encoding, lost, now) {
    encoding.stats.nackCount++;
    const { repairType } = this.agreed ?? {};
    for (const sequence of lost) {
      const kept = encoding.sent.get(sequence);
      if (!kept || !repairType || now - kept.time < 20) {
        continue;
      }
      kept.time = now;
      const { payload, time } = readRtp(kept.bytes);
      const bytes = writeRtp({
        extensions: this.extensions(encoding, undefined, true),
        marker: false,
        payload: join(shorts(sequence), payload),
        sequence: encoding.repairSequence,
        source: encoding.repair,
        time,
        type: repairType
      });
      encoding.repairSequence = (encoding.repairSequence + 1) & 0xffff;
      encoding.stats.retransmittedPacketsSent++;
      encoding.stats.retransmittedBytesSent += payload.length;
      encoding.stats.packetsSent++;
      encoding.stats.bytesSent += payload.length;
      encoding.stats.headerBytesSent += bytes.length - payload.length;
      this.send(bytes);
    }
  }

  reported(encoding, { delay, fraction, jitter, last, lost }) {
    const now = middle(ntp());
    const report = (encoding.report ??= { measured: 0, totalRoundTripTime: 0 });
    Object.assign(report, {
      fractionLost: fraction / 256,
      jitter: jitter / (this.kind === "audio" ? SOUND_RATE : 90000),
      packetsLost: lost,
      timestamp: performance.timeOrigin + performance.now()
    });
    if (last) {
      const time = Math.max(0, ((now - last - delay) | 0) / 65536);
      report.roundTripTime = time;
      report.totalRoundTripTime += time;
      report.measured++;
    }
  }

  tick(track, now) {
    if (!this.agreed || !track || track.readyState !== "live") {
      return;
    }
    if (this.transform && !this.transform.ready()) {
      return;
    }
    (this.kind === "video" ? this.takePicture : this.takeSound).call(this, track, now);
  }
}

function join32(first, second) {
  if (!first?.length) {
    return second;
  }
  const result = new Float32Array(first.length + second.length);
  result.set(first);
  result.set(second, first.length);
  return result;
}

// ---- Receivers

/** One stream that comes in: puts its packets in order and plays them. */
class Incoming {
  constructor(receiver, source, now) {
    this.receiver = receiver;
    this.source = source;
    this.sound = receiver.kind === "audio";
    this.packets = new Map();
    this.missing = new Map();
    this.needsKey = !this.sound;
    this.since = now;
    this.id = newId("IT");
    this.remoteId = newId("RO");
    this.jitter = 0;
    this.received = 0;
    this.keyFrame = 0;
    this.stats = {
      bytesReceived: 0,
      concealedSamples: 0,
      concealmentEvents: 0,
      fecPacketsDiscarded: 0,
      fecPacketsReceived: 0,
      firCount: 0,
      framesAssembledFromMultiplePackets: 0,
      framesDecoded: 0,
      framesDropped: 0,
      framesReceived: 0,
      freezeCount: 0,
      headerBytesReceived: 0,
      insertedSamplesForDeceleration: 0,
      jitterBufferDelay: 0,
      jitterBufferEmittedCount: 0,
      jitterBufferMinimumDelay: 0,
      jitterBufferTargetDelay: 0,
      keyFramesDecoded: 0,
      nackCount: 0,
      packetsDiscarded: 0,
      packetsReceived: 0,
      pauseCount: 0,
      pliCount: 0,
      qpSum: 0,
      removedSamplesForAcceleration: 0,
      retransmittedBytesReceived: 0,
      retransmittedPacketsReceived: 0,
      silentConcealedSamples: 0,
      totalAssemblyTime: 0,
      totalAudioEnergy: 0,
      totalDecodeTime: 0,
      totalFreezesDuration: 0,
      totalInterFrameDelay: 0,
      totalPausesDuration: 0,
      totalProcessingDelay: 0,
      totalSamplesDuration: 0,
      totalSamplesReceived: 0,
      totalSquaredInterFrameDelay: 0
    };
  }

  take(packet, now, repaired) {
    const { stats } = this;
    stats.bytesReceived += packet.payload.length;
    stats.headerBytesReceived += packet.header + packet.padding;
    stats.packetsReceived++;
    this.lastPacket = now;
    if (repaired) {
      stats.retransmittedPacketsReceived++;
      stats.retransmittedBytesReceived += packet.payload.length;
    }
    const sequence = unwrap(packet.sequence, this.highest);
    if (this.next === undefined) {
      this.next = this.lowest = sequence;
      this.highest = sequence - 1;
    }
    const rate = this.sound ? SOUND_RATE : 90000;
    if (!repaired) {
      this.received++;
      const transit = (now * rate) / 1000 - packet.time;
      if (this.transit !== undefined && packet.time !== this.previousTime) {
        const change = Math.abs(transit - this.transit) % 2 ** 32;
        this.jitter += (Math.min(change, rate) - this.jitter) / 16;
      }
      this.transit = transit;
      this.previousTime = packet.time;
    } else {
      this.received++;
    }
    const level = packet.extensions.get(this.receiver.agreed?.extensions.get(LEVEL));
    if (level) {
      this.level = levelValue(level[0] & 127);
    }
    if (sequence < this.next || this.packets.has(sequence)) {
      stats.packetsDiscarded += sequence < this.next ? 1 : 0;
      return;
    }
    for (let i = Math.max(this.highest + 1, sequence - KEPT); i < sequence; i++) {
      this.missing.set(i, { asked: 0, since: now, tries: 0 });
    }
    this.missing.delete(sequence);
    this.highest = Math.max(this.highest, sequence);
    packet.arrived = now;
    this.packets.set(sequence, packet);
    this.drain(now);
  }

  drain(now) {
    while (this.sound ? this.nextSound(now) : this.nextPicture(now)) {
      // each call takes one frame
    }
  }

  /** What a video element tells about the picture of PACKET. */
  about({ arrived = this.lastPacket, time }, start) {
    const { report } = this;
    const about = {
      processingDuration: (performance.now() - start) / 1000,
      receiveTime: arrived,
      rtpTimestamp: time
    };
    if (report) {
      // The report says which time of the media the other side had when it came.
      const captured = report.at + ((time - report.mediaTime) | 0) / 90;
      about.captureTime = Math.max(0, Math.min(captured, arrived));
    }
    return about;
  }

  shown(packet, now) {
    this.playing = {
      audioLevel: this.level,
      rtpTimestamp: packet.time,
      timestamp: performance.timeOrigin + now
    };
    const { stats } = this;
    if (this.lastShown !== undefined) {
      const space = (now - this.lastShown) / 1000;
      stats.totalInterFrameDelay += space;
      stats.totalSquaredInterFrameDelay += space * space;
      const usual = stats.framesDecoded
        ? stats.totalInterFrameDelay / Math.max(1, stats.framesDecoded)
        : space;
      if (space > 5) {
        stats.pauseCount++;
        stats.totalPausesDuration += space;
      } else if (space > Math.max(3 * usual, usual + 0.15)) {
        stats.freezeCount++;
        stats.totalFreezesDuration += space;
      }
      this.rate = 0.8 * (this.rate ?? 1 / space) + 0.2 / Math.max(space, 0.001);
    }
    this.lastShown = now;
  }

  // ---- Pictures

  nextPicture(now) {
    const { packets, stats } = this;
    const head = packets.get(this.next);
    if (!head) {
      const [first] = this.missing.values();
      if (packets.size && first && now - first.since > SKIP_MS) {
        this.jump();
        return true;
      }
      return false;
    }
    if (!head.payload.length) {
      packets.delete(this.next++);
      return true;
    }
    const parts = [];
    let end = this.next;
    for (;;) {
      const packet = packets.get(end);
      if (!packet || packet.time !== head.time) {
        if (packet || !readDescriptor(head.payload).start) {
          this.jump(); // The frame has no end or no start.
          return true;
        }
        return false;
      }
      parts.push(packet.payload.subarray(readDescriptor(packet.payload).size));
      end++;
      if (packet.marker) {
        break;
      }
    }
    if (!readDescriptor(head.payload).start) {
      this.jump();
      return true;
    }
    const { arrived } = head;
    for (; this.next < end; this.next++) {
      packets.delete(this.next);
      this.missing.delete(this.next);
    }
    const data = parts.length > 1 ? join(...parts) : parts[0];
    stats.framesReceived++;
    if (parts.length > 1) {
      stats.framesAssembledFromMultiplePackets++;
      stats.totalAssemblyTime += (now - arrived) / 1000;
    }
    stats.jitterBufferDelay += (now - arrived) / 1000;
    stats.jitterBufferEmittedCount++;
    const key = isKeyFrame(data);
    if (this.needsKey && !key) {
      stats.framesDropped++;
      this.askKey(now);
      return true;
    }
    this.needsKey = false;
    if (key) {
      this.width = short(data.slice(6, 8).reverse(), 0) & 0x3fff;
      this.height = short(data.slice(8, 10).reverse(), 0) & 0x3fff;
    }
    this.offer(data, head, key, now);
    return true;
  }

  /** Goes on with the next frame that is a start, and asks for a key frame. */
  jump() {
    const later = [...this.packets.keys()].sort((a, b) => a - b);
    const start = later.find(
      (sequence) =>
        sequence > this.next && readDescriptor(this.packets.get(sequence).payload).start
    );
    const next = start ?? this.highest + 1;
    for (const sequence of [...this.packets.keys(), ...this.missing.keys()]) {
      if (sequence < next) {
        this.packets.delete(sequence);
        this.missing.delete(sequence);
      }
    }
    this.next = next;
    this.stats.framesDropped++;
    this.needsKey = true;
  }

  askKey(now) {
    if (now - (this.asked ?? -Infinity) > 300) {
      this.asked = now;
      this.stats.pliCount++;
      this.receiver.feedback(206, 1, this.source, new Uint8Array(0));
    }
  }

  // ---- Sound

  nextSound(now) {
    const { packets, stats } = this;
    const packet = packets.get(this.next);
    if (packet) {
      packets.delete(this.next++);
      stats.jitterBufferDelay += ((now - packet.arrived) / 1000) * PACKET_FRAMES;
      stats.jitterBufferMinimumDelay += ((now - packet.arrived) / 1000) * PACKET_FRAMES;
      stats.jitterBufferTargetDelay +=
        (this.receiver.jitterTarget ?? 0) * 0.001 * PACKET_FRAMES;
      stats.jitterBufferEmittedCount += PACKET_FRAMES;
      if (packet.type === this.receiver.agreed?.type) {
        this.offer(packet.payload, packet, true, now);
      }
      return true;
    }
    const [first] = this.missing.values();
    if (
      packets.size &&
      first &&
      now - first.since > Math.max(60, this.receiver.jitterTarget ?? 0)
    ) {
      this.missing.delete(this.next++);
      stats.concealedSamples += PACKET_FRAMES;
      stats.silentConcealedSamples += PACKET_FRAMES;
      stats.totalSamplesReceived += PACKET_FRAMES;
      stats.concealmentEvents++;
      this.receiver.play(new Float32Array(2 * PACKET_FRAMES));
      return true;
    }
    return false;
  }

  // ---- To the track

  offer(data, packet, key, now) {
    const { transform } = this.receiver;
    if (!transform) {
      this.decode(data, packet, key, now);
      return;
    }
    if (!transform.ready()) {
      this.needsKey = !this.sound;
      return;
    }
    const metadata = {
      contributingSources: [],
      mimeType: this.sound ? "audio/opus" : "video/VP8",
      payloadType: packet.type,
      rtpTimestamp: packet.time,
      synchronizationSource: this.source
    };
    if (this.sound) {
      metadata.sequenceNumber = packet.sequence;
      metadata.audioLevel = this.level;
    } else {
      const frameId = this.keyFrame++;
      Object.assign(metadata, {
        dependencies: key ? [] : [frameId - 1],
        frameId,
        height: this.height,
        spatialIndex: 0,
        temporalIndex: 0,
        width: this.width
      });
    }
    transform.give(
      this.receiver,
      this.sound,
      data.slice(),
      metadata,
      packet.time,
      key ? "key" : "delta"
    );
  }

  decode(data, packet, key, now) {
    const { stats } = this;
    const start = performance.now();
    if (this.sound) {
      this.engine ??= host("codec", "opus decoder", { numberOfChannels: 2 });
      const samples = this.engine && host("frame", this.engine, data);
      if (!samples || typeof samples === "string") {
        stats.packetsDiscarded++;
        return;
      }
      const frames = samples.length / 2;
      stats.totalSamplesReceived += frames;
      stats.totalSamplesDuration += frames / SOUND_RATE;
      const level = levelValue(soundLevel(samples));
      this.level ??= level;
      this.heard = level;
      stats.totalAudioEnergy += (level * level * frames) / SOUND_RATE;
      this.shown(packet, now);
      this.receiver.play(samples);
      return;
    }
    this.engine ??= host("codec", "vpx decoder", {});
    const picture = this.engine && host("frame", this.engine, data, VIDEO_COLOR);
    if (!Array.isArray(picture)) {
      stats.framesDropped++;
      this.needsKey = true;
      this.askKey(now);
      return;
    }
    const [width, height, pixels] = picture;
    stats.framesDecoded++;
    stats.keyFramesDecoded += key ? 1 : 0;
    stats.qpSum += quantizer(data);
    stats.totalDecodeTime += (performance.now() - start) / 1000;
    stats.totalProcessingDelay += (performance.now() - (packet.arrived ?? now)) / 1000;
    this.shown(packet, now);
    this.receiver.show(width, height, pixels, this.about(packet, start));
  }

  /** Asks again for what is missing. */
  tick(now) {
    if (this.sound) {
      this.drain(now);
      return;
    }
    const lost = [];
    for (const [sequence, state] of this.missing) {
      if (sequence < this.next) {
        this.missing.delete(sequence);
      } else if (state.tries < 5 && now - state.asked > RTX_WAIT_MS) {
        state.asked = now;
        state.tries++;
        lost.push(sequence);
      }
    }
    if (lost.length) {
      const groups = [];
      for (const sequence of lost) {
        const last = groups.at(-1);
        if (last && sequence - last[0] <= 16) {
          last[1] |= 1 << (sequence - last[0] - 1);
        } else {
          groups.push([sequence, 0]);
        }
      }
      this.stats.nackCount++;
      this.receiver.feedback(
        205,
        1,
        this.source,
        shorts(...groups.flatMap(([sequence, more]) => [sequence & 0xffff, more]))
      );
    }
    this.drain(now);
    if (this.needsKey && this.stats.framesReceived) {
      this.askKey(now);
    }
  }

  lost() {
    return this.highest - this.lowest + 1 - this.received;
  }

  block(now) {
    const expected = this.highest - this.lowest + 1;
    const wanted = expected - (this.expectedBefore ?? 0);
    const missed = wanted - (this.received - (this.receivedBefore ?? 0));
    this.expectedBefore = expected;
    this.receivedBefore = this.received;
    const fraction = wanted > 0 && missed > 0 ? Math.floor((256 * missed) / wanted) : 0;
    const total = Math.max(-0x800000, Math.min(0x7fffff, this.lost()));
    return words(
      this.source,
      ((Math.min(255, fraction) << 24) | (total & 0xffffff)) >>> 0,
      this.highest >>> 0,
      Math.floor(this.jitter),
      this.report?.middle ?? 0,
      this.report ? Math.floor(((now - this.report.at) / 1000) * 65536) : 0
    );
  }
}

/** Takes the streams for one receiver and gives its track what they carry. */
class MediaReceiver {
  constructor(kind) {
    this.kind = kind;
    this.incoming = new Map();
    this.agreed = undefined;
    this.jitterTarget = null;
    this.playoutId = "AP";
  }

  configure(agreed) {
    this.agreed = agreed;
  }

  take(packet, now) {
    const { agreed } = this;
    if (!agreed) {
      return;
    }
    if (packet.type === agreed.repairType) {
      const stream =
        this.incoming.get(agreed.repairs?.get(packet.source)) ??
        [...this.incoming.values()].at(-1);
      if (stream && packet.payload.length > 2) {
        stream.repair = packet.source;
        packet.sequence = short(packet.payload, 0);
        packet.payload = packet.payload.subarray(2);
        packet.type = agreed.type;
        stream.take(packet, now, true);
      }
      return;
    }
    let stream = this.incoming.get(packet.source);
    if (!stream) {
      stream = new Incoming(this, packet.source, now);
      this.incoming.set(packet.source, stream);
      this.arrived();
    }
    stream.take(packet, now, false);
  }

  changed(frame) {
    const { rtpTimestamp, synchronizationSource } = frame.getMetadata();
    const stream = this.incoming.get(synchronizationSource);
    const data = peer("bytes", frame);
    if (stream && data) {
      stream.decode(data, { time: rtpTimestamp }, isKeyFrame(data), performance.now());
    }
  }

  tick(now) {
    this.incoming.forEach((stream) => stream.tick(now));
  }
}

// ---- Reports

const control = (type, count, body) =>
  join([0x80 | count, type], shorts(body.length / 4), body);

function describeSource(source, cname) {
  const name = encoder.encode(cname);
  const text = join([1, name.length], name, [0]);
  return control(202, 1, join(words(source), text, new Uint8Array(-text.length & 3)));
}

function* readControl(bytes) {
  for (let at = 0; at + 4 <= bytes.length;) {
    const size = 4 + 4 * short(bytes, at + 2);
    const body = bytes.subarray(at + 4, at + size);
    yield { body, count: bytes[at] & 31, type: bytes[at + 1] };
    at += size;
  }
}

const readBlock = (body, at) => ({
  delay: word(body, at + 20),
  fraction: body[at + 4],
  jitter: word(body, at + 12),
  last: word(body, at + 16),
  lost: (word(body, at + 4) << 8) >> 8,
  source: word(body, at)
});
