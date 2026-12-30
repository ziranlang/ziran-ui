// What the script of a service worker finds in its global scope: the events that it can
// put off, the pages of its origin and its registration. The other side of each question
// is service-workers.js.
const refuse = (message) => {
  throw new TypeError(message);
};
const wrong = (name, message) => {
  throw new DOMException(message, name);
};

/** What _startService makes for the one worker here. */
let service;

// ---- Events

class ExtendableEvent extends Event {
  constructor(type, init) {
    super(type, init);
    states.set(this, { kind: "extendable", self: this, waits: [] });
  }
  waitUntil(promise) {
    const state = own(this, "extendable");
    if (!state.open) {
      wrong(
        "InvalidStateError",
        "Failed to execute 'waitUntil' on 'ExtendableEvent': The event handler is already finished and no extend lifetime promises are outstanding."
      );
    }
    state.waits.push(Promise.resolve(promise));
  }
}

class InstallEvent extends ExtendableEvent {}

const listOf = (value) => Object.freeze([...(value ?? [])]);

class ExtendableMessageEvent extends ExtendableEvent {
  constructor(type, init) {
    super(type, init);
    const {
      data = null,
      lastEventId = "",
      origin = "",
      ports,
      source = null
    } = dictionary(init, "parameter 2");
    Object.assign(own(this, "extendable"), {
      data,
      lastEventId: String(lastEventId),
      origin: String(origin),
      ports: listOf(ports),
      source
    });
  }
}
readable(
  ExtendableMessageEvent,
  "extendable",
  "data",
  "lastEventId",
  "origin",
  "ports",
  "source"
);

class ExtendableCookieChangeEvent extends ExtendableEvent {
  constructor(type, init) {
    super(type, init);
    const { changed, deleted } = dictionary(init, "parameter 2");
    Object.assign(own(this, "extendable"), {
      changed: listOf(changed),
      deleted: listOf(deleted)
    });
  }
}
readable(ExtendableCookieChangeEvent, "extendable", "changed", "deleted");

class FetchEvent extends ExtendableEvent {
  constructor(type, init) {
    super(type, init);
    const {
      clientId = "",
      handled = new Promise(() => {}),
      preloadResponse = Promise.resolve(),
      replacesClientId = "",
      request,
      resultingClientId = ""
    } = dictionary(init, "parameter 2");
    if (!(request instanceof Request)) {
      refuse(
        "Failed to construct 'FetchEvent': Failed to read the 'request' property from 'FetchEventInit': Required member is undefined."
      );
    }
    Object.assign(own(this, "extendable"), {
      clientId: String(clientId),
      handled,
      preloadResponse,
      replacesClientId: String(replacesClientId),
      request,
      resultingClientId: String(resultingClientId)
    });
  }
  respondWith(response) {
    const state = own(this, "extendable");
    if (!state.running || state.answer) {
      wrong(
        "InvalidStateError",
        "Failed to execute 'respondWith' on 'FetchEvent': The event has already been responded to."
      );
    }
    this.stopImmediatePropagation();
    state.answer = Promise.resolve(response);
    state.waits.push(state.answer);
  }
}
readable(
  FetchEvent,
  "extendable",
  "clientId",
  "handled",
  "preloadResponse",
  "replacesClientId",
  "request",
  "resultingClientId"
);

/** Sends EVENT to the script. Gives whether all that it waits for has gone well. */
const extend = (event, dispatched) =>
  new Promise((resolve) => {
    task(async () => {
      const state = states.get(event);
      state.open = state.running = true;
      dispatch(service.scope, event);
      state.running = false;
      dispatched?.();
      let good = true;
      do {
        const ends = await Promise.allSettled(state.waits.splice(0));
        good &&= ends.every(({ status }) => status === "fulfilled");
      } while (state.waits.length);
      state.open = false;
      resolve(good);
    });
  });

// ---- Pages

const { ask, tell } = (() => {
  const questions = new Map();
  let next = 1;
  return {
    ask: Object.assign(
      (action, value) =>
        new Promise((resolve, reject) => {
          questions.set(next, { reject, resolve });
          service.send({ action, id: next++, value });
        }),
      {
        answer(id, { error, result }) {
          const { reject, resolve } = questions.get(id);
          questions.delete(id);
          if (error) {
            const { message, name } = error;
            reject(
              name === "TypeError"
                ? new TypeError(message)
                : new DOMException(message, name)
            );
          } else {
            resolve(result);
          }
        }
      }
    ),
    tell: (action, value) => service.send({ action, id: 0, value })
  };
})();

class Client {
  constructor(secret) {
    if (secret !== SECRET) {
      throw new TypeError("Illegal constructor");
    }
  }
  postMessage(data, options) {
    const { id } = own(this, "client");
    const list = [...(Array.isArray(options) ? options : (options?.transfer ?? []))];
    if (list.some((each) => each instanceof MessagePort)) {
      wrong("DataCloneError", "A service worker cannot give a port to a page yet.");
    }
    tell("post to client", { data: structuredClone(data, { transfer: list }), id });
  }
}
readable(Client, "client", "frameType", "id", "type", "url");

class WindowClient extends Client {
  focus() {
    return attempt(() => {
      own(this, "client");
      wrong("InvalidAccessError", "Not allowed to focus a window.");
    });
  }
  navigate() {
    return attempt(() => {
      own(this, "client");
      refuse("This service worker cannot navigate its clients.");
    });
  }
}
readable(WindowClient, "client", "focused", "visibilityState");

const clientOf = (known) => {
  const client = new WindowClient(SECRET);
  states.set(client, { kind: "client", ...known });
  return client;
};

class Clients {
  constructor(secret) {
    if (secret !== SECRET) {
      throw new TypeError("Illegal constructor");
    }
  }
  claim() {
    return attempt(() => own(this, "clients") && ask("claim"));
  }
  get(id) {
    return attempt(async () => {
      own(this, "clients");
      const known = await ask("client", String(id));
      return known && clientOf(known);
    });
  }
  matchAll(options) {
    return attempt(async () => {
      own(this, "clients");
      const { includeUncontrolled = false, type = "window" } = dictionary(
        options,
        "parameter 1"
      );
      if (!["window", "worker", "sharedworker", "all"].includes(String(type))) {
        refuse(
          `The provided value '${type}' is not a valid enum value of type ClientType.`
        );
      }
      const found = await ask("clients", {
        includeUncontrolled: Boolean(includeUncontrolled),
        type: String(type)
      });
      return Object.freeze(found.map(clientOf));
    });
  }
  openWindow() {
    return attempt(() => {
      own(this, "clients");
      wrong("InvalidAccessError", "Not allowed to open a window.");
    });
  }
}

class ServiceWorkerGlobalScope {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
}

// ---- What the page asks

const ports = new Map();
/** A port here for the port NUMBER of the page. */
function portOf(number) {
  const { port1, port2 } = new MessageChannel();
  port2.onmessage = ({ data }) => tell("port", { data, id: number });
  ports.set(number, port2);
  return port1;
}

async function serve({ clientId, init, url }) {
  const done = deferred();
  quiet(done.promise);
  const event = new FetchEvent("fetch", {
    cancelable: true,
    clientId,
    handled: done.promise,
    request: new Request(url, init)
  });
  await new Promise((resolve) => extend(event, resolve));
  const state = own(event, "extendable");
  if (!state.answer) {
    done.resolve();
    return event.defaultPrevented ? { status: 0 } : undefined;
  }
  try {
    const response = await state.answer;
    if (
      !(response instanceof Response) ||
      response.type === "error" ||
      response.bodyUsed
    ) {
      done.reject(new TypeError("Failed to fetch"));
      return { status: 0 };
    }
    const bytes = await response.arrayBuffer();
    const { headers, status, statusText } = response;
    done.resolve();
    return { bytes, headers: [...headers], status, statusText };
  } catch (error) {
    done.reject(error);
    return { status: 0 };
  }
}

const actions = {
  activate: () => extend(new ExtendableEvent("activate")),
  cookiechange: (value) =>
    extend(new ExtendableCookieChangeEvent("cookiechange", value)),
  fetch: serve,
  install: () => extend(new InstallEvent("install"))
};

/** Prepares SCOPE for a service worker that KNOWN describes, before its script runs. Gives
 *  the function that takes what the page sends. */
function _startService(scope, known, send) {
  service = { scope, send };
  const registration = host("library", "_newView")(known, (action, value) =>
    ask(action, value)
  );
  registration.set(known);
  const clients = new Clients(SECRET);
  states.set(clients, { kind: "clients" });
  const names = {
    Client,
    Clients,
    ExtendableCookieChangeEvent,
    ExtendableEvent,
    ExtendableMessageEvent,
    FetchEvent,
    InstallEvent,
    ServiceWorker: host("library", "ServiceWorker"),
    ServiceWorkerGlobalScope,
    ServiceWorkerRegistration: host("library", "ServiceWorkerRegistration"),
    WindowClient,
    clients,
    registration: registration.object,
    serviceWorker: registration.worker(
      known.installing ?? { ...known, state: "parsed" }
    ),
    skipWaiting: () => ask("skip waiting").then(() => {})
  };
  for (const [name, value] of Object.entries(names)) {
    Object.defineProperty(scope, name, { configurable: true, value, writable: true });
  }
  task(() => send({ action: "ready", id: 0 }));
  return ({ action, id, ports: numbers = [], source, value }) => {
    if (action === "answer") {
      ask.answer(id, value);
    } else if (action === "change") {
      task(() => registration.change(value));
    } else if (action === "port") {
      ports.get(id)?.postMessage(value);
    } else if (action === "message") {
      extend(
        new ExtendableMessageEvent("message", {
          data: value,
          origin: location.origin,
          ports: numbers.map(portOf),
          source: source && clientOf(source)
        })
      );
    } else {
      actions[action](value).then(
        (result) => send({ action: "answer", id, value: result }),
        (error) => {
          console.error(String(error));
          send({
            action: "answer",
            id,
            value: action === "fetch" ? { status: 0 } : false
          });
        }
      );
    }
  };
}

return web({
  _startService
});
