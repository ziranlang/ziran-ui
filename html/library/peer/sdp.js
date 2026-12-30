// Session descriptions, RFC 8866 and RFC 8829: the text that two peers exchange.
const NEW_LINE = "\r\n";

/** What this engine can send and receive. */
const CODECS = {
  audio: [
    {
      channels: 2,
      clockRate: 48000,
      feedback: [],
      mimeType: "audio/opus",
      payloadType: 111,
      sdpFmtpLine: "minptime=10;useinbandfec=1"
    },
    {
      channels: 1,
      clockRate: 48000,
      feedback: [],
      mimeType: "audio/telephone-event",
      payloadType: 110
    }
  ],
  video: [
    {
      clockRate: 90000,
      feedback: ["ccm fir", "nack", "nack pli"],
      mimeType: "video/VP8",
      payloadType: 96
    },
    {
      clockRate: 90000,
      feedback: [],
      mimeType: "video/rtx",
      payloadType: 97,
      sdpFmtpLine: "apt=96"
    }
  ]
};

const codecName = ({ mimeType }) => mimeType.split("/")[1].toLowerCase();
const DIRECTIONS = ["sendrecv", "sendonly", "recvonly", "inactive"];
const sends = (direction) => direction === "sendrecv" || direction === "sendonly";
const receives = (direction) => direction === "sendrecv" || direction === "recvonly";
const directed = (send, receive) =>
  send ? (receive ? "sendrecv" : "sendonly") : receive ? "recvonly" : "inactive";
const reversed = (direction) => directed(receives(direction), sends(direction));

function readCodecs(section) {
  const codecs = [];
  for (const type of section.formats) {
    const [, name, clockRate, channels] =
      /^([^/\s]+)\/(\d+)(?:\/(\d+))?/.exec(section.maps.get(type) ?? "") ?? [];
    if (name) {
      const codec = {
        clockRate: Number(clockRate),
        mimeType: `${section.kind}/${name}`,
        payloadType: Number(type)
      };
      if (section.kind === "audio") {
        codec.channels = Number(channels ?? 1);
      }
      const line = section.parameters.get(type);
      if (line) {
        codec.sdpFmtpLine = line;
      }
      codec.feedback = section.feedback
        .filter(([format]) => format === type || format === "*")
        .map(([, value]) => value);
      codecs.push(codec);
    }
  }
  return codecs;
}

/** Reads TEXT. Throws the number and text of a line that is wrong. */
function readDescription(text) {
  const lines = text.split(/\r\n|\n/);
  if (lines.at(-1) === "") {
    lines.pop();
  }
  const wrongLine = (i, why = "Invalid line") => {
    const error = new DOMException(
      `Failed to parse SessionDescription. ${lines[i] ?? ""} ${why}.`,
      "OperationError"
    );
    error.line = i + 1;
    throw error;
  };
  if (lines[0] !== "v=0") {
    wrongLine(0, "Expect line: v=");
  }
  const session = {
    attributes: new Map(),
    bundle: [],
    fingerprints: [],
    sections: [],
    streams: []
  };
  let section;
  lines.forEach((line, i) => {
    if (!/^[a-z]=/.test(line)) {
      wrongLine(i);
    }
    const value = line.slice(2);
    if (line[0] === "m") {
      const [kind, port, protocol, ...formats] = value.split(" ");
      if (!formats.length || !/^\d+(\/\d+)?$/.test(port)) {
        wrongLine(i);
      }
      section = {
        candidates: [],
        direction: undefined,
        extensions: new Map(),
        feedback: [],
        fingerprints: [],
        formats,
        kind,
        maps: new Map(),
        messages: [],
        parameters: new Map(),
        port: parseInt(port, 10),
        protocol,
        repairs: new Map(),
        rids: [],
        sources: []
      };
      session.sections.push(section);
      return;
    }
    if (line[0] !== "a") {
      return;
    }
    const at = value.indexOf(":");
    const name = at < 0 ? value : value.slice(0, at);
    const rest = at < 0 ? "" : value.slice(at + 1);
    const holder = section ?? session;
    const [first, ...others] = rest.split(" ");
    const more = others.join(" ");
    switch (name) {
      case "group":
        if (first === "BUNDLE") {
          session.bundle = others;
        }
        break;
      case "ice-ufrag":
        holder.ufrag = rest;
        break;
      case "ice-pwd":
        holder.pwd = rest;
        break;
      case "ice-lite":
        session.lite = true;
        break;
      case "ice-options":
        holder.trickle = rest.split(" ").includes("trickle");
        break;
      case "fingerprint":
        holder.fingerprints.push({
          algorithm: first.toLowerCase(),
          value: more.toLowerCase()
        });
        break;
      case "setup":
        holder.setup = rest;
        break;
      case "sendrecv":
      case "sendonly":
      case "recvonly":
      case "inactive":
        holder.direction = name;
        break;
      default:
        if (!section) {
          break;
        }
        switch (name) {
          case "mid":
            section.mid = rest;
            break;
          case "candidate":
            section.candidates.push(value);
            break;
          case "end-of-candidates":
            section.complete = true;
            break;
          case "rtpmap":
            section.maps.set(first, more);
            break;
          case "fmtp":
            section.parameters.set(first, more);
            break;
          case "rtcp-fb":
            section.feedback.push([first, more]);
            break;
          case "rtcp-mux":
            section.mux = true;
            break;
          case "rtcp-rsize":
            section.reduced = true;
            break;
          case "extmap": {
            const [uri] = others;
            section.extensions.set(uri, parseInt(first, 10));
            break;
          }
          case "msid":
            section.messages.push([first, others[0]]);
            break;
          case "rid":
            section.rids.push({ direction: others[0], rid: first });
            break;
          case "simulcast":
            section.simulcast = rest;
            break;
          case "sctp-port":
            section.sctpPort = parseInt(rest, 10);
            break;
          case "max-message-size":
            section.maxMessageSize = parseInt(rest, 10);
            break;
          case "ssrc": {
            const source = parseInt(first, 10);
            if (!section.sources.includes(source)) {
              section.sources.push(source);
            }
            if (more.startsWith("msid:") && !section.messages.length) {
              section.messages.push(more.slice(5).split(" "));
            }
            break;
          }
          case "ssrc-group":
            if (first === "FID") {
              section.repairs.set(parseInt(others[1], 10), parseInt(others[0], 10));
            }
            break;
          default:
            break;
        }
    }
  });
  for (const each of session.sections) {
    each.direction ??= session.direction ?? "sendrecv";
    each.ufrag ??= session.ufrag;
    each.pwd ??= session.pwd;
    each.setup ??= session.setup;
    each.trickle ??= session.trickle;
    if (!each.fingerprints.length) {
      each.fingerprints = session.fingerprints;
    }
    each.codecs = readCodecs(each);
    each.rejected =
      each.port === 0 && !session.bundle.includes(each.mid) && each.kind !== "none";
  }
  return session;
}

function transportLines({ fingerprint, local, setup }) {
  return [
    `a=ice-ufrag:${local.ufrag}`,
    `a=ice-pwd:${local.pwd}`,
    "a=ice-options:trickle",
    `a=fingerprint:sha-256 ${fingerprint.toUpperCase()}`,
    `a=setup:${setup}`
  ];
}

function mediaLines(section) {
  const {
    cname,
    codecs,
    direction,
    encodings,
    extensions,
    kind,
    mid,
    streams,
    trackId
  } = section;
  const lines = [];
  for (const [uri, id] of extensions) {
    lines.push(`a=extmap:${id} ${uri}`);
  }
  lines.push(`a=${direction}`);
  const sending = sends(direction);
  const labels = streams.length ? streams : ["-"];
  if (sending) {
    labels.forEach((stream) => lines.push(`a=msid:${stream} ${trackId}`));
  }
  lines.push("a=rtcp-mux", "a=rtcp-rsize");
  for (const codec of codecs) {
    const { channels, clockRate, feedback, mimeType, payloadType, sdpFmtpLine } = codec;
    const name = mimeType.slice(mimeType.indexOf("/") + 1);
    lines.push(
      `a=rtpmap:${payloadType} ${name}/${clockRate}${channels > 1 ? `/${channels}` : ""}`,
      ...feedback.map((value) => `a=rtcp-fb:${payloadType} ${value}`)
    );
    if (sdpFmtpLine) {
      lines.push(`a=fmtp:${payloadType} ${sdpFmtpLine}`);
    }
  }
  if (sending) {
    const rids = encodings.map(({ settings: { rid } }) => rid);
    if (rids.length > 1 || section.askedRids) {
      rids.forEach((rid) => lines.push(`a=rid:${rid} send`));
      lines.push(`a=simulcast:send ${rids.join(";")}`);
    } else {
      const repairs =
        kind === "video" && codecs.some((codec) => codecName(codec) === "rtx");
      for (const { repair, source } of encodings) {
        if (repairs) {
          lines.push(`a=ssrc-group:FID ${source} ${repair}`);
        }
        for (const each of repairs ? [source, repair] : [source]) {
          lines.push(
            `a=ssrc:${each} cname:${cname}`,
            `a=ssrc:${each} msid:${labels[0]} ${trackId}`
          );
        }
      }
    }
  } else if (section.offeredRids?.length) {
    lines.push(
      ...section.offeredRids.map((rid) => `a=rid:${rid} recv`),
      `a=simulcast:recv ${section.offeredRids.join(";")}`
    );
  }
  void mid;
  return lines;
}

/** Writes the description of SESSION. The addresses are added later, by withCandidates. */
function writeDescription({ id, sections, setup, transport, version }) {
  const bundled = sections.filter(({ rejected }) => !rejected);
  const streams = new Set(
    bundled.flatMap(({ direction, streams: ids = [] }) => (sends(direction) ? ids : []))
  );
  const lines = ["v=0", `o=- ${id} ${version} IN IP4 127.0.0.1`, "s=-", "t=0 0"];
  if (bundled.length) {
    lines.push(`a=group:BUNDLE ${bundled.map(({ mid }) => mid).join(" ")}`);
  }
  lines.push(
    "a=extmap-allow-mixed",
    `a=msid-semantic: WMS${[...streams].map((name) => ` ${name}`).join("")}`
  );
  for (const section of sections) {
    const { codecs = [], kind, mid, protocol, rejected } = section;
    const formats =
      kind === "application"
        ? "webrtc-datachannel"
        : codecs.map(({ payloadType }) => payloadType).join(" ") ||
          section.formats?.join(" ") ||
          "0";
    lines.push(
      `m=${kind} ${rejected ? 0 : 9} ${protocol} ${formats}`,
      "c=IN IP4 0.0.0.0"
    );
    if (kind !== "application") {
      lines.push("a=rtcp:9 IN IP4 0.0.0.0");
    }
    if (rejected) {
      lines.push(`a=mid:${mid}`, "a=inactive");
      continue;
    }
    lines.push(...transportLines({ ...transport, setup }), `a=mid:${mid}`);
    if (kind === "application") {
      lines.push("a=sctp-port:5000", "a=max-message-size:262144");
    } else {
      lines.push(...mediaLines(section));
    }
  }
  return lines.join(NEW_LINE) + NEW_LINE;
}

/** TEXT with the addresses that are known by now in its first section with a transport. */
function withCandidates(text, candidates, complete) {
  const lines = text.split(NEW_LINE);
  const place = lines.findIndex((line) => line.startsWith("a=ice-ufrag:"));
  if (place < 0 || (!candidates.length && !complete)) {
    return text;
  }
  lines.splice(place, 0, ...candidates.map((candidate) => `a=${candidate.text}`));
  return lines.join(NEW_LINE);
}
