// How two descriptions become senders, receivers and a transport: RFC 8829.
const say = (pc, type) => dispatch(pc.self, new Event(type));

/** Runs ACTION when the operations before it are done, as the standard wants it. */
function chained(pc, action) {
  if (pc.closed) {
    wrong("InvalidStateError", "The RTCPeerConnection's signalingState is 'closed'.");
  }
  pc.running++;
  // The promises of a closed connection never settle.
  const run = () => (pc.closed ? new Promise(() => {}) : action());
  const result = pc.operations.then(run);
  const done = () => {
    pc.running--;
    if (!pc.running && pc.wantsNegotiation) {
      renegotiate(pc);
    }
  };
  pc.operations = result.then(done, done);
  return result;
}

/** Whether the descriptions do not say any more what the program wants. */
function negotiationNeeded(pc) {
  const { currentLocal: local, currentRemote: remote, lines } = pc;
  if (pc.restart) {
    return true;
  }
  if (pc.channels.length && !lines.some(({ kind }) => kind === "application")) {
    return true;
  }
  return pc.transceivers.some(({ direction, mid, stopped }) => {
    const i = lines.findIndex((line) => line.mid === mid);
    if (stopped) {
      return i >= 0 && !lines[i].rejected;
    }
    if (mid === null || i < 0 || !local || !remote) {
      return true;
    }
    const mine = local.parsed.sections[i]?.direction;
    const other = reversed(remote.parsed.sections[i]?.direction ?? "inactive");
    return local.type === "offer"
      ? direction !== mine && direction !== other
      : mine !==
          directed(
            sends(direction) && sends(other),
            receives(direction) && receives(other)
          );
  });
}

function renegotiate(pc) {
  if (pc.closed || pc.asked) {
    return;
  }
  pc.asked = true;
  task(() => {
    pc.asked = false;
    if (pc.closed) {
      return;
    }
    if (pc.running) {
      pc.wantsNegotiation = true;
      return;
    }
    pc.wantsNegotiation = pc.signalingState !== "stable";
    if (!pc.wantsNegotiation && negotiationNeeded(pc)) {
      say(pc, "negotiationneeded");
    }
  });
}

// ---- Writing

const preferred = (tr, codecs) =>
  tr.preferred
    ? codecs
        .filter((codec) => tr.preferred.includes(codecName(codec)))
        .sort(
          (a, b) =>
            tr.preferred.indexOf(codecName(a)) - tr.preferred.indexOf(codecName(b))
        )
    : codecs;

const usualExtensions = (kind) => {
  const numbers = new Map([
    [LEVEL, 1],
    [MID, 4],
    [RID, 10],
    [REPAIRED, 11]
  ]);
  return new Map(EXTENSIONS[kind].map((uri) => [uri, numbers.get(uri)]));
};

const PROTOCOLS = {
  application: "UDP/DTLS/SCTP",
  audio: "UDP/TLS/RTP/SAVPF",
  video: "UDP/TLS/RTP/SAVPF"
};

function describeMedia(pc, tr, mid, direction, codecs, extensions, more = {}) {
  const { sender } = tr;
  return {
    cname: pc.cname,
    codecs,
    direction,
    encodings: sender.media.encodings,
    extensions,
    kind: tr.media,
    mid,
    protocol: PROTOCOLS[tr.media],
    streams: sender.streams,
    trackId: sender.track?.id ?? sender.name ?? (sender.name = crypto.randomUUID()),
    ...more
  };
}

function newLocal(pc, restart) {
  if (!pc.credentials || restart) {
    return pc.transport
      ? pc.transport.ice.credentials()
      : { pwd: randomText(24), ufrag: randomText(4) };
  }
  return pc.credentials;
}

const finish = (pc, type, sections, setup, local) => {
  const sdp = writeDescription({
    id: pc.session,
    sections,
    setup,
    transport: { fingerprint: pc.certificate.print, local },
    version: ++pc.version
  });
  pc.last[type] = { local, sdp };
  return { sdp, type };
};

function makeOffer(pc, { iceRestart, offerToReceiveAudio, offerToReceiveVideo } = {}) {
  for (const [kind, wanted] of [
    ["audio", offerToReceiveAudio],
    ["video", offerToReceiveVideo]
  ]) {
    const all = pc.transceivers.filter(
      ({ media, stopped }) => media === kind && !stopped
    );
    if (wanted === false || wanted === 0) {
      all.forEach((tr) => {
        tr.direction = directed(sends(tr.direction), false);
      });
    } else if (wanted && !all.some(({ direction }) => receives(direction))) {
      if (all.length) {
        all[0].direction = directed(sends(all[0].direction), true);
      } else {
        newTransceiver(pc, kind, { direction: "recvonly" });
      }
    }
  }
  const used = new Set(pc.lines.map(({ mid }) => mid));
  let next = 0;
  const newMid = () => {
    while (used.has(String(next))) {
      next++;
    }
    used.add(String(next));
    return String(next);
  };
  const lines = pc.lines.map((line) => ({ ...line }));
  for (const tr of pc.transceivers) {
    if (!tr.stopped && !lines.some((line) => line.tr === tr)) {
      lines.push({ kind: tr.media, mid: newMid(), tr });
    }
  }
  if (pc.channels.length && !lines.some(({ kind }) => kind === "application")) {
    lines.push({ kind: "application", mid: newMid() });
  }
  const sections = lines.map(({ kind, mid, rejected, tr }) => {
    if (kind === "application") {
      return { kind, mid, protocol: PROTOCOLS.application, rejected };
    }
    if (!tr || tr.stopped) {
      return { formats: ["0"], kind, mid, protocol: PROTOCOLS.audio, rejected: true };
    }
    return describeMedia(
      pc,
      tr,
      mid,
      tr.direction,
      preferred(tr, tr.codecs ?? CODECS[kind]),
      tr.extensions ?? usualExtensions(kind)
    );
  });
  const local = newLocal(pc, iceRestart || pc.restart);
  const result = finish(pc, "offer", sections, "actpass", local);
  pc.last.offer.lines = lines;
  return result;
}

/** The codecs of an offered section that this engine has too, as the offer names them. */
function sharedCodecs(kind, offered) {
  const known = (codec) =>
    CODECS[kind].find(
      (own) => codecName(own) === codecName(codec) && own.clockRate === codec.clockRate
    );
  const media = offered.filter((codec) => known(codec) && codecName(codec) !== "rtx");
  const repairs = offered.filter(
    (codec) =>
      known(codec) &&
      codecName(codec) === "rtx" &&
      media.some(({ payloadType }) => codec.sdpFmtpLine === `apt=${payloadType}`)
  );
  return [...media, ...repairs].map((codec) => ({
    ...codec,
    feedback: codec.feedback.filter((value) => known(codec).feedback.includes(value))
  }));
}

function makeAnswer(pc) {
  const { parsed } = pc.pendingRemote;
  const sections = parsed.sections.map((offered, i) => {
    const { kind, mid, tr } = pc.lines[i];
    if (kind === "application" && !offered.rejected) {
      return { kind, mid, protocol: offered.protocol };
    }
    const codecs = tr && !tr.stopped ? sharedCodecs(kind, offered.codecs) : [];
    if (
      offered.rejected ||
      !codecs.some((codec) => !["rtx", "telephone-event"].includes(codecName(codec)))
    ) {
      return {
        formats: offered.formats,
        kind,
        mid,
        protocol: offered.protocol,
        rejected: true
      };
    }
    const extensions = new Map(
      [...offered.extensions].filter(([uri]) => EXTENSIONS[kind].includes(uri))
    );
    const wanted = reversed(offered.direction);
    return describeMedia(
      pc,
      tr,
      mid,
      directed(
        sends(tr.direction) && sends(wanted),
        receives(tr.direction) && receives(wanted)
      ),
      preferred(tr, codecs),
      extensions,
      {
        offeredRids: offered.simulcast?.startsWith("send")
          ? offered.rids
              .filter(({ direction }) => direction === "send")
              .map(({ rid }) => rid)
          : undefined
      }
    );
  });
  const { currentLocal, currentRemote } = pc;
  const before = currentRemote?.parsed.sections.find(({ ufrag }) => ufrag)?.ufrag;
  const now = parsed.sections.find(({ ufrag }) => ufrag)?.ufrag;
  const local = newLocal(pc, currentLocal && before !== now);
  const setup = pc.transport?.client === false ? "passive" : offeredSetup(parsed);
  return finish(pc, "answer", sections, setup, local);
}
const offeredSetup = ({ sections }) =>
  sections.find(({ rejected }) => !rejected)?.setup === "active" ? "passive" : "active";

// ---- Applying

function bundleOf(parsed) {
  return parsed.sections.find(
    ({ mid, rejected }) =>
      !rejected && (parsed.bundle.includes(mid) || !parsed.bundle.length)
  );
}

/** Refuses what this engine cannot do: more than one transport, or an old SCTP. */
function checkRemote(parsed) {
  const used = parsed.sections.filter(({ rejected }) => !rejected);
  if (
    used.length &&
    !used.every(({ fingerprints, pwd, ufrag }) => fingerprints.length && ufrag && pwd)
  ) {
    wrong(
      "OperationError",
      "Failed to set remote description: a section has no ice-ufrag, ice-pwd or fingerprint."
    );
  }
  if (used.length > 1 && !used.every(({ mid }) => parsed.bundle.includes(mid))) {
    wrong(
      "OperationError",
      "Failed to set remote description: all media have to be bundled."
    );
  }
}

function makeTransport(pc) {
  if (pc.transport) {
    return;
  }
  pc.transport = new Transport(pc.certificate, {
    candidate(candidate) {
      const line = pc.lines.findIndex(({ rejected }) => !rejected);
      task(() => {
        if (!pc.closed) {
          dispatch(
            pc.self,
            new RTCPeerConnectionIceEvent("icecandidate", {
              candidate: webCandidate(pc, candidate, line)
            })
          );
        }
      });
    },
    cname: () => pc.cname,
    gathering(state) {
      task(() => {
        if (pc.closed || pc.iceGatheringState === state) {
          return;
        }
        pc.iceGatheringState = state;
        pc.ice.gatheringState = state;
        dispatch(pc.ice.self, new Event("gatheringstatechange"));
        say(pc, "icegatheringstatechange");
        if (state === "complete") {
          dispatch(pc.self, new RTCPeerConnectionIceEvent("icecandidate"));
        }
      });
    },
    ice: () => updateStates(pc),
    message: (id, protocol, data) => channelMessage(pc, id, protocol, data),
    messagesClosed() {
      if (pc.sctp && pc.sctp.state !== "closed") {
        pc.sctp.state = "closed";
        task(() => dispatch(pc.sctp.self, new Event("statechange")));
      }
      [...pc.channels].forEach(closeChannel);
    },
    messagesOpened() {
      pc.sctp.state = "connected";
      pc.sctp.maxChannels = STREAMS;
      task(() => dispatch(pc.sctp.self, new Event("statechange")));
      pc.channels.forEach(announce);
    },
    noAnswer(socket, url) {
      task(() =>
        dispatch(
          pc.self,
          new RTCPeerConnectionIceErrorEvent("icecandidateerror", {
            address: socket.address,
            errorCode: 701,
            errorText: "STUN binding request timed out.",
            port: socket.port,
            url
          })
        )
      );
    },
    pair: () =>
      task(() => dispatch(pc.ice.self, new Event("selectedcandidatepairchange"))),
    state: () => updateStates(pc),
    streamReset: (id, side) => streamEnded(pc, id, side)
  });
  pc.ice = { kind: "ice transport", gatheringState: "new", pc, state: "new" };
  pc.dtls = { kind: "dtls transport", pc, state: "new" };
  create(RTCIceTransport, pc.ice);
  create(RTCDtlsTransport, pc.dtls);
}

function webCandidate(pc, { text }, line = 0) {
  return new RTCIceCandidate({
    candidate: text,
    sdpMLineIndex: Math.max(0, line),
    sdpMid: pc.lines[line]?.mid ?? "0",
    usernameFragment: pc.transport.ice.local.ufrag
  });
}

function overallState({ closed, transport }) {
  if (closed) {
    return "closed";
  }
  if (!transport) {
    return "new";
  }
  const ice = transport.ice.state;
  const { state } = transport;
  if (ice === "failed" || state === "failed") {
    return "failed";
  }
  if (ice === "disconnected") {
    return "disconnected";
  }
  if (ice === "new" && (state === "new" || state === "closed")) {
    return "new";
  }
  return ["connected", "completed"].includes(ice) &&
    (state === "connected" || state === "closed")
    ? "connected"
    : "connecting";
}

function updateStates(pc) {
  task(() => {
    if (pc.closed) {
      return;
    }
    const { dtls, ice, transport } = pc;
    if (ice.state !== transport.ice.state) {
      ice.state = transport.ice.state;
      dispatch(ice.self, new Event("statechange"));
      pc.iceConnectionState = ice.state;
      say(pc, "iceconnectionstatechange");
    }
    if (dtls.state !== transport.state) {
      dtls.state = transport.state;
      dispatch(dtls.self, new Event("statechange"));
    }
    const state = overallState(pc);
    if (pc.connectionState !== state) {
      pc.connectionState = state;
      say(pc, "connectionstatechange");
    }
  });
}

/** Runs the transport for as long as there is something to do. */
function run(pc) {
  if (pc.timer !== undefined || pc.closed || !pc.transport) {
    return;
  }
  const { transport } = pc;
  const { ice } = transport;
  // An open connection keeps the program, but one that waits for its first answer does not.
  if (ice.gathering !== "gathering" && !ice.remote) {
    return;
  }
  const work = () => {
    pc.timer = undefined;
    pc.pace = transport.tick();
    if (!pc.closed) {
      watchChannels(pc);
      run(pc);
    }
  };
  pc.timer = setTimeout(work, pc.pace ?? 0);
}

/** Sends what waits as soon as the program is done. */
function hurry(pc) {
  if (pc.pace > 1) {
    pc.pace = 0;
    clearTimeout(pc.timer);
    pc.timer = undefined;
    run(pc);
  }
}

const findCodec = (codecs, ...names) =>
  codecs.find((codec) => names.includes(codecName(codec)))?.payloadType;

function agree(section, direction) {
  const { codecs, extensions, mid, reduced, repairs, rids, simulcast, sources } =
    section;
  const type = findCodec(codecs, "opus", "vp8");
  return {
    codecs,
    extensions,
    mid,
    reduced: Boolean(reduced),
    repairType: codecs.find(({ sdpFmtpLine }) => sdpFmtpLine === `apt=${type}`)
      ?.payloadType,
    repairs,
    rids: Boolean(simulcast ?? rids.some((rid) => rid.direction === direction)),
    sources,
    toneType: findCodec(codecs, "telephone-event"),
    type
  };
}

/** Both descriptions are known, so what they agree on can start. */
function settle(pc, final) {
  const local = (pc.pendingLocal ?? pc.currentLocal).parsed;
  const remote = (pc.pendingRemote ?? pc.currentRemote).parsed;
  const answered =
    (pc.pendingLocal ?? pc.currentLocal).type !== "offer" ? local : remote;
  const { transport } = pc;
  const senders = new Set();
  const receivers = new Set();
  pc.lines.forEach((line, i) => {
    const mine = local.sections[i];
    const other = remote.sections[i];
    const { kind, tr } = line;
    const rejected = !mine || !other || mine.rejected || other.rejected;
    line.rejected = rejected;
    if (kind === "application") {
      if (!rejected) {
        pc.sctp ??= newSctp(pc);
        pc.sctp.maxMessageSize = Math.min(MOST_MESSAGE, other.maxMessageSize || 65536);
        transport.connectMessages();
      }
      return;
    }
    if (!tr) {
      return;
    }
    if (rejected || tr.stopped) {
      if (final) {
        tr.stopped = true;
        tr.currentDirection = "stopped";
        quietTransceiver(tr);
        pc.transceivers = pc.transceivers.filter((each) => each !== tr);
      }
      return;
    }
    const send = sends(mine.direction) && receives(other.direction);
    const receive = receives(mine.direction) && sends(other.direction);
    tr.currentDirection = directed(send, receive);
    tr.codecs = answered.sections[i].codecs;
    tr.extensions = answered.sections[i].extensions;
    const out = agree({ ...other, mid: line.mid }, "recv");
    const { media } = tr.sender;
    if (media.encodings.length > 1 && !out.rids) {
      media.encodings.length = 1;
    }
    tr.sender.agreed = out;
    tr.receiver.agreed = agree({ ...mine, mid: line.mid }, "recv");
    media.configure(send && out.type !== undefined ? out : undefined);
    tr.receiver.media.configure(
      receive
        ? { ...tr.receiver.agreed, repairs: other.repairs, sources: other.sources }
        : undefined
    );
    senders.add(media);
    receivers.add(tr.receiver.media);
  });
  if (!transport) {
    return;
  }
  transport.senders = senders;
  transport.receivers = receivers;
  const place = bundleOf(remote);
  if (place) {
    const own = bundleOf(local);
    const offered = pc.offering;
    const setup = offered ? place.setup : own?.setup;
    const client = offered ? setup === "passive" : setup === "active";
    transport.start(client, place.fingerprints);
  }
}

function newSctp(pc) {
  const state = {
    kind: "sctp transport",
    maxChannels: null,
    maxMessageSize: MOST_MESSAGE,
    pc,
    state: "connecting"
  };
  create(RTCSctpTransport, state);
  return state;
}

function startIce(pc, parsed) {
  const place = bundleOf(parsed);
  if (!place) {
    return;
  }
  makeTransport(pc);
  const { ice } = pc.transport;
  if (!ice.remote) {
    ice.controlling = pc.offering || Boolean(parsed.lite);
  }
  ice.setRemote({ pwd: place.pwd, ufrag: place.ufrag });
  for (const { candidates } of parsed.sections) {
    candidates.forEach((candidate) => addCandidate(pc, candidate));
  }
}

function addCandidate(pc, text) {
  const parsed = new RTCIceCandidate({ candidate: text, sdpMLineIndex: 0 });
  const { address, component, port, priority, protocol, type } = parsed;
  if (protocol === "udp" && component === "rtp" && port) {
    pc.transport.ice.addRemote({
      address: address.replace(/^\[|\]$/g, ""),
      port,
      priority,
      type,
      usernameFragment: / ufrag (\S+)/.exec(text)?.[1]
    });
  }
}

/** The events for tracks that the other side now sends or does not send any more. */
function remoteTracks(pc, parsed) {
  const events = [];
  parsed.sections.forEach((section, i) => {
    const { tr } = pc.lines[i] ?? {};
    if (!tr) {
      return;
    }
    const { receiver } = tr;
    const { track } = receiver;
    const comes = !section.rejected && !tr.stopped && sends(section.direction);
    const ids = comes
      ? [
          ...new Set(
            section.messages.map(([stream]) => stream).filter((id) => id && id !== "-")
          )
        ]
      : [];
    const before = receiver.streams;
    receiver.streams = ids.map((id) => {
      let stream = pc.streams.get(id);
      if (!stream) {
        stream = new MediaStream();
        peer("name stream", stream, id);
        pc.streams.set(id, stream);
      }
      return stream;
    });
    const changed = (stream, type) =>
      events.push(() => dispatch(stream, new MediaStreamTrackEvent(type, { track })));
    before
      .filter((stream) => !receiver.streams.includes(stream))
      .forEach((stream) => {
        stream.removeTrack(track);
        changed(stream, "removetrack");
      });
    receiver.streams
      .filter((stream) => !before.includes(stream))
      .forEach((stream) => {
        stream.addTrack(track);
        changed(stream, "addtrack");
      });
    if (comes && !tr.comes) {
      const [, name] = section.messages[0] ?? [];
      if (name && tr.remote) {
        peer("name", track, name);
      }
      events.push(() =>
        dispatch(
          pc.self,
          new RTCTrackEvent("track", {
            receiver: receiver.self,
            streams: receiver.streams,
            track,
            transceiver: tr.self
          })
        )
      );
    } else if (!comes && tr.comes && !track.muted) {
      peer("muted", track, true);
      events.push(() => dispatch(track, new Event("mute")));
    }
    tr.comes = comes;
  });
  return events;
}

/** Undoes an offer that is not answered yet. */
function rollBack(pc) {
  const { before } = pc;
  pc.pendingLocal = pc.pendingRemote = undefined;
  if (!before) {
    return;
  }
  pc.lines = before.lines;
  for (const tr of [...pc.transceivers]) {
    if (!pc.lines.some((line) => line.tr === tr)) {
      tr.mid = null;
      if (tr.remote && !tr.sender.track) {
        pc.transceivers = pc.transceivers.filter((each) => each !== tr);
      }
    }
  }
  pc.before = undefined;
}

const LOCAL = {
  answer: ["have-remote-offer", "have-local-pranswer"],
  offer: ["stable", "have-local-offer"],
  pranswer: ["have-remote-offer", "have-local-pranswer"],
  rollback: [
    "have-local-offer",
    "have-remote-offer",
    "have-local-pranswer",
    "have-remote-pranswer"
  ]
};
const REMOTE = {
  answer: ["have-local-offer", "have-remote-pranswer"],
  offer: ["stable", "have-remote-offer", "have-local-offer"],
  pranswer: ["have-local-offer", "have-remote-pranswer"],
  rollback: LOCAL.rollback
};

function apply(pc, side, { sdp, type }) {
  const local = side === "Local";
  const name = `set${side}Description`;
  const failedTo = `Failed to execute '${name}' on 'RTCPeerConnection': `;
  if (type !== "rollback" && !sdp && local) {
    const made = pc.last[type === "offer" ? "offer" : "answer"];
    sdp = made?.fresh
      ? made.sdp
      : (type === "offer" ? makeOffer(pc) : pc.pendingRemote ? makeAnswer(pc) : { sdp })
          .sdp;
  }
  const parsed = type === "rollback" ? undefined : readDescription(`${sdp}`);
  if (!(local ? LOCAL : REMOTE)[type].includes(pc.signalingState)) {
    wrong(
      "InvalidStateError",
      `${failedTo}Failed to set ${side.toLowerCase()} ${type} sdp: Called in wrong state: ${pc.signalingState}`
    );
  }
  const events = [];
  let gathers;
  const states = pc.signalingState;
  if (type === "rollback") {
    rollBack(pc);
    pc.signalingState = "stable";
  } else {
    if (!local) {
      checkRemote(parsed);
      if (type === "offer" && pc.signalingState === "have-local-offer") {
        rollBack(pc);
      }
    }
    const made = local ? pc.last[type === "offer" ? "offer" : "answer"] : undefined;
    if (
      local &&
      (!made || bundleOf(parsed)?.ufrag !== bundleOf(readDescription(made.sdp))?.ufrag)
    ) {
      wrong(
        "InvalidModificationError",
        `${failedTo}The SDP does not match the previously generated SDP for this type`
      );
    }
    const record = { parsed, sdp: `${sdp}`, type };
    if (type === "offer") {
      pc.before ??= { lines: pc.lines };
      pc.offering = local;
      if (local) {
        pc.lines = made.lines;
        pc.lines.forEach(({ mid, tr }) => {
          if (tr) {
            tr.mid = mid;
          }
        });
        pc.pendingLocal = record;
      } else {
        placeOffer(pc, parsed);
        pc.pendingRemote = record;
      }
      pc.signalingState = local ? "have-local-offer" : "have-remote-offer";
    } else {
      if (parsed.sections.length !== pc.lines.length) {
        wrong(
          "InvalidAccessError",
          `${failedTo}The order of m-lines in answer doesn't match order in offer. Rejecting answer.`
        );
      }
      pc[`pending${side}`] = record;
      pc.signalingState =
        type === "answer" ? "stable" : `have-${side.toLowerCase()}-pranswer`;
    }
    if (local) {
      made.fresh = false;
      if (bundleOf(parsed)) {
        makeTransport(pc);
      }
      gathers = () => gather(pc, parsed, made.local);
    } else {
      startIce(pc, parsed);
      events.push(...remoteTracks(pc, parsed));
    }
    if (type !== "offer") {
      settle(pc, type === "answer");
    }
    if (type === "answer") {
      const other = local ? "Remote" : "Local";
      pc.currentLocal = pc.pendingLocal ?? pc.currentLocal;
      pc.currentRemote = pc.pendingRemote ?? pc.currentRemote;
      void other;
      pc.pendingLocal = pc.pendingRemote = pc.before = undefined;
      if (pc.offering) {
        pc.restart = false;
      }
    }
  }
  return new Promise((resolve) => {
    task(() => {
      if (pc.closed) {
        return;
      }
      if (states !== pc.signalingState) {
        say(pc, "signalingstatechange");
      }
      events.forEach((event) => event());
      resolve();
      gathers?.();
      run(pc);
      if (pc.signalingState === "stable") {
        renegotiate(pc);
      }
    });
  });
}

/** Finds or makes a transceiver for each section of an offer. */
function placeOffer(pc, parsed) {
  const lines = pc.lines.map((line) => ({ ...line }));
  parsed.sections.forEach((section, i) => {
    const { kind } = section;
    const mid = section.mid ?? String(i);
    if (lines[i]) {
      lines[i].mid = mid;
      if (lines[i].tr) {
        lines[i].tr.mid = mid;
      }
      return;
    }
    if (kind !== "audio" && kind !== "video") {
      lines.push({ kind, mid });
      return;
    }
    let tr = pc.transceivers.find(
      (each) =>
        each.byTrack && each.mid === null && each.media === kind && !each.stopped
    );
    if (!tr) {
      tr = newTransceiver(pc, kind, { direction: "recvonly" });
      tr.remote = true;
    }
    tr.mid = mid;
    lines.push({ kind, mid, tr });
  });
  pc.lines = lines;
}

function gather(pc, parsed, credentials) {
  if (!bundleOf(parsed)) {
    return;
  }
  if (pc.credentials !== credentials) {
    pc.credentials = credentials;
    const servers = [];
    for (const { urls } of pc.config.iceServers) {
      for (const url of [urls].flat()) {
        const [, scheme, name, port] = SERVER.exec(url);
        if (/^stuns?$/i.test(scheme)) {
          servers.push({
            name: name.replace(/^\[|\]$/g, ""),
            port: Number(port ?? 3478),
            url
          });
        } else {
          const event = new RTCPeerConnectionIceErrorEvent("icecandidateerror", {
            errorCode: 701,
            errorText: "This engine does not connect through relays.",
            url
          });
          task(() => dispatch(pc.self, event));
        }
      }
    }
    pc.transport.ice.gather(credentials, servers, pc.config.iceTransportPolicy);
  }
}
const SERVER =
  /^(stuns?|turns?):(\[[0-9a-f:]+\]|[^:?/\s]+)(?::(\d+))?(?:\?transport=(?:udp|tcp))?$/i;
