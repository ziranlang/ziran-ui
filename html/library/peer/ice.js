// ICE, RFC 8445: finds a way between two computers with checks in STUN, RFC 8489. All
// media of a connection go over one component. There is no relay.
const COOKIE = 0x2112a442;
const STUN = {
  address: 0x20,
  controlled: 0x8029,
  controlling: 0x802a,
  error: 9,
  integrity: 8,
  priority: 0x24,
  sum: 0x8028,
  use: 0x25,
  user: 6
};
const BINDING = 1;
const SUCCESS = 0x101;
const REFUSED = 0x111;
const CHECK_MS = 50;
const CONSENT_MS = 2500;
const LOST_MS = 6000;
const GONE_MS = 25000;
const GIVE_UP_MS = 15000;
const SERVER_MS = 5000;
const TRIES = 7;

function stunMessage(type, id, attributes, key) {
  let message = join(
    shorts(type, 0),
    words(COOKIE),
    id,
    ...attributes.flatMap(([name, value]) => [
      shorts(name, value.length),
      value,
      new Uint8Array(-value.length & 3)
    ])
  );
  const add = (name, size, make) => {
    message.set(shorts(message.length - 16 + size), 2);
    message = join(message, shorts(name, size), make(message));
  };
  if (key) {
    add(STUN.integrity, 20, (bytes) => peer("hash", encoder.encode(key), bytes));
  }
  add(STUN.sum, 4, (bytes) => words(peer("sum", bytes, false) ^ 0x5354554e));
  return message;
}

function readStun(bytes) {
  if (bytes.length < 20 || word(bytes, 4) !== COOKIE) {
    return undefined;
  }
  const found = new Map();
  for (let at = 20; at + 4 <= bytes.length;) {
    const size = short(bytes, at + 2);
    const name = short(bytes, at);
    if (!found.has(name)) {
      found.set(name, { at, value: bytes.subarray(at + 4, at + 4 + size) });
    }
    at += 4 + size + (-size & 3);
  }
  return { bytes, found, id: bytes.slice(8, 20), type: short(bytes, 0) };
}

/** Whether MESSAGE was made by somebody who knows KEY. */
function genuine({ bytes, found }, key) {
  const { at, value } = found.get(STUN.integrity) ?? {};
  if (!at) {
    return false;
  }
  const signed = bytes.slice(0, at);
  signed.set(shorts(at + 4), 2);
  return same(peer("hash", encoder.encode(key), signed), value);
}

const isSix = (address) => address.includes(":");

function addressBytes(address) {
  if (!isSix(address)) {
    return Uint8Array.from(address.split("."), Number);
  }
  const [head, tail] = address
    .split("::")
    .map((part) => part.split(":").filter(Boolean));
  const groups = tail
    ? [...head, ...new Array(8 - head.length - tail.length).fill("0"), ...tail]
    : head;
  return shorts(...groups.map((group) => parseInt(group, 16)));
}

const mask = (bytes, id) => {
  const key = join(words(COOKIE), id);
  return bytes.map((byte, i) => byte ^ key[i]);
};

const writeAddress = (address, port, id) =>
  join(
    [0, isSix(address) ? 2 : 1],
    shorts(port ^ (COOKIE >>> 16)),
    mask(addressBytes(address), id)
  );

function readAddress(value, id) {
  const bytes = mask(value.subarray(4), id);
  const address =
    value[1] === 1
      ? bytes.join(".")
      : Array.from({ length: 8 }, (_, i) => short(bytes, 2 * i).toString(16)).join(":");
  return { address, port: short(value, 2) ^ (COOKIE >>> 16) };
}

const PREFERENCE = { host: 126, prflx: 110, relay: 0, srflx: 100 };
const candidatePriority = (type, order) =>
  PREFERENCE[type] * 2 ** 24 + (65535 - order) * 256 + 255;

const pairPriority = (controlling, local, remote) => {
  const [first, second] = controlling ? [local, remote] : [remote, local];
  return (
    Math.min(first, second) * 2 ** 32 +
    2 * Math.max(first, second) +
    (first > second ? 1 : 0)
  );
};

let nextId = 0;
const newId = (prefix) =>
  `${prefix}${(++nextId).toString(36)}${randomText(6).replace(/\W/g, "x")}`;

class Ice {
  constructor(events) {
    this.events = events;
    this.sockets = [];
    this.local = undefined;
    this.locals = [];
    this.remote = undefined;
    this.remotes = [];
    this.pairs = [];
    this.early = [];
    this.queries = [];
    this.lookups = [];
    this.controlling = true;
    this.order = randomBytes(8);
    this.state = "new";
    this.gathering = "new";
    this.selected = undefined;
    this.changes = 0;
    this.requests = new Map();
  }

  credentials() {
    return { pwd: randomText(24), ufrag: randomText(4) };
  }

  // ---- What others can reach

  gather(local, servers, policy) {
    this.local = local;
    this.locals = [];
    this.setGathering("gathering");
    if (!this.sockets.length && policy !== "relay") {
      for (const address of peer("addresses")) {
        const opened = peer("open", address);
        if (opened) {
          const [handle, port] = opened;
          this.sockets.push({ address, handle, port });
        }
      }
    }
    this.sockets.forEach((socket, order) => {
      this.addLocal({
        address: socket.address,
        port: socket.port,
        priority: candidatePriority("host", order),
        socket,
        type: "host"
      });
    });
    this.match();
    const now = performance.now();
    this.queries = [];
    if (this.sockets.length) {
      for (const { name, port, url } of servers) {
        this.find(name, (addresses) => {
          for (const socket of this.sockets) {
            const to = addresses.find(
              (address) => isSix(address) === isSix(socket.address)
            );
            if (to) {
              const id = randomBytes(12);
              this.queries.push({ from: now, id, next: 0, port, socket, to, url });
            }
          }
        });
      }
    }
    this.gatherUntil = now + SERVER_MS;
  }

  setGathering(state) {
    if (this.gathering !== state) {
      this.gathering = state;
      this.events.gathering(state);
    }
  }

  addLocal(candidate) {
    const { address, port, related, type, priority } = candidate;
    candidate.foundation = String(
      peer("sum", encoder.encode(`${type} ${related?.address ?? address}`), false)
    );
    candidate.id = newId("I");
    candidate.text =
      `candidate:${candidate.foundation} 1 udp ${priority} ${address} ${port} typ ${type}` +
      (related ? ` raddr ${related.address} rport ${related.port}` : "") +
      ` generation 0 ufrag ${this.local.ufrag}`;
    this.locals.push(candidate);
    this.events.candidate(candidate);
  }

  /** Calls ACTION with the addresses of NAME when they are known. */
  find(name, action) {
    if (/^[\d.]+$/.test(name) || isSix(name)) {
      action([name]);
    } else {
      this.lookups.push({ action, handle: peer("lookup", name) });
    }
  }

  ask(now) {
    for (const lookup of [...this.lookups]) {
      const found = peer("found", lookup.handle);
      if (found) {
        this.lookups.splice(this.lookups.indexOf(lookup), 1);
        lookup.action(found);
      }
    }
    for (const query of this.queries) {
      if (now >= query.next) {
        query.next = now + 500;
        peer(
          "send",
          query.socket.handle,
          query.to,
          query.port,
          stunMessage(BINDING, query.id, [])
        );
      }
    }
    if (now >= this.gatherUntil) {
      this.queries.forEach(({ socket, url }) => this.events.noAnswer(socket, url));
      this.queries = [];
      this.lookups = this.lookups.filter(({ remote }) => remote);
    }
    if (
      this.gathering === "gathering" &&
      !this.queries.length &&
      !this.lookups.some(({ remote }) => !remote)
    ) {
      this.setGathering("complete");
    }
  }

  /** What a server on the way outside says about the address of a socket. */
  answered(message) {
    const query = this.queries.find(({ id }) => same(id, message.id));
    if (!query) {
      return false;
    }
    this.queries.splice(this.queries.indexOf(query), 1);
    const { value } = message.found.get(STUN.address) ?? {};
    if (message.type === SUCCESS && value) {
      const { socket } = query;
      const { address, port } = readAddress(value, message.id);
      if (address !== socket.address) {
        this.addLocal({
          address,
          port,
          priority: candidatePriority("srflx", this.sockets.indexOf(socket)),
          related: { address: socket.address, port: socket.port },
          socket,
          type: "srflx",
          url: query.url
        });
      }
    }
    return true;
  }

  // ---- The other side

  setRemote(remote) {
    if (this.remote?.ufrag === remote.ufrag && this.remote.pwd === remote.pwd) {
      return;
    }
    this.remote = remote;
    this.remotes = [];
    this.pairs = [];
    this.requests.clear();
    this.started = performance.now();
    const { early } = this;
    this.early = [];
    early.forEach((peerAddress) => this.reflexive(peerAddress));
    this.setState("checking");
  }

  addRemote({ address, id, port, priority, type, usernameFragment }) {
    if (!this.remote || (usernameFragment && usernameFragment !== this.remote.ufrag)) {
      return;
    }
    this.find(address, (addresses) => {
      for (const found of addresses) {
        this.pair({ address: found, id, port, priority, type });
      }
    });
    this.lookups.forEach((lookup) => {
      lookup.remote = true;
    });
  }

  pair(remote) {
    const known = this.remotes.find(
      ({ address, port }) => address === remote.address && port === remote.port
    );
    if (known) {
      if (known.type === "prflx" && remote.type !== "prflx") {
        known.type = remote.type;
        known.priority = remote.priority;
        known.id = remote.id;
      }
      return known;
    }
    remote.id ??= newId("I");
    this.remotes.push(remote);
    this.match();
    return remote;
  }

  /** Makes the pairs of all sockets and all remote candidates that are not there yet. */
  match() {
    for (const remote of this.remotes) {
      this.sockets.forEach((socket, order) => {
        if (
          isSix(socket.address) === isSix(remote.address) &&
          !this.pairs.some((pair) => pair.remote === remote && pair.socket === socket)
        ) {
          this.pairs.push({
            bytesReceived: 0,
            bytesSent: 0,
            discardedBytes: 0,
            discardedPackets: 0,
            id: newId("CP"),
            local: this.locals.find((local) => local.socket === socket),
            next: 0,
            packetsReceived: 0,
            packetsSent: 0,
            priority: pairPriority(
              this.controlling,
              candidatePriority("host", order),
              remote.priority
            ),
            remote,
            requestsReceived: 0,
            requestsSent: 0,
            responsesReceived: 0,
            responsesSent: 0,
            socket,
            state: "waiting",
            totalRoundTripTime: 0,
            tries: 0
          });
        }
      });
    }
    this.pairs.sort((a, b) => b.priority - a.priority);
  }

  reflexive({ address, port, priority }) {
    return this.pair({ address, port, priority, type: "prflx" });
  }

  setState(state) {
    if (this.state !== state && this.state !== "closed") {
      this.state = state;
      this.events.state(state);
    }
  }

  // ---- Checks

  check(pair, now, use = false) {
    const id = randomBytes(12);
    const { local, remote } = this;
    const attributes = [
      [STUN.user, encoder.encode(`${remote.ufrag}:${local.ufrag}`)],
      [
        STUN.priority,
        words(candidatePriority("prflx", this.sockets.indexOf(pair.socket)))
      ],
      [this.controlling ? STUN.controlling : STUN.controlled, this.order]
    ];
    if (use) {
      attributes.push([STUN.use, new Uint8Array(0)]);
    }
    this.requests.set(hex(id), { pair, time: now, use });
    if (this.requests.size > 200) {
      this.requests.delete(this.requests.keys().next().value);
    }
    pair.requestsSent++;
    this.deliver(pair, stunMessage(BINDING, id, attributes, remote.pwd));
  }

  deliver(pair, bytes) {
    return peer(
      "send",
      pair.socket.handle,
      pair.remote.address,
      pair.remote.port,
      bytes
    );
  }

  tick(now) {
    this.ask(now);
    if (!this.remote || !this.local || this.state === "closed") {
      return;
    }
    if (now >= (this.nextCheck ?? 0)) {
      const pair = this.pairs.find(
        ({ next, state }) =>
          (state === "waiting" || state === "checking") && now >= next
      );
      if (pair) {
        this.nextCheck = now + CHECK_MS / 2;
        if (pair.tries >= TRIES) {
          pair.state = "failed";
        } else {
          pair.state = "checking";
          pair.next = now + 2 * CHECK_MS * 2 ** Math.min(pair.tries, 4);
          pair.tries++;
          this.check(pair, now, pair.nominating);
        }
      }
    }
    const { selected } = this;
    if (selected) {
      if (now >= selected.next) {
        selected.next = now + CONSENT_MS;
        this.check(selected, now, this.controlling);
      }
      const silence = now - selected.answered;
      this.setState(
        silence > GONE_MS
          ? "failed"
          : silence > LOST_MS
            ? "disconnected"
            : this.controlling && this.gathering === "complete" && this.confirmed
              ? "completed"
              : "connected"
      );
      this.confirmed = true;
    } else if (now - this.started > GIVE_UP_MS) {
      this.setState("failed");
    }
  }

  /** Takes the check MESSAGE that came to SOCKET. */
  checked(message, socket, address, port, now) {
    const user = decoder.decode(
      message.found.get(STUN.user)?.value ?? new Uint8Array(0)
    );
    if (
      !this.local ||
      user.split(":")[0] !== this.local.ufrag ||
      !genuine(message, this.local.pwd)
    ) {
      return;
    }
    const answer = (type, attributes) =>
      peer(
        "send",
        socket.handle,
        address,
        port,
        stunMessage(type, message.id, attributes, this.local.pwd)
      );
    const mine = this.controlling ? STUN.controlling : STUN.controlled;
    const other = message.found.get(mine)?.value;
    if (other) {
      // Both sides believe that they lead. The higher number does.
      const wins = hex(this.order) >= hex(other);
      if (wins === this.controlling) {
        answer(REFUSED, [
          [STUN.error, join([0, 0, 4, 87], encoder.encode("Role Conflict"))]
        ]);
        return;
      }
      this.controlling = !this.controlling;
    }
    answer(SUCCESS, [[STUN.address, writeAddress(address, port, message.id)]]);
    const { value } = message.found.get(STUN.priority) ?? {};
    const from = { address, port, priority: value ? word(value, 0) : 0 };
    if (!this.remote) {
      if (this.early.length < 20) {
        this.early.push(from);
      }
      return;
    }
    const remote = this.reflexive(from);
    const pair = this.pairs.find(
      (each) => each.remote === remote && each.socket === socket
    );
    if (!pair) {
      return;
    }
    pair.requestsReceived++;
    pair.responsesSent++;
    if (message.found.has(STUN.use)) {
      pair.named = true;
    }
    if (pair.state === "succeeded") {
      if (pair.named && !this.controlling) {
        this.select(pair, now);
      }
    } else {
      pair.state = "waiting";
      pair.next = 0;
      pair.tries = 0;
    }
  }

  replied(message, now) {
    const request = this.requests.get(hex(message.id));
    if (!request || !genuine(message, this.remote.pwd)) {
      return;
    }
    this.requests.delete(hex(message.id));
    const { pair, time, use } = request;
    pair.responsesReceived++;
    if (message.type !== SUCCESS) {
      this.controlling = !this.controlling;
      pair.state = "waiting";
      pair.next = 0;
      return;
    }
    pair.currentRoundTripTime = (now - time) / 1000;
    pair.totalRoundTripTime += pair.currentRoundTripTime;
    pair.answered = now;
    pair.state = "succeeded";
    if (!this.controlling) {
      if (pair.named) {
        this.select(pair, now);
      }
    } else if (use) {
      this.select(pair, now);
    } else if (!this.selected || !this.pairs.includes(this.selected)) {
      if (!this.pairs.some(({ nominating }) => nominating)) {
        pair.nominating = true;
        this.check(pair, now, true);
      }
    }
  }

  select(pair, now) {
    if (
      this.selected === pair ||
      (this.controlling &&
        this.selected?.nominated &&
        this.pairs.includes(this.selected))
    ) {
      return;
    }
    if (this.selected) {
      this.selected.nominated = false;
    }
    pair.nominated = true;
    pair.next = now + CONSENT_MS;
    this.selected = pair;
    this.changes++;
    this.events.pair(pair);
    this.setState("connected");
  }

  // ---- Data

  /** Reads what came in. STUN stays here, and the rest goes to the transport. */
  read(now) {
    let count = 0;
    for (const socket of this.sockets) {
      for (const [bytes, address, port] of peer("read", socket.handle)) {
        count++;
        if (bytes[0] < 4) {
          const message = readStun(bytes);
          if (message?.type === BINDING) {
            this.checked(message, socket, address, port, now);
          } else if (message && !this.answered(message) && this.remote) {
            this.replied(message, now);
          }
          continue;
        }
        const pair = this.pairs.find(
          (each) =>
            each.socket === socket &&
            each.remote.port === port &&
            each.remote.address === address
        );
        if (pair) {
          pair.bytesReceived += bytes.length;
          pair.packetsReceived++;
          pair.lastPacketReceivedTimestamp = performance.timeOrigin + now;
          this.events.data(bytes);
        }
      }
    }
    return count;
  }

  way() {
    return this.selected ?? this.pairs.find(({ state }) => state === "succeeded");
  }

  send(bytes) {
    const pair = this.way();
    if (!pair) {
      return false;
    }
    if (!this.deliver(pair, bytes)) {
      pair.discardedBytes += bytes.length;
      pair.discardedPackets++;
      return false;
    }
    pair.bytesSent += bytes.length;
    pair.packetsSent++;
    pair.lastPacketSentTimestamp = performance.timeOrigin + performance.now();
    return true;
  }

  close() {
    this.state = "closed";
    this.sockets.forEach(({ handle }) => peer("close", handle));
    this.sockets = [];
    this.lookups = [];
    this.queries = [];
  }
}
