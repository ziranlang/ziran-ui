// The classes of what a connection sends and receives.
const capabilities = (kind) => {
  if (kind !== "audio" && kind !== "video") {
    return null;
  }
  return {
    codecs: CODECS[kind].map(openCodec),
    headerExtensions: EXTENSIONS[kind].map((uri) => ({ direction: "sendrecv", uri }))
  };
};

function plainCodec({ channels, clockRate, mimeType, payloadType, sdpFmtpLine }) {
  const codec = {};
  if (payloadType !== undefined) {
    codec.payloadType = payloadType;
  }
  codec.mimeType = mimeType;
  codec.clockRate = clockRate;
  if (channels !== undefined) {
    codec.channels = channels;
  }
  if (sdpFmtpLine !== undefined) {
    codec.sdpFmtpLine = sdpFmtpLine;
  }
  return codec;
}
const openCodec = (codec) => {
  const { payloadType, ...rest } = plainCodec(codec);
  void payloadType;
  return rest;
};

const refuse = (message) => {
  throw new TypeError(message);
};
const wrong = (name, message) => {
  throw new DOMException(message, name);
};
const choice = (value, values, type) =>
  values.includes(`${value}`)
    ? `${value}`
    : refuse(
        `The provided value '${value}' is not a valid enum value of type ${type}.`
      );
const finite = (value, name) => {
  const number = Number(value);
  return Number.isFinite(number)
    ? number
    : refuse(
        `Failed to read the '${name}' property: The provided double value is non-finite.`
      );
};
const PRIORITIES = ["very-low", "low", "medium", "high"];

/** Reads the settings of one encoding. */
function readEncoding(value, kind) {
  const given = dictionary(value, "encoding");
  const result = { active: given.active === undefined ? true : Boolean(given.active) };
  if (given.rid !== undefined) {
    result.rid = `${given.rid}`;
    if (!/^[A-Za-z0-9_-]{1,255}$/.test(result.rid)) {
      refuse("Invalid RID value provided.");
    }
  }
  for (const name of ["maxBitrate", "maxFramerate", "scaleResolutionDownBy"]) {
    if (given[name] !== undefined && (kind === "video" || name === "maxBitrate")) {
      result[name] = finite(given[name], name);
    }
  }
  for (const name of ["priority", "networkPriority"]) {
    if (given[name] !== undefined) {
      result[name] = choice(given[name], PRIORITIES, "RTCPriorityType");
    }
  }
  if (given.scalabilityMode !== undefined) {
    result.scalabilityMode = `${given.scalabilityMode}`;
  }
  if (result.scaleResolutionDownBy < 1) {
    throw new RangeError("scaleResolutionDownBy must be >= 1.0");
  }
  if (result.maxFramerate < 0) {
    throw new RangeError("maxFramerate must be >= 0.0");
  }
  return result;
}

/** What getParameters has in common for both directions. */
const sharedParameters = (
  { codecs = [], extensions, reduced = false },
  cname = ""
) => ({
  codecs: codecs.map(plainCodec),
  headerExtensions: [...(extensions ?? [])].map(([uri, id]) => ({
    encrypted: false,
    id,
    uri
  })),
  rtcp: { cname, reducedSize: reduced }
});

class RTCRtpSender extends Hidden {
  static getCapabilities(kind) {
    return capabilities(`${kind}`);
  }
  get transport() {
    const { agreed, pc } = own(this, "sender");
    return agreed ? dtlsOf(pc) : null;
  }
  get dtmf() {
    const state = own(this, "sender");
    if (state.media.kind !== "audio") {
      return null;
    }
    state.dtmf ??= create(RTCDTMFSender, { kind: "tones", buffer: "", sender: state });
    return state.dtmf;
  }
  get transform() {
    return own(this, "sender").media.transform?.self ?? null;
  }
  set transform(value) {
    setTransform(own(this, "sender").media, value);
  }
  getParameters() {
    const state = own(this, "sender");
    const { agreed, media, pc } = state;
    const parameters = {
      transactionId: hex(randomBytes(16)),
      encodings: media.encodings.map(({ settings }) => ({ ...settings })),
      ...sharedParameters(agreed ?? {}, agreed ? pc.cname : "")
    };
    if (state.degradationPreference !== undefined) {
      parameters.degradationPreference = state.degradationPreference;
    }
    state.given = parameters.transactionId;
    state.givenCodecs = JSON.stringify(parameters.codecs);
    task(() => {
      if (state.given === parameters.transactionId) {
        state.late = true;
      }
    });
    state.late = false;
    return parameters;
  }
  setParameters(parameters) {
    return attempt(() => {
      const state = own(this, "sender");
      const { media } = state;
      const given = dictionary(parameters, "parameter 1");
      if (given.transactionId === undefined || given.encodings === undefined) {
        refuse(
          "Failed to execute 'setParameters' on 'RTCRtpSender': A required member is missing."
        );
      }
      if (state.transceiver.stopped) {
        wrong("InvalidStateError", "The transceiver is stopped.");
      }
      if (state.given === undefined) {
        wrong(
          "InvalidStateError",
          "getParameters() needs to be called before setParameters()."
        );
      }
      const encodings = [...given.encodings].map((each) =>
        readEncoding(each, media.kind)
      );
      if (
        `${given.transactionId}` !== state.given ||
        encodings.length !== media.encodings.length ||
        encodings.some(({ rid }, i) => rid !== media.encodings[i].settings.rid) ||
        JSON.stringify([...(given.codecs ?? [])]) !== state.givenCodecs
      ) {
        wrong(
          "InvalidModificationError",
          "Read-only field modified in setParameters()."
        );
      }
      if (given.degradationPreference !== undefined) {
        state.degradationPreference = choice(
          given.degradationPreference,
          ["maintain-framerate", "maintain-resolution", "balanced"],
          "RTCDegradationPreference"
        );
      }
      state.given = undefined;
      encodings.forEach((settings, i) => {
        media.encodings[i].settings = settings;
      });
    });
  }
  replaceTrack(track) {
    return attempt(() => {
      const state = own(this, "sender");
      if (track !== null && !(track instanceof MediaStreamTrack)) {
        refuse(
          "Failed to execute 'replaceTrack' on 'RTCRtpSender': parameter 1 is not of type 'MediaStreamTrack'."
        );
      }
      return chained(state.pc, () => {
        if (state.transceiver.stopped) {
          wrong("InvalidStateError", "The sender's transceiver is stopped.");
        }
        if (track && track.kind !== state.media.kind) {
          refuse("The new track has another kind.");
        }
        setTrack(state, track);
      });
    });
  }
  setStreams(...streams) {
    const state = own(this, "sender");
    if (state.pc.closed) {
      wrong("InvalidStateError", "The RTCPeerConnection's signalingState is 'closed'.");
    }
    if (!streams.every((stream) => stream instanceof MediaStream)) {
      refuse("The value is not of type 'MediaStream'.");
    }
    state.streams = [...new Set(streams.map(({ id }) => id))];
    renegotiate(state.pc);
  }
  getStats() {
    return attempt(() => {
      const state = own(this, "sender");
      return makeReport(state.pc, { sender: state });
    });
  }
}
readable(RTCRtpSender, "sender", "track");

const usable = ({ closed, transport }) => !closed && Boolean(transport);
const dtlsOf = (pc) => (pc.transport ? pc.dtls.self : null);

function setTrack(sender, track) {
  sender.track = track;
  sender.media.track = track;
  sender.media.place = undefined;
  sender.media.encodings.forEach((encoding) => {
    encoding.needsKey = true;
  });
}

function setTransform(media, value) {
  if (value === null || value === undefined) {
    media.transform = undefined;
  } else {
    const transform = states.get(value);
    if (transform?.kind !== "transform") {
      refuse("The value is not of type 'RTCRtpScriptTransform'.");
    }
    if (transform.media && transform.media !== media) {
      wrong("InvalidStateError", "The transform is already in use.");
    }
    transform.media = media;
    media.transform = transform;
  }
  media.encodings?.forEach((encoding) => {
    encoding.needsKey = true;
  });
}

class RTCRtpReceiver extends Hidden {
  static getCapabilities(kind) {
    return capabilities(`${kind}`);
  }
  get transport() {
    const { agreed, pc } = own(this, "receiver");
    return agreed ? dtlsOf(pc) : null;
  }
  get jitterBufferTarget() {
    return own(this, "receiver").media.jitterTarget;
  }
  set jitterBufferTarget(value) {
    const { media } = own(this, "receiver");
    const target =
      value === null || value === undefined ? null : finite(value, "target");
    if (target !== null && (target < 0 || target > 4000)) {
      throw new RangeError("jitterBufferTarget is out of expected range 0 to 4000 ms");
    }
    media.jitterTarget = target;
  }
  get transform() {
    return own(this, "receiver").media.transform?.self ?? null;
  }
  set transform(value) {
    setTransform(own(this, "receiver").media, value);
  }
  getParameters() {
    const { agreed } = own(this, "receiver");
    return sharedParameters(agreed ?? {});
  }
  getContributingSources() {
    return own(this, "receiver") && [];
  }
  getSynchronizationSources() {
    const { media } = own(this, "receiver");
    const now = performance.timeOrigin + performance.now();
    return [...media.incoming.values()]
      .filter(({ playing }) => playing && now - playing.timestamp < 10000)
      .map(({ heard, playing, source, sound }) => {
        const { audioLevel = heard, rtpTimestamp, timestamp } = playing;
        const entry = { rtpTimestamp, source, timestamp };
        if (sound) {
          entry.audioLevel = audioLevel;
        }
        return entry;
      })
      .reverse();
  }
  getStats() {
    return attempt(() => {
      const state = own(this, "receiver");
      return makeReport(state.pc, { receiver: state });
    });
  }
}
readable(RTCRtpReceiver, "receiver", "track");

class RTCRtpTransceiver extends class {
  constructor(secret) {
    if (secret !== SECRET) {
      throw new TypeError("Illegal constructor");
    }
  }
} {
  get sender() {
    return own(this, "transceiver").sender.self;
  }
  get receiver() {
    return own(this, "transceiver").receiver.self;
  }
  get direction() {
    const { direction, stopped } = own(this, "transceiver");
    return stopped ? "stopped" : direction;
  }
  set direction(value) {
    const state = own(this, "transceiver");
    const direction = `${value}`;
    if (![...DIRECTIONS, "stopped"].includes(direction)) {
      return;
    }
    if (state.stopped) {
      wrong("InvalidStateError", "The transceiver is stopped.");
    }
    if (direction === "stopped") {
      refuse("The direction cannot be set to 'stopped'.");
    }
    if (state.direction !== direction) {
      state.direction = direction;
      renegotiate(state.pc);
    }
  }
  stop() {
    const state = own(this, "transceiver");
    if (state.pc.closed) {
      wrong("InvalidStateError", "The RTCPeerConnection's signalingState is 'closed'.");
    }
    if (!state.stopped) {
      state.stopped = true;
      quietTransceiver(state);
      renegotiate(state.pc);
    }
  }
  setCodecPreferences(codecs) {
    const state = own(this, "transceiver");
    const known = CODECS[state.media].map((codec) => JSON.stringify(openCodec(codec)));
    const list = [...codecs].map((codec) => {
      const { channels, clockRate, mimeType, sdpFmtpLine } = dictionary(codec, "codec");
      if (mimeType === undefined || clockRate === undefined) {
        refuse("Failed to read a codec: Required member is undefined.");
      }
      return known.indexOf(
        JSON.stringify(
          openCodec({ channels, clockRate, mimeType: `${mimeType}`, sdpFmtpLine })
        )
      );
    });
    const names = list.map(
      (place) => CODECS[state.media][place] && codecName(CODECS[state.media][place])
    );
    if (
      names.includes(undefined) ||
      (names.length && names.every((name) => ["rtx", "telephone-event"].includes(name)))
    ) {
      wrong(
        "InvalidModificationError",
        "Failed to execute 'setCodecPreferences' on 'RTCRtpTransceiver': Invalid codec preferences."
      );
    }
    state.preferred = names.length ? [...new Set(names)] : undefined;
  }
}
readable(RTCRtpTransceiver, "transceiver", "mid", "currentDirection");

/** Ends what a transceiver sends and receives. */
function quietTransceiver({ receiver, sender }) {
  sender.media.configure(undefined);
  receiver.media.configure(undefined);
  if (receiver.track.readyState !== "ended") {
    peer("end", receiver.track);
    task(() => dispatch(receiver.track, new Event("ended")));
  }
}

/** Makes a transceiver with its sender, its receiver and the track of that. */
function newTransceiver(
  pc,
  kind,
  { direction, encodings, streams = [], track = null }
) {
  const media = new MediaReceiver(kind);
  let screen;
  let output;
  if (kind === "audio") {
    output = peer("sound track");
  } else {
    screen = document.createElement("canvas");
    screen.width = 0;
    output = peer("picture track", screen);
  }
  let brush;
  let context;
  const unmute = () => {
    if (output.muted && output.readyState === "live") {
      peer("muted", output, false);
      task(() => dispatch(output, new Event("unmute")));
    }
  };
  Object.assign(media, {
    arrived() {},
    feedback: (type, format, source, body) =>
      pc.transport?.sendControl(control(type, format, join(words(1, source), body))),
    play(samples) {
      unmute();
      peer("sound", output, samples);
    },
    show(width, height, pixels, about) {
      if (screen.width !== width || screen.height !== height) {
        screen.width = width;
        screen.height = height;
        peer("size", output, width, height);
      }
      context ??= screen.getContext("2d");
      brush = new ImageData(new Uint8ClampedArray(pixels.buffer), width, height);
      unmute();
      peer("arrival", output, about);
      context.putImageData(brush, 0, 0);
    }
  });
  const state = {
    kind: "transceiver",
    currentDirection: null,
    direction,
    media: kind,
    mid: null,
    pc,
    stopped: false
  };
  const out = new MediaSender(kind, encodings ?? [{ active: true }]);
  Object.assign(out, {
    budget: () => pc.transport?.budget ?? 300000,
    cname: pc.cname,
    send: (bytes) => pc.transport?.sendMedia(bytes)
  });
  state.sender = {
    kind: "sender",
    media: out,
    pc,
    streams,
    track: null,
    transceiver: state
  };
  state.receiver = {
    kind: "receiver",
    media,
    pc,
    streams: [],
    track: output,
    transceiver: state
  };
  create(RTCRtpSender, state.sender);
  create(RTCRtpReceiver, state.receiver);
  create(RTCRtpTransceiver, state);
  setTrack(state.sender, track);
  pc.transceivers.push(state);
  return state;
}

// ---- Tones

class RTCDTMFSender extends Hidden {
  get canInsertDTMF() {
    return canPlayTones(own(this, "tones"));
  }
  get toneBuffer() {
    return own(this, "tones").buffer;
  }
  insertDTMF(tones, duration = 100, interToneGap = 70) {
    const state = own(this, "tones");
    if (!arguments.length) {
      refuse(
        "Failed to execute 'insertDTMF' on 'RTCDTMFSender': 1 argument required, but only 0 present."
      );
    }
    if (!canPlayTones(state)) {
      wrong(
        "InvalidStateError",
        "The 'canInsertDTMF' attribute is false: this sender cannot send DTMF."
      );
    }
    const text = `${tones}`.toUpperCase();
    if (/[^0-9A-D#*,]/.test(text)) {
      wrong("InvalidCharacterError", `Illegal characters in the string '${text}'.`);
    }
    const length = Math.min(6000, Math.max(40, Number(duration) || 0));
    const { media } = state.sender;
    state.buffer = text;
    media.tones = Array.from(text, (tone, i) => ({
      duration: tone === "," ? 2000 : length,
      event: tone === "," ? undefined : TONES.indexOf(tone),
      onstart: () => {
        state.buffer = text.slice(i + 1);
        task(() => dispatch(this, new RTCDTMFToneChangeEvent("tonechange", { tone })));
      },
      space: Math.max(30, Number(interToneGap) || 0)
    }));
    if (text) {
      media.tones.push({
        duration: 0,
        onstart: () =>
          task(() =>
            dispatch(this, new RTCDTMFToneChangeEvent("tonechange", { tone: "" }))
          )
      });
    }
  }
}
handlers(RTCDTMFSender, "tonechange");

const canPlayTones = ({ sender: { media, pc, track, transceiver } }) =>
  !pc.closed &&
  pc.transport?.state === "connected" &&
  Boolean(media.agreed?.toneType) &&
  Boolean(track) &&
  !transceiver.stopped;

// ---- Transforms

class RTCRtpScriptTransform {
  constructor(worker, options, transfer) {
    if (!arguments.length || !(worker instanceof Worker)) {
      refuse(
        "Failed to construct 'RTCRtpScriptTransform': parameter 1 is not of type 'Worker'."
      );
    }
    const state = {
      kind: "transform",
      give(media, sound, data, metadata, time, type) {
        peer(
          "transform frame",
          worker,
          state.place,
          peer("frame", sound, data, metadata, time, type)
        );
      },
      options:
        options === undefined ? undefined : structuredClone(options, { transfer }),
      place: undefined,
      ready() {
        if (state.place === undefined) {
          state.place = peer("transform", worker, state.options, (action, value) => {
            const { media } = state;
            if (media?.transform !== state) {
              return;
            }
            if (action === "frame") {
              media.changed(value);
            } else if (action === "key") {
              media.encodings?.forEach((encoding) => {
                encoding.needsKey ||= !value || encoding.settings.rid === value;
              });
            } else {
              media.incoming?.forEach((stream) => stream.askKey(performance.now()));
            }
          });
        }
        return typeof state.place === "number";
      },
      self: this
    };
    states.set(this, state);
    // The worker hears of it as soon as its script runs, whether or not there are frames.
    const start = () => {
      state.ready();
      if (state.place === undefined) {
        setTimeout(start, 10);
      }
    };
    start();
  }
}
