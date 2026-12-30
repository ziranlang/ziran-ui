// What a connection has done so far, in the records of the WebRTC statistics.
class RTCStatsReport {
  constructor(secret) {
    if (secret !== SECRET) {
      throw new TypeError("Illegal constructor");
    }
  }
  get size() {
    return own(this, "report").records.size;
  }
  entries() {
    return own(this, "report").records.entries();
  }
  forEach(action, context) {
    const { records } = own(this, "report");
    if (typeof action !== "function") {
      refuse(
        "Failed to execute 'forEach' on 'RTCStatsReport': parameter 1 is not of type 'Function'."
      );
    }
    records.forEach((value, key) => action.call(context, value, key, this));
  }
  get(key) {
    return own(this, "report").records.get(`${key}`);
  }
  has(key) {
    return own(this, "report").records.has(`${key}`);
  }
  keys() {
    return own(this, "report").records.keys();
  }
  values() {
    return own(this, "report").records.values();
  }
}
Object.defineProperty(RTCStatsReport.prototype, Symbol.iterator, {
  configurable: true,
  value: RTCStatsReport.prototype.entries,
  writable: true
});

const pick = (from, ...names) =>
  Object.fromEntries(names.map((name) => [name, from[name]]));
const LOSSES = ["bandwidth", "cpu", "none", "other"];

const candidateRecord = (candidate, side, transport) => ({
  id: candidate.id,
  type: `${side}-candidate`,
  address: candidate.address,
  candidateType: candidate.type,
  ip: candidate.address,
  isRemote: side === "remote",
  port: candidate.port,
  priority: candidate.priority,
  protocol: "udp",
  transportId: transport.id,
  ...(candidate.url ? { url: candidate.url } : {})
});

function pairRecord(pair, transport) {
  const { ice } = transport;
  const record = {
    id: pair.id,
    type: "candidate-pair",
    transportId: transport.id,
    localCandidateId: pair.local.id,
    remoteCandidateId: pair.remote.id,
    state: pair.state === "checking" ? "in-progress" : pair.state,
    priority: pair.priority,
    nominated: Boolean(pair.nominated),
    writable: pair.state === "succeeded",
    ...pick(
      pair,
      "packetsSent",
      "packetsReceived",
      "bytesSent",
      "bytesReceived",
      "totalRoundTripTime",
      "requestsReceived",
      "requestsSent",
      "responsesReceived",
      "responsesSent"
    ),
    consentRequestsSent: Math.max(0, pair.requestsSent - 1),
    packetsDiscardedOnSend: pair.discardedPackets,
    bytesDiscardedOnSend: pair.discardedBytes
  };
  for (const name of [
    "currentRoundTripTime",
    "lastPacketReceivedTimestamp",
    "lastPacketSentTimestamp"
  ]) {
    if (pair[name] !== undefined) {
      record[name] = pair[name];
    }
  }
  if (ice.selected === pair) {
    record.availableOutgoingBitrate = Math.round(transport.budget);
  }
  return record;
}

const certificateRecord = (id, bytes, print) => ({
  id,
  type: "certificate",
  fingerprint: print.toUpperCase(),
  fingerprintAlgorithm: "sha-256",
  base64Certificate: btoa(String.fromCharCode(...bytes))
});

function transportRecords(pc) {
  const { transport } = pc;
  const { ice } = transport;
  const { certificate } = transport;
  const own = `CF${certificate.print}`;
  const record = {
    id: transport.id,
    type: "transport",
    ...transport.stats,
    dtlsState: transport.state,
    localCertificateId: own,
    dtlsRole: transport.dtls ? (transport.client ? "client" : "server") : "unknown",
    iceLocalUsernameFragment: ice.local?.ufrag ?? "",
    iceRole: ice.controlling ? "controlling" : "controlled",
    iceState: ice.state,
    selectedCandidatePairChanges: ice.changes
  };
  const records = [
    record,
    certificateRecord(own, certificate.bytes, certificate.print),
    ...ice.locals.map((each) => candidateRecord(each, "local", transport)),
    ...ice.remotes.map((each) => candidateRecord(each, "remote", transport)),
    ...ice.pairs.map((pair) => pairRecord(pair, transport))
  ];
  if (ice.selected) {
    record.selectedCandidatePairId = ice.selected.id;
  }
  if (transport.cipher) {
    record.remoteCertificateId = `CF${transport.print}`;
    record.dtlsCipher = transport.cipher;
    record.srtpCipher = "AES_CM_128_HMAC_SHA1_80";
    record.tlsVersion = transport.version === "DTLSv1.2" ? "FEFD" : "FEFF";
    records.push(
      certificateRecord(
        record.remoteCertificateId,
        transport.remoteCertificate,
        transport.print
      )
    );
  }
  return records;
}

function codecRecord(pc, codec, side) {
  const { channels, clockRate, mimeType, payloadType, sdpFmtpLine } = codec;
  const record = {
    id: `C${side}${pc.transport.id}_${payloadType}`,
    type: "codec",
    transportId: pc.transport.id,
    payloadType,
    mimeType,
    clockRate
  };
  if (channels > 1) {
    record.channels = channels;
  }
  if (sdpFmtpLine) {
    record.sdpFmtpLine = sdpFmtpLine;
  }
  return record;
}
const codecOf = ({ codecs, type }) =>
  codecs.find(({ payloadType }) => payloadType === type);

function senderRecords(pc, sender) {
  const { agreed, media, track, transceiver } = sender;
  const { kind } = media;
  const records = [];
  let source;
  if (track) {
    const { audioLevel, frames, height, samples, totalAudioEnergy, width } =
      media.sourceStats;
    source = {
      id: media.sourceId,
      type: "media-source",
      kind,
      trackIdentifier: track.id
    };
    if (kind === "video") {
      if (frames) {
        Object.assign(source, { frames, height, width });
        source.framesPerSecond = Math.round(media.encodings[0].rate ?? 0);
      }
    } else {
      source.audioLevel = audioLevel ?? 0;
      source.totalAudioEnergy = totalAudioEnergy;
      source.totalSamplesDuration = samples / SOUND_RATE;
    }
    records.push(source);
  }
  if (!agreed || !media.agreed) {
    return records;
  }
  const codec = codecRecord(pc, codecOf(agreed), "O");
  records.push(codec);
  media.encodings.forEach((encoding, i) => {
    const { report, settings, stats } = encoding;
    const record = {
      id: encoding.id,
      type: "outbound-rtp",
      kind,
      mediaType: kind,
      ssrc: encoding.source,
      transportId: pc.transport.id,
      codecId: codec.id,
      ...pick(
        stats,
        "packetsSent",
        "bytesSent",
        "headerBytesSent",
        "nackCount",
        "retransmittedBytesSent",
        "retransmittedPacketsSent",
        "totalPacketSendDelay"
      ),
      active: settings.active,
      mid: transceiver.mid
    };
    if (source) {
      record.mediaSourceId = source.id;
    }
    if (settings.rid !== undefined) {
      record.rid = settings.rid;
    }
    if (kind === "video") {
      const age = (performance.now() - (encoding.opened ?? performance.now())) / 1000;
      Object.assign(
        record,
        pick(
          stats,
          "firCount",
          "framesEncoded",
          "framesSent",
          "hugeFramesSent",
          "keyFramesEncoded",
          "pliCount",
          "qpSum",
          "qualityLimitationResolutionChanges",
          "totalEncodeTime",
          "totalEncodedBytesTarget"
        ),
        {
          encodingIndex: i,
          framesPerSecond: Math.round(encoding.rate ?? 0),
          qualityLimitationDurations: Object.fromEntries(
            LOSSES.map((name) => [
              name,
              name === (encoding.limited ? "bandwidth" : "none") ? age : 0
            ])
          ),
          qualityLimitationReason: encoding.limited ? "bandwidth" : "none",
          scalabilityMode: "L1T1",
          targetBitrate: Math.round(encoding.target)
        }
      );
      if (agreed.repairType !== undefined) {
        record.rtxSsrc = encoding.repair;
      }
      if (encoding.width) {
        record.frameHeight = encoding.height;
        record.frameWidth = encoding.width;
      }
    } else {
      record.targetBitrate = settings.maxBitrate ?? 64000;
    }
    if (report) {
      record.remoteId = encoding.remoteId;
      const back = {
        id: encoding.remoteId,
        type: "remote-inbound-rtp",
        kind,
        ssrc: encoding.source,
        transportId: pc.transport.id,
        codecId: codec.id,
        localId: encoding.id,
        fractionLost: report.fractionLost,
        jitter: report.jitter,
        packetsLost: report.packetsLost,
        roundTripTimeMeasurements: report.measured,
        totalRoundTripTime: report.totalRoundTripTime
      };
      if (report.roundTripTime !== undefined) {
        back.roundTripTime = report.roundTripTime;
      }
      records.push({ ...back, timestamp: report.timestamp });
    }
    records.push(record);
  });
  return records;
}

const VIDEO_COUNTS = [
  "firCount",
  "framesAssembledFromMultiplePackets",
  "framesDecoded",
  "framesDropped",
  "framesReceived",
  "freezeCount",
  "keyFramesDecoded",
  "pauseCount",
  "pliCount",
  "qpSum",
  "totalAssemblyTime",
  "totalDecodeTime",
  "totalFreezesDuration",
  "totalInterFrameDelay",
  "totalPausesDuration",
  "totalProcessingDelay",
  "totalSquaredInterFrameDelay"
];
const AUDIO_COUNTS = [
  "concealedSamples",
  "concealmentEvents",
  "fecPacketsDiscarded",
  "fecPacketsReceived",
  "insertedSamplesForDeceleration",
  "packetsDiscarded",
  "removedSamplesForAcceleration",
  "silentConcealedSamples",
  "totalAudioEnergy",
  "totalSamplesDuration",
  "totalSamplesReceived"
];

function receiverRecords(pc, receiver) {
  const { agreed, media, track, transceiver } = receiver;
  const { kind } = media;
  const records = [];
  if (!agreed) {
    return records;
  }
  for (const stream of media.incoming.values()) {
    const { report, stats } = stream;
    const codec = codecRecord(pc, codecOf(agreed), "I");
    records.push(codec);
    const record = {
      id: stream.id,
      type: "inbound-rtp",
      kind,
      mediaType: kind,
      ssrc: stream.source,
      transportId: pc.transport.id,
      codecId: codec.id,
      jitter: stream.jitter / (kind === "audio" ? SOUND_RATE : 90000),
      packetsLost: stream.lost(),
      trackIdentifier: track.id,
      mid: transceiver.mid,
      ...pick(
        stats,
        "packetsReceived",
        "bytesReceived",
        "headerBytesReceived",
        "jitterBufferDelay",
        "jitterBufferEmittedCount",
        "jitterBufferMinimumDelay",
        "jitterBufferTargetDelay",
        "nackCount",
        "retransmittedBytesReceived",
        "retransmittedPacketsReceived"
      ),
      ...pick(stats, ...(kind === "audio" ? AUDIO_COUNTS : VIDEO_COUNTS)),
      lastPacketReceivedTimestamp: performance.timeOrigin + stream.lastPacket
    };
    if (kind === "audio") {
      record.audioLevel = stream.heard ?? 0;
      record.playoutId = media.playoutId;
    } else {
      record.framesPerSecond = Math.round(stream.rate ?? 0);
      if (stats.framesDecoded) {
        record.frameHeight = stream.height;
        record.frameWidth = stream.width;
      }
      if (agreed.repairType !== undefined) {
        const repair = [...(media.agreed?.repairs ?? [])].find(
          ([, main]) => main === stream.source
        )?.[0];
        if (repair ?? stream.repair) {
          record.rtxSsrc = repair ?? stream.repair;
        }
      }
    }
    if (report) {
      record.remoteId = stream.remoteId;
      records.push({
        id: stream.remoteId,
        type: "remote-outbound-rtp",
        kind,
        ssrc: stream.source,
        transportId: pc.transport.id,
        codecId: codec.id,
        localId: stream.id,
        ...pick(report, "bytesSent", "packetsSent", "remoteTimestamp", "reportsSent"),
        roundTripTimeMeasurements: 0,
        totalRoundTripTime: 0
      });
    }
    records.push(record);
    if (kind === "audio") {
      records.push({
        id: media.playoutId,
        type: "media-playout",
        kind,
        synthesizedSamplesDuration: stats.concealedSamples / SOUND_RATE,
        synthesizedSamplesEvents: stats.concealmentEvents,
        totalPlayoutDelay: 0,
        totalSamplesCount: stats.totalSamplesReceived,
        totalSamplesDuration: stats.totalSamplesReceived / SOUND_RATE
      });
    }
  }
  return records;
}

const channelRecord = ({ counts, id, label, protocol, readyState, stat }) => ({
  id: stat,
  type: "data-channel",
  label,
  protocol,
  ...(id === null ? {} : { dataChannelIdentifier: id }),
  state: readyState,
  ...counts
});

/** The report for all of PC, or only for one sender or one receiver. */
function makeReport(pc, { receiver, sender } = {}) {
  const everything = !receiver && !sender;
  const list = [];
  if (everything) {
    list.push(
      {
        id: "P",
        type: "peer-connection",
        dataChannelsOpened: pc.opened,
        dataChannelsClosed: pc.ended
      },
      ...pc.channels.map(channelRecord)
    );
  }
  const senders = everything
    ? pc.transceivers.map((tr) => tr.sender)
    : [sender].filter(Boolean);
  const receivers = everything
    ? pc.transceivers.map((tr) => tr.receiver)
    : [receiver].filter(Boolean);
  const media = [
    ...senders.flatMap((each) => senderRecords(pc, each)),
    ...receivers.flatMap((each) => receiverRecords(pc, each))
  ];
  if (pc.transport && (everything || media.some(({ transportId }) => transportId))) {
    list.push(...transportRecords(pc));
  }
  list.push(...media);
  const now = performance.timeOrigin + performance.now();
  const records = new Map(
    list.map(({ id, timestamp = now, type, ...rest }) => [
      id,
      { id, timestamp, type, ...rest }
    ])
  );
  const report = new RTCStatsReport(SECRET);
  states.set(report, { kind: "report", records });
  return report;
}
