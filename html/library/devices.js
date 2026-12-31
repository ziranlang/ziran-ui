// Gamepads, Web MIDI and push messages.
const refuse = (message) => {
  throw new TypeError(message);
};
const wrong = (name, message) => {
  throw new DOMException(message, name);
};
const illegal = () => refuse("Illegal constructor");

// ---- Gamepads

class Gamepad {
  constructor() {
    illegal();
  }
}
readable(
  Gamepad,
  "gamepad",
  "id",
  "index",
  "connected",
  "timestamp",
  "mapping",
  "axes",
  "buttons",
  "vibrationActuator"
);

class GamepadButton {
  constructor() {
    illegal();
  }
}
readable(GamepadButton, "gamepad button", "pressed", "touched", "value");

class GamepadHapticActuator {
  constructor() {
    illegal();
  }
  playEffect() {
    return attempt(() => own(this, "gamepad actuator") && "complete");
  }
  reset() {
    return attempt(() => own(this, "gamepad actuator") && "complete");
  }
}
readable(GamepadHapticActuator, "gamepad actuator", "effects");

const parts = new WeakMap();

// ---- MIDI

function midiAccess() {
  const entries = host("midi ports");
  if (!entries) {
    wrong("NotSupportedError", "The MIDI service is unavailable.");
  }
  const inputs = new Map();
  const outputs = new Map();
  const access = create(MIDIAccess, {
    kind: "midi access",
    inputs: make(MIDIInputMap, { kind: "midi map", ports: inputs }),
    outputs: make(MIDIOutputMap, { kind: "midi map", ports: outputs }),
    sysexEnabled: false
  });
  for (const [client, number, input, name] of entries) {
    const type = input ? "input" : "output";
    const id = `${type}:${client}:${number}`;
    const port = create(input ? MIDIInput : MIDIOutput, {
      kind: "midi port",
      access,
      client,
      number,
      type,
      id,
      name,
      manufacturer: "",
      version: "",
      state: "connected",
      connection: "closed",
      endpoint: null,
      pending: new Set()
    });
    (input ? inputs : outputs).set(id, port);
  }
  return access;
}

function midiChange(state, connection) {
  state.connection = connection;
  const port = state.self;
  dispatch(port, new MIDIConnectionEvent("statechange", { port }));
  dispatch(state.access, new MIDIConnectionEvent("statechange", { port }));
}

function midiListen(state, endpoint) {
  if (state.endpoint !== endpoint) {
    return;
  }
  const batch = host("midi read", endpoint);
  if (!batch) {
    state.state = "disconnected";
    midiClose(state);
    return;
  }
  for (const data of batch) {
    if (state.endpoint !== endpoint) {
      return;
    }
    dispatch(state.self, new MIDIMessageEvent("midimessage", { data }));
  }
  if (state.endpoint === endpoint) {
    state.timer = setTimeout(() => midiListen(state, endpoint), 5);
  }
}

function midiOpen(state) {
  if (!state.endpoint) {
    const input = state.type === "input";
    const endpoint = host("midi open", state.client, state.number, input);
    if (!endpoint) {
      wrong("InvalidAccessError", "Cannot open the MIDI port.");
    }
    state.endpoint = endpoint;
    midiChange(state, "open");
    if (input) {
      midiListen(state, endpoint);
    }
  }
  return state.self;
}

function midiClear(state) {
  for (const timer of state.pending) {
    clearTimeout(timer);
  }
  state.pending.clear();
}

function midiClose(state) {
  if (state.endpoint) {
    if (state.timer !== undefined) {
      clearTimeout(state.timer);
    }
    midiClear(state);
    host("midi close", state.endpoint);
    state.endpoint = null;
    midiChange(state, "closed");
  }
  return state.self;
}

class MIDIPort extends Hidden {
  open() {
    return attempt(() => midiOpen(own(this, "midi port")));
  }
  close() {
    return attempt(() => midiClose(own(this, "midi port")));
  }
}
readable(
  MIDIPort,
  "midi port",
  "connection",
  "id",
  "manufacturer",
  "name",
  "state",
  "type",
  "version"
);
handlers(MIDIPort, "statechange");

class MIDIInput extends MIDIPort {
  addEventListener(type, listener, options) {
    const event = String(type);
    listen.call(this, event, listener, options);
    if (event === "midimessage" && listener) {
      midiOpen(own(this, "midi port"));
    }
  }
}
handlers(MIDIInput, "midimessage");
const messageHandler = Object.getOwnPropertyDescriptor(
  MIDIInput.prototype,
  "onmidimessage"
);
Object.defineProperty(MIDIInput.prototype, "onmidimessage", {
  ...messageHandler,
  set(value) {
    messageHandler.set.call(this, value);
    if (messageHandler.get.call(this)) {
      midiOpen(own(this, "midi port"));
    }
  }
});

// Validate the entire sequence before delivering even its first message.
function midiBytes(data) {
  if (!data || typeof data[Symbol.iterator] !== "function") {
    refuse("Expected MIDI bytes.");
  }
  const bytes = Uint8Array.from(data, (value) => {
    const byte = Math.trunc(+value);
    if (!(byte >= 0 && byte <= 255)) {
      refuse("MIDI byte out of range.");
    }
    return byte;
  });
  let remaining = 0;
  for (const byte of bytes) {
    if (
      byte === 0xf9 ||
      byte === 0xfd ||
      byte === 0xf4 ||
      byte === 0xf5 ||
      byte === 0xf7
    ) {
      refuse("Invalid MIDI status.");
    }
    if (byte >= 0xf8) {
      continue;
    }
    if (remaining) {
      if (byte >= 0x80) {
        refuse("Incomplete MIDI message.");
      }
      remaining--;
    } else if (byte < 0x80) {
      refuse("Expected a MIDI status byte.");
    } else if (byte === 0xf0) {
      wrong("InvalidAccessError", "System exclusive messages are disabled.");
    } else if (byte < 0xf0) {
      remaining = byte >= 0xc0 && byte < 0xe0 ? 1 : 2;
    } else {
      remaining = byte === 0xf6 ? 0 : byte === 0xf2 ? 2 : 1;
    }
  }
  if (remaining) {
    refuse("Incomplete MIDI message.");
  }
  return bytes;
}

class MIDIOutput extends MIDIPort {
  send(data, timestamp = 0) {
    const state = own(this, "midi port");
    if (state.type !== "output") {
      refuse(ILLEGAL);
    }
    const bytes = midiBytes(data);
    const time = +timestamp;
    if (!Number.isFinite(time)) {
      refuse("Invalid MIDI timestamp.");
    }
    midiOpen(state);
    if (!bytes.length) {
      return;
    }
    const delay = time - performance.now();
    const send = () => {
      if (!host("midi write", state.endpoint, bytes)) {
        wrong("InvalidStateError", "Cannot send MIDI message.");
      }
    };
    if (delay > 0) {
      const timer = setTimeout(() => {
        state.pending.delete(timer);
        send();
      }, delay);
      state.pending.add(timer);
    } else {
      send();
    }
  }
  clear() {
    const state = own(this, "midi port");
    if (state.type !== "output") {
      refuse(ILLEGAL);
    }
    midiClear(state);
  }
}

class MIDIAccess extends Hidden {}
readable(MIDIAccess, "midi access", "inputs", "outputs", "sysexEnabled");
handlers(MIDIAccess, "statechange");

class MIDIInputMap {
  constructor() {
    illegal();
  }
}
class MIDIOutputMap {
  constructor() {
    illegal();
  }
}
for (const Class of [MIDIInputMap, MIDIOutputMap]) {
  const ports = (map) => own(map, "midi map").ports;
  const methods = {
    entries() {
      return ports(this).entries();
    },
    forEach(callback, self) {
      ports(this).forEach((port, id) => callback.call(self, port, id, this));
    },
    get(id) {
      return ports(this).get(String(id));
    },
    has(id) {
      return ports(this).has(String(id));
    },
    keys() {
      return ports(this).keys();
    },
    values() {
      return ports(this).values();
    }
  };
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(Class.prototype, name, {
      value,
      configurable: true,
      writable: true
    });
  }
  Object.defineProperty(Class.prototype, "size", {
    get() {
      return ports(this).size;
    },
    configurable: true
  });
  Object.defineProperty(Class.prototype, Symbol.iterator, {
    value: methods.entries,
    configurable: true,
    writable: true
  });
}

class MIDIMessageEvent extends Event {
  constructor(type, init) {
    const { data = null } = dictionary(init, "parameter 2");
    if (data !== null && !(data instanceof Uint8Array)) {
      refuse("The data is not a Uint8Array.");
    }
    super(type, init);
    parts.set(this, { data });
  }
  get data() {
    return parts.get(this).data;
  }
}

class MIDIConnectionEvent extends Event {
  constructor(type, init) {
    const { port = null } = dictionary(init, "parameter 2");
    if (port !== null) {
      own(port, "midi port");
    }
    super(type, init);
    parts.set(this, { port });
  }
  get port() {
    return parts.get(this).port;
  }
}

// ---- Push messages

class PushSubscription {
  constructor() {
    illegal();
  }
  getKey() {
    return own(this, "push subscription").key;
  }
  toJSON() {
    return own(this, "push subscription").json;
  }
  unsubscribe() {
    return attempt(() => own(this, "push subscription") && true);
  }
}
readable(
  PushSubscription,
  "push subscription",
  "endpoint",
  "expirationTime",
  "options"
);

class PushSubscriptionOptions {
  constructor() {
    illegal();
  }
}
readable(
  PushSubscriptionOptions,
  "push options",
  "userVisibleOnly",
  "applicationServerKey"
);

return web({
  _getGamepads: () => {
    if (host("opaque")) {
      wrong("SecurityError", "The page may not use gamepads.");
    }
    return [null, null, null, null];
  },
  _requestMIDIAccess: (options) =>
    attempt(() => {
      const { sysex = false, software = false } = dictionary(options, "parameter 1");
      void software;
      if (sysex || !host("midi permission")) {
        wrong("NotAllowedError", "Permission was denied.");
      }
      return midiAccess();
    }),
  Gamepad,
  GamepadButton,
  GamepadHapticActuator,
  MIDIAccess,
  MIDIConnectionEvent,
  MIDIInput,
  MIDIInputMap,
  MIDIMessageEvent,
  MIDIOutput,
  MIDIOutputMap,
  MIDIPort,
  PushSubscription,
  PushSubscriptionOptions
});
