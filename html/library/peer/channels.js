// Data channels: RFC 8831, and RFC 8832 for how one is announced.
const PROTOCOL = { binary: 53, control: 50, emptyBinary: 57, emptyText: 56, text: 51 };
const OPEN = 3;
const OPENED = 2;
const MOST_MESSAGE = 262144;
const MOST_WAITING = 16 * 1024 * 1024;

const channelEvent = (channel, event) => task(() => dispatch(channel.self, event));

function newChannel(pc, given) {
  const state = {
    kind: "channel",
    binaryType: "arraybuffer",
    bufferedAmountLowThreshold: 0,
    counts: { bytesReceived: 0, bytesSent: 0, messagesReceived: 0, messagesSent: 0 },
    pc,
    readyState: "connecting",
    stat: newId("D"),
    waiting: 0,
    ...given
  };
  create(RTCDataChannel, state);
  pc.channels.push(state);
  return state;
}

function openChannel(channel) {
  if (channel.readyState === "connecting") {
    channel.readyState = "open";
    channelEvent(channel, new Event("open"));
  }
}

function closeChannel(channel) {
  if (channel.readyState !== "closed") {
    channel.readyState = "closed";
    channelEvent(channel, new Event("close"));
  }
  channel.pc.channels = channel.pc.channels.filter((each) => each !== channel);
}

/** Gives CHANNEL its number and tells the other side about it. */
function announce(channel) {
  const { pc } = channel;
  if (channel.id === null) {
    let id = pc.transport.client ? 0 : 1;
    while (pc.channels.some((other) => other.id === id)) {
      id += 2;
    }
    channel.id = id;
  }
  if (channel.negotiated) {
    openChannel(channel);
    return;
  }
  const { label, maxPacketLifeTime, maxRetransmits, ordered, priority, protocol } =
    channel;
  const name = encoder.encode(label);
  const inner = encoder.encode(protocol);
  const kind = maxRetransmits !== null ? 1 : maxPacketLifeTime !== null ? 2 : 0;
  pc.transport.sctp.post(
    channel.id,
    PROTOCOL.control,
    join(
      [OPEN, kind | (ordered ? 0 : 128)],
      shorts([128, 256, 512, 1024][PRIORITIES.indexOf(priority)]),
      words(maxRetransmits ?? maxPacketLifeTime ?? 0),
      shorts(name.length, inner.length),
      name,
      inner
    ),
    true
  );
  if (channel.readyState === "closing") {
    pc.transport.sctp.close(channel.id);
  } else {
    openChannel(channel);
  }
}

/** Takes the message DATA from the stream ID. */
function channelMessage(pc, id, protocol, data) {
  let channel = pc.channels.find((each) => each.id === id);
  if (protocol === PROTOCOL.control) {
    if (data[0] === OPEN && data.length >= 12 && !channel) {
      const kind = data[1] & 127;
      const limit = word(data, 4);
      const size = short(data, 8);
      channel = newChannel(pc, {
        id,
        label: decoder.decode(data.subarray(12, 12 + size)),
        maxPacketLifeTime: kind === 2 ? limit : null,
        maxRetransmits: kind === 1 ? limit : null,
        negotiated: false,
        ordered: data[1] < 128,
        priority: "low",
        protocol: decoder.decode(data.subarray(12 + size, 12 + size + short(data, 10)))
      });
      channel.readyState = "open";
      pc.transport.sctp.post(id, PROTOCOL.control, Uint8Array.of(OPENED), true);
      pc.opened++;
      task(() =>
        dispatch(
          pc.self,
          new RTCDataChannelEvent("datachannel", { channel: channel.self })
        )
      );
      channelEvent(channel, new Event("open"));
    }
    return;
  }
  if (!channel || channel.readyState === "closed") {
    return;
  }
  const text = protocol === PROTOCOL.text || protocol === PROTOCOL.emptyText;
  const empty = protocol === PROTOCOL.emptyText || protocol === PROTOCOL.emptyBinary;
  const bytes = empty ? new Uint8Array(0) : data;
  channel.counts.messagesReceived++;
  channel.counts.bytesReceived += bytes.length;
  task(() => {
    if (channel.readyState !== "closed") {
      const value = text
        ? decoder.decode(bytes)
        : channel.binaryType === "blob"
          ? new Blob([bytes])
          : bytes.slice().buffer;
      dispatch(channel.self, new MessageEvent("message", { data: value }));
    }
  });
}

/** The other side or this one has ended the stream ID. */
function streamEnded(pc, id, side) {
  const channel = pc.channels.find((each) => each.id === id);
  if (!channel) {
    return;
  }
  channel[side] = true;
  if (side === "incoming" && !channel.outgoing) {
    if (channel.readyState === "open") {
      channel.readyState = "closing";
      channelEvent(channel, new Event("closing"));
    }
    pc.transport.sctp.close(id);
  }
  if (channel.incoming && channel.outgoing) {
    pc.ended++;
    closeChannel(channel);
  }
}

/** Says when a channel has sent most of what waited. */
function watchChannels(pc) {
  const { sctp } = pc.transport;
  for (const channel of pc.channels) {
    if (channel.waiting) {
      let left = 0;
      for (const { at, data, stream } of sctp.waiting) {
        left += stream === channel.id ? data.length - at : 0;
      }
      const threshold = channel.bufferedAmountLowThreshold;
      const low = channel.waiting > threshold && left <= threshold;
      channel.waiting = left;
      if (low) {
        channelEvent(channel, new Event("bufferedamountlow"));
      }
    }
  }
}

function post(channel, text, bytes) {
  const { id, maxPacketLifeTime, maxRetransmits, ordered, pc } = channel;
  const empty = !bytes.length;
  if (bytes.length > MOST_MESSAGE) {
    refuse("Failed to execute 'send' on 'RTCDataChannel': The message is too long.");
  }
  if (channel.waiting + bytes.length > MOST_WAITING) {
    wrong(
      "OperationError",
      "Failed to execute 'send' on 'RTCDataChannel': RTCDataChannel send queue is full"
    );
  }
  channel.waiting += bytes.length;
  channel.counts.messagesSent++;
  channel.counts.bytesSent += bytes.length;
  const limit = {};
  if (maxRetransmits !== null) {
    limit.tries = maxRetransmits;
  }
  if (maxPacketLifeTime !== null) {
    limit.until = performance.now() + maxPacketLifeTime;
  }
  pc.transport.sctp.post(
    id,
    text
      ? empty
        ? PROTOCOL.emptyText
        : PROTOCOL.text
      : empty
        ? PROTOCOL.emptyBinary
        : PROTOCOL.binary,
    empty ? new Uint8Array(1) : bytes,
    ordered,
    limit
  );
  hurry(pc);
}

class RTCDataChannel extends Hidden {
  get bufferedAmount() {
    return own(this, "channel").waiting;
  }
  get bufferedAmountLowThreshold() {
    return own(this, "channel").bufferedAmountLowThreshold;
  }
  set bufferedAmountLowThreshold(value) {
    own(this, "channel").bufferedAmountLowThreshold = Number(value) >>> 0;
  }
  get binaryType() {
    return own(this, "channel").binaryType;
  }
  set binaryType(value) {
    const state = own(this, "channel");
    if (value === "blob" || value === "arraybuffer") {
      state.binaryType = value;
    }
  }
  send(data) {
    const state = own(this, "channel");
    if (!arguments.length) {
      refuse(
        "Failed to execute 'send' on 'RTCDataChannel': 1 argument required, but only 0 present."
      );
    }
    if (state.readyState !== "open") {
      wrong(
        "InvalidStateError",
        "Failed to execute 'send' on 'RTCDataChannel': RTCDataChannel.readyState is not 'open'"
      );
    }
    if (data instanceof Blob) {
      // What is sent after it has to stay behind it.
      state.behind = (state.behind ?? Promise.resolve())
        .then(() => data.arrayBuffer())
        .then((buffer) => post(state, false, new Uint8Array(buffer)))
        .catch(() => {});
      return;
    }
    const text = !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data);
    const bytes = text
      ? encoder.encode(`${data}`)
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice()
        : new Uint8Array(data).slice();
    if (state.behind) {
      state.behind = state.behind.then(() => post(state, text, bytes)).catch(() => {});
    } else {
      post(state, text, bytes);
    }
  }
  close() {
    const state = own(this, "channel");
    if (state.readyState === "closing" || state.readyState === "closed") {
      return;
    }
    const connected = state.readyState === "open";
    state.readyState = "closing";
    if (connected) {
      state.pc.transport.sctp.close(state.id);
      hurry(state.pc);
    } else {
      task(() => closeChannel(state));
    }
  }
}
readable(
  RTCDataChannel,
  "channel",
  "id",
  "label",
  "maxPacketLifeTime",
  "maxRetransmits",
  "negotiated",
  "ordered",
  "protocol",
  "readyState"
);
handlers(
  RTCDataChannel,
  "bufferedamountlow",
  "close",
  "closing",
  "error",
  "message",
  "open"
);

/** Reads the arguments of createDataChannel. */
function readChannel(label, options) {
  const given = dictionary(options, "parameter 2");
  const small = (name) => {
    if (given[name] === undefined || given[name] === null) {
      return null;
    }
    const number = Math.trunc(Number(given[name]));
    return number >= 0 && number <= 65535
      ? number
      : refuse(
          `The value '${given[name]}' of ${name} is outside the range [0, 65535].`
        );
  };
  const id = small("id");
  const maxPacketLifeTime = small("maxPacketLifeTime");
  const maxRetransmits = small("maxRetransmits");
  const negotiated = Boolean(given.negotiated);
  const ordered = given.ordered === undefined ? true : Boolean(given.ordered);
  const protocol = given.protocol === undefined ? "" : `${given.protocol}`;
  const priority =
    given.priority === undefined
      ? "low"
      : choice(given.priority, PRIORITIES, "RTCPriorityType");
  if (encoder.encode(label).length > 65535 || encoder.encode(protocol).length > 65535) {
    refuse("RTCDataChannel names must be at most 65535 bytes long.");
  }
  if (maxPacketLifeTime !== null && maxRetransmits !== null) {
    refuse("RTCDataChannel cannot have both maxPacketLifeTime and maxRetransmits.");
  }
  if (negotiated && id === null) {
    refuse("id is required when negotiated is true");
  }
  if (negotiated && id > 65534) {
    refuse("RTCDataChannel id must be at most 65534.");
  }
  return {
    id: negotiated ? id : null,
    label,
    maxPacketLifeTime,
    maxRetransmits,
    negotiated,
    ordered,
    priority,
    protocol
  };
}
