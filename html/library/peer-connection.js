// parts: peer/bytes.js peer/ice.js peer/sctp.js peer/rtp.js peer/sdp.js peer/transport.js
// parts: peer/media.js peer/channels.js peer/negotiation.js peer/stats.js
// RTCPeerConnection and what belongs to it. It speaks the protocols of the web, so the
// other side can be a browser: ICE with STUN, DTLS, SRTP with Opus and VP8, and data
// channels over SCTP. All media share one transport, and there are no relays.
const DAY = 86400000;

// ---- Certificates

class RTCCertificate {
  constructor(secret) {
    if (secret !== SECRET) {
      throw new TypeError("Illegal constructor");
    }
  }
  getFingerprints() {
    return [{ algorithm: "sha-256", value: own(this, "certificate").print }];
  }
}
readable(RTCCertificate, "certificate", "expires");

function newCertificate(bits, life) {
  const [handle, bytes] = peer("certificate", bits, Math.ceil(life / 1000));
  const state = {
    kind: "certificate",
    bytes,
    expires: Math.floor(Date.now() + life),
    handle,
    print: peer("fingerprint", bytes)
  };
  const certificate = new RTCCertificate(SECRET);
  state.self = certificate;
  states.set(certificate, state);
  return certificate;
}

// ---- Settings

const POLICIES = {
  bundlePolicy: ["balanced", "max-bundle", "max-compat"],
  iceTransportPolicy: ["all", "relay"],
  rtcpMuxPolicy: ["require"]
};

function readServers(list) {
  return [...list].map((each) => {
    const { credential, urls, username } = dictionary(each, "server");
    if (urls === undefined) {
      refuse(
        "Failed to read the 'urls' property from 'RTCIceServer': Required member is undefined."
      );
    }
    const names = (typeof urls === "string" ? [urls] : [...urls]).map(
      (url) => `${url}`
    );
    if (!names.length) {
      wrong("SyntaxError", "ICE server parsing failed: Empty uri.");
    }
    for (const url of names) {
      const [, scheme] =
        SERVER.exec(url) ?? wrong("SyntaxError", `'${url}' is not a valid URL.`);
      if (
        /^turn/i.test(scheme) &&
        (username === undefined || credential === undefined)
      ) {
        wrong(
          "InvalidAccessError",
          'Both username and credential are required when the URL scheme is "turn" or "turns".'
        );
      }
    }
    return {
      credential: credential === undefined ? "" : `${credential}`,
      urls: names,
      username: username === undefined ? "" : `${username}`
    };
  });
}

function readConfiguration(value) {
  const given = dictionary(value, "parameter 1");
  const config = {
    bundlePolicy: "balanced",
    certificates: [],
    iceCandidatePoolSize: 0,
    iceServers: [],
    iceTransportPolicy: "all",
    rtcpMuxPolicy: "require"
  };
  for (const [name, values] of Object.entries(POLICIES)) {
    if (given[name] !== undefined) {
      config[name] = choice(given[name], values, name);
    }
  }
  if (given.iceCandidatePoolSize !== undefined) {
    const size = Math.trunc(Number(given.iceCandidatePoolSize));
    config.iceCandidatePoolSize =
      size >= 0 && size <= 255
        ? size
        : refuse(
            "Failed to read 'iceCandidatePoolSize': Value is outside the range [0, 255]."
          );
  }
  if (given.iceServers !== undefined) {
    config.iceServers = readServers(given.iceServers);
  }
  if (given.certificates !== undefined) {
    config.certificates = [...given.certificates];
    for (const certificate of config.certificates) {
      const state = states.get(certificate);
      if (state?.kind !== "certificate") {
        refuse("Failed to convert value to 'RTCCertificate'.");
      }
      if (state.expires <= Date.now()) {
        wrong("InvalidAccessError", "Expired certificate(s).");
      }
    }
  }
  return config;
}

// ---- Transports

class RTCIceTransport extends Hidden {
  get role() {
    const { pc } = own(this, "ice transport");
    return pc.transport.ice.remote
      ? pc.transport.ice.controlling
        ? "controlling"
        : "controlled"
      : null;
  }
  get component() {
    return own(this, "ice transport") && "rtp";
  }
  getLocalCandidates() {
    const { pc } = own(this, "ice transport");
    return pc.transport.ice.locals.map((each) => webCandidate(pc, each));
  }
  getRemoteCandidates() {
    const { pc } = own(this, "ice transport");
    return pc.transport.ice.remotes.map((each) => remoteCandidate(pc, each));
  }
  getSelectedCandidatePair() {
    const { pc } = own(this, "ice transport");
    const { selected } = pc.transport.ice;
    return selected
      ? {
          local: webCandidate(pc, selected.local),
          remote: remoteCandidate(pc, selected.remote)
        }
      : null;
  }
  getLocalParameters() {
    const { local } = own(this, "ice transport").pc.transport.ice;
    return local ? { password: local.pwd, usernameFragment: local.ufrag } : null;
  }
  getRemoteParameters() {
    const { remote } = own(this, "ice transport").pc.transport.ice;
    return remote ? { password: remote.pwd, usernameFragment: remote.ufrag } : null;
  }
}
readable(RTCIceTransport, "ice transport", "state", "gatheringState");
handlers(
  RTCIceTransport,
  "gatheringstatechange",
  "selectedcandidatepairchange",
  "statechange"
);

const remoteCandidate = (pc, { address, port, priority, type }) =>
  new RTCIceCandidate({
    candidate: `candidate:1 1 udp ${priority} ${address} ${port} typ ${type}`,
    sdpMLineIndex: 0,
    sdpMid: pc.lines[0]?.mid ?? "0",
    usernameFragment: pc.transport.ice.remote.ufrag
  });

class RTCDtlsTransport extends Hidden {
  get iceTransport() {
    return own(this, "dtls transport").pc.ice.self;
  }
  getRemoteCertificates() {
    const { remoteCertificate } = own(this, "dtls transport").pc.transport;
    return remoteCertificate ? [remoteCertificate.slice().buffer] : [];
  }
}
readable(RTCDtlsTransport, "dtls transport", "state");
handlers(RTCDtlsTransport, "error", "statechange");

class RTCSctpTransport extends Hidden {
  get transport() {
    return own(this, "sctp transport").pc.dtls.self;
  }
}
readable(RTCSctpTransport, "sctp transport", "state", "maxMessageSize", "maxChannels");
handlers(RTCSctpTransport, "statechange");

// ---- The connection

const description = (pc, name) => {
  const record = pc[name];
  if (!record) {
    return null;
  }
  const local = name.endsWith("Local");
  const { ice } = pc.transport ?? {};
  const sdp =
    local && ice && record.sdp.includes(`a=ice-ufrag:${ice.local?.ufrag}\r\n`)
      ? withCandidates(record.sdp, ice.locals)
      : record.sdp;
  return new RTCSessionDescription({ sdp, type: record.type });
};

const checkOpen = (pc, method) => {
  if (pc.closed) {
    wrong(
      "InvalidStateError",
      `Failed to execute '${method}' on 'RTCPeerConnection': The RTCPeerConnection's signalingState is 'closed'.`
    );
  }
  return pc;
};

/** Calls the functions that old programs give in place of the promise. */
const legacy = (promise, succeeded, failedWith) =>
  typeof succeeded === "function"
    ? (promise.then(succeeded, failedWith), Promise.resolve())
    : promise;

class RTCPeerConnection extends EventTarget {
  constructor(configuration) {
    super();
    const config = readConfiguration(configuration);
    const certificate = config.certificates[0] ?? newCertificate(0, 30 * DAY);
    states.set(this, {
      kind: "peer connection",
      asked: false,
      canTrickleIceCandidates: null,
      certificate: own(certificate, "certificate"),
      channels: [],
      closed: false,
      cname: randomText(16),
      config,
      connectionState: "new",
      ended: 0,
      iceConnectionState: "new",
      iceGatheringState: "new",
      last: {},
      lines: [],
      opened: 0,
      operations: Promise.resolve(),
      running: 0,
      self: this,
      session: String(word(randomBytes(4), 0)) + String(word(randomBytes(4), 0)),
      signalingState: "stable",
      streams: new Map(),
      transceivers: [],
      version: 1
    });
  }
  static generateCertificate(algorithm) {
    return attempt(() => {
      const { expires, modulusLength, name, namedCurve, publicExponent } =
        typeof algorithm === "string"
          ? { name: algorithm }
          : dictionary(algorithm, "parameter 1");
      if (name === undefined) {
        refuse("Algorithm: name: Missing or not a string");
      }
      const life =
        expires === undefined ? 30 * DAY : Math.min(365 * DAY, Number(expires));
      if (!(life >= 0)) {
        refuse("The expiration is not a number of milliseconds.");
      }
      const upper = `${name}`.toUpperCase();
      if (upper === "ECDSA" && namedCurve === "P-256") {
        return newCertificate(0, life);
      }
      if (
        upper === "RSASSA-PKCS1-V1_5" &&
        [2048, 3072, 4096].includes(modulusLength) &&
        same([...(publicExponent ?? [])], [1, 0, 1])
      ) {
        return newCertificate(modulusLength, life);
      }
      return wrong(
        "NotSupportedError",
        "Failed to execute 'generateCertificate' on 'RTCPeerConnection': The 1st argument provided is an AlgorithmIdentifier with a supported algorithm name, but the parameters are not supported."
      );
    });
  }

  get localDescription() {
    const pc = own(this, "peer connection");
    return description(pc, pc.pendingLocal ? "pendingLocal" : "currentLocal");
  }
  get currentLocalDescription() {
    return description(own(this, "peer connection"), "currentLocal");
  }
  get pendingLocalDescription() {
    return description(own(this, "peer connection"), "pendingLocal");
  }
  get remoteDescription() {
    const pc = own(this, "peer connection");
    return description(pc, pc.pendingRemote ? "pendingRemote" : "currentRemote");
  }
  get currentRemoteDescription() {
    return description(own(this, "peer connection"), "currentRemote");
  }
  get pendingRemoteDescription() {
    return description(own(this, "peer connection"), "pendingRemote");
  }
  get sctp() {
    return own(this, "peer connection").sctp?.self ?? null;
  }

  createOffer(...args) {
    const [succeeded, failedWith, more] = args;
    const old = typeof succeeded === "function";
    return legacy(
      attempt(() => {
        const pc = checkOpen(own(this, "peer connection"), "createOffer");
        const options = dictionary(old ? more : succeeded, "parameter 1");
        return chained(pc, () => {
          const offer = makeOffer(pc, options);
          pc.last.offer.fresh = true;
          return offer;
        });
      }),
      succeeded,
      failedWith
    );
  }
  createAnswer(...args) {
    return legacy(
      attempt(() => {
        const pc = checkOpen(own(this, "peer connection"), "createAnswer");
        return chained(pc, () => {
          if (
            !pc.pendingRemote ||
            !["have-remote-offer", "have-local-pranswer"].includes(pc.signalingState)
          ) {
            wrong(
              "InvalidStateError",
              "Failed to execute 'createAnswer' on 'RTCPeerConnection': PeerConnection cannot create an answer in a state other than have-remote-offer or have-local-pranswer."
            );
          }
          const answer = makeAnswer(pc);
          pc.last.answer.fresh = true;
          return answer;
        });
      }),
      ...args
    );
  }
  setLocalDescription(value, ...args) {
    return legacy(
      attempt(() => {
        const pc = checkOpen(own(this, "peer connection"), "setLocalDescription");
        const { sdp = "", type } = dictionary(value, "parameter 1");
        const known =
          type === undefined || type === null
            ? undefined
            : choice(type, Object.keys(LOCAL), "RTCSdpType");
        return chained(pc, () =>
          apply(pc, "Local", {
            sdp,
            type:
              known ??
              (["stable", "have-local-offer", "have-remote-pranswer"].includes(
                pc.signalingState
              )
                ? "offer"
                : "answer")
          })
        );
      }),
      ...args
    );
  }
  setRemoteDescription(value, ...args) {
    return legacy(
      attempt(() => {
        const pc = checkOpen(own(this, "peer connection"), "setRemoteDescription");
        const { sdp = "", type } = dictionary(value, "parameter 1");
        if (type === undefined || type === null) {
          refuse(
            "Failed to execute 'setRemoteDescription' on 'RTCPeerConnection': Failed to read the 'type' property from 'RTCSessionDescriptionInit': Required member is undefined."
          );
        }
        const known = choice(type, Object.keys(REMOTE), "RTCSdpType");
        return chained(pc, () => {
          const done = apply(pc, "Remote", { sdp, type: known });
          const { sections } = (pc.pendingRemote ?? pc.currentRemote)?.parsed ?? {};
          if (sections) {
            pc.canTrickleIceCandidates = sections.some(({ trickle }) => trickle);
          }
          return done;
        });
      }),
      ...args
    );
  }
  addIceCandidate(value, ...args) {
    return legacy(
      attempt(() => {
        const pc = checkOpen(own(this, "peer connection"), "addIceCandidate");
        const given = dictionary(value, "parameter 1");
        const {
          candidate = "",
          sdpMid = null,
          sdpMLineIndex = null,
          usernameFragment
        } = given;
        if (candidate !== "" && sdpMid === null && sdpMLineIndex === null) {
          refuse(
            "Failed to execute 'addIceCandidate' on 'RTCPeerConnection': Candidate missing values for both sdpMid and sdpMLineIndex"
          );
        }
        return chained(pc, () => {
          const { parsed } = pc.pendingRemote ?? pc.currentRemote ?? {};
          if (!parsed) {
            wrong(
              "InvalidStateError",
              "Failed to execute 'addIceCandidate' on 'RTCPeerConnection': The remote description was null"
            );
          }
          if (`${candidate}` === "") {
            return;
          }
          const known =
            sdpMid !== null
              ? parsed.sections.some(({ mid }) => mid === `${sdpMid}`)
              : sdpMLineIndex < parsed.sections.length;
          if (!known) {
            wrong("OperationError", "Error processing ICE candidate");
          }
          const suffix =
            usernameFragment && !/ ufrag /.test(candidate)
              ? ` ufrag ${usernameFragment}`
              : "";
          addCandidate(pc, `${candidate}${suffix}`);
          run(pc);
        });
      }),
      ...args
    );
  }
  restartIce() {
    const pc = own(this, "peer connection");
    if (!pc.closed && pc.credentials) {
      pc.restart = true;
      renegotiate(pc);
    }
  }
  getConfiguration() {
    const { config } = own(this, "peer connection");
    return {
      ...config,
      certificates: [...config.certificates],
      iceServers: config.iceServers.map((server) => ({
        ...server,
        urls: [...server.urls]
      }))
    };
  }
  setConfiguration(value) {
    const pc = checkOpen(own(this, "peer connection"), "setConfiguration");
    const config = readConfiguration(value);
    const changed = (what) =>
      wrong(
        "InvalidModificationError",
        `Failed to execute 'setConfiguration' on 'RTCPeerConnection': Attempted to modify the PeerConnection's configuration in an unsupported way: ${what}.`
      );
    const { certificates } = config;
    if (certificates.length) {
      if (
        certificates.length !== pc.config.certificates.length ||
        certificates.some((each, i) => each !== pc.config.certificates[i])
      ) {
        changed("certificates");
      }
    }
    if (config.bundlePolicy !== pc.config.bundlePolicy) {
      changed("bundlePolicy");
    }
    if (
      config.iceCandidatePoolSize !== pc.config.iceCandidatePoolSize &&
      pc.transport
    ) {
      changed("iceCandidatePoolSize");
    }
    pc.config = { ...config, certificates: pc.config.certificates };
  }

  addTrack(track, ...streams) {
    const pc = checkOpen(own(this, "peer connection"), "addTrack");
    if (!(track instanceof MediaStreamTrack)) {
      refuse(
        "Failed to execute 'addTrack' on 'RTCPeerConnection': parameter 1 is not of type 'MediaStreamTrack'."
      );
    }
    if (!streams.every((stream) => stream instanceof MediaStream)) {
      refuse(
        "Failed to execute 'addTrack' on 'RTCPeerConnection': The value is not of type 'MediaStream'."
      );
    }
    if (
      pc.transceivers.some(({ sender, stopped }) => sender.track === track && !stopped)
    ) {
      wrong(
        "InvalidAccessError",
        "Failed to execute 'addTrack' on 'RTCPeerConnection': A sender already exists for the track."
      );
    }
    const ids = [...new Set(streams.map(({ id }) => id))];
    let tr = pc.transceivers.find(
      ({ media, sender, stopped }) =>
        !sender.track && media === track.kind && !stopped && !sender.used
    );
    if (tr) {
      setTrack(tr.sender, track);
      tr.sender.streams = ids;
      tr.direction = directed(true, receives(tr.direction));
    } else {
      tr = newTransceiver(pc, track.kind, {
        direction: "sendrecv",
        streams: ids,
        track
      });
      tr.byTrack = true;
    }
    tr.sender.used = true;
    renegotiate(pc);
    return tr.sender.self;
  }
  removeTrack(sender) {
    const pc = checkOpen(own(this, "peer connection"), "removeTrack");
    const state = states.get(sender);
    if (state?.kind !== "sender") {
      refuse(
        "Failed to execute 'removeTrack' on 'RTCPeerConnection': parameter 1 is not of type 'RTCRtpSender'."
      );
    }
    if (state.pc !== pc) {
      wrong(
        "InvalidAccessError",
        "Failed to execute 'removeTrack' on 'RTCPeerConnection': The sender was not created by this peer connection."
      );
    }
    const { transceiver } = state;
    if (!state.track || transceiver.stopped) {
      return;
    }
    setTrack(state, null);
    transceiver.direction = directed(false, receives(transceiver.direction));
    renegotiate(pc);
  }
  addTransceiver(value, options) {
    const pc = checkOpen(own(this, "peer connection"), "addTransceiver");
    const failedTo = "Failed to execute 'addTransceiver' on 'RTCPeerConnection': ";
    const track = value instanceof MediaStreamTrack ? value : null;
    const kind = track ? track.kind : `${value}`;
    if (kind !== "audio" && kind !== "video") {
      refuse(
        `${failedTo}The argument provided as parameter 1 is not a valid MediaStreamTrack kind ('audio' or 'video').`
      );
    }
    const given = dictionary(options, "parameter 2");
    const direction =
      given.direction === undefined
        ? "sendrecv"
        : choice(given.direction, DIRECTIONS, "RTCRtpTransceiverDirection");
    let encodings = [...(given.sendEncodings ?? [])].map((each) =>
      readEncoding(each, kind)
    );
    if (encodings.length > 1 && !encodings.every(({ rid }) => rid !== undefined)) {
      refuse(`${failedTo}Missing RID value.`);
    }
    if (kind === "audio") {
      encodings = encodings.slice(0, 1);
    }
    const streams = [...(given.streams ?? [])].map((stream) =>
      stream instanceof MediaStream
        ? stream.id
        : refuse(`${failedTo}The value is not a MediaStream.`)
    );
    const tr = newTransceiver(pc, kind, {
      direction,
      encodings: encodings.length ? encodings : undefined,
      streams: [...new Set(streams)],
      track
    });
    renegotiate(pc);
    return tr.self;
  }
  getSenders() {
    return alive(own(this, "peer connection")).map(({ sender }) => sender.self);
  }
  getReceivers() {
    return alive(own(this, "peer connection")).map(({ receiver }) => receiver.self);
  }
  getTransceivers() {
    return own(this, "peer connection").transceivers.map(({ self }) => self);
  }
  createDataChannel(label, options) {
    if (!arguments.length) {
      refuse(
        "Failed to execute 'createDataChannel' on 'RTCPeerConnection': 1 argument required, but only 0 present."
      );
    }
    const pc = own(this, "peer connection");
    const given = readChannel(`${label}`, options);
    checkOpen(pc, "createDataChannel");
    if (given.negotiated && pc.channels.some(({ id }) => id === given.id)) {
      wrong("OperationError", "RTCDataChannel creation failed: the id is in use.");
    }
    const first = !pc.channels.length;
    const channel = newChannel(pc, given);
    pc.opened++;
    if (pc.transport?.sctp.state === "open") {
      announce(channel);
      hurry(pc);
    } else if (first) {
      renegotiate(pc);
    }
    return channel.self;
  }
  getStats(selector = null, ...args) {
    const old = typeof selector === "function";
    return legacy(
      attempt(() => {
        const pc = own(this, "peer connection");
        if (old || selector === null) {
          return makeReport(pc);
        }
        if (!(selector instanceof MediaStreamTrack)) {
          refuse(
            "Failed to execute 'getStats' on 'RTCPeerConnection': parameter 1 is not of type 'MediaStreamTrack'."
          );
        }
        const senders = pc.transceivers.filter(
          ({ sender }) => sender.track === selector
        );
        const receivers = pc.transceivers.filter(
          ({ receiver }) => receiver.track === selector
        );
        if (senders.length + receivers.length !== 1) {
          wrong(
            "InvalidAccessError",
            "There is no single sender or receiver for the track."
          );
        }
        return makeReport(pc, {
          receiver: receivers[0]?.receiver,
          sender: senders[0]?.sender
        });
      }),
      ...(old ? [selector, ...args] : [])
    );
  }
  close() {
    const pc = own(this, "peer connection");
    if (pc.closed) {
      return;
    }
    pc.closed = true;
    clearTimeout(pc.timer);
    pc.transport?.close();
    pc.signalingState = "closed";
    pc.iceConnectionState = "closed";
    pc.connectionState = "closed";
    for (const tr of pc.transceivers) {
      tr.stopped = true;
      tr.currentDirection = "stopped";
      quietTransceiver(tr);
    }
    pc.channels.forEach((channel) => {
      channel.readyState = "closed";
    });
    if (pc.sctp && pc.sctp.state !== "closed") {
      task(() => dispatch(pc.sctp.self, new Event("statechange")));
    }
    for (const name of ["ice", "dtls", "sctp"]) {
      if (pc[name]) {
        pc[name].state = "closed";
      }
    }
  }
}
const alive = ({ transceivers }) => transceivers.filter(({ stopped }) => !stopped);
readable(
  RTCPeerConnection,
  "peer connection",
  "signalingState",
  "iceGatheringState",
  "iceConnectionState",
  "connectionState",
  "canTrickleIceCandidates"
);
handlers(
  RTCPeerConnection,
  "connectionstatechange",
  "datachannel",
  "icecandidate",
  "icecandidateerror",
  "iceconnectionstatechange",
  "icegatheringstatechange",
  "negotiationneeded",
  "signalingstatechange",
  "track"
);

return web({
  RTCPeerConnection,
  RTCCertificate,
  RTCDataChannel,
  RTCDTMFSender,
  RTCDtlsTransport,
  RTCIceTransport,
  RTCRtpReceiver,
  RTCRtpScriptTransform,
  RTCRtpSender,
  RTCRtpTransceiver,
  RTCSctpTransport,
  RTCStatsReport
});
