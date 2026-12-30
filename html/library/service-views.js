// The registration of a service worker as a page sees it, or the worker itself. What the
// methods do is in service-workers.js, on the side of the pages.
const refuse = (message) => {
  throw new TypeError(message);
};
const wrong = (name, message) => {
  throw new DOMException(message, name);
};

/** ACT does what the methods ask for, here or on the other side of a worker. */
function newView(info, act) {
  const workers = new Map();
  const state = {
    kind: "registration",
    act,
    active: null,
    installing: null,
    scope: info.scope,
    updateViaCache: info.updateViaCache,
    waiting: null
  };
  for (const [name, Class] of [
    ["navigationPreload", NavigationPreloadManager],
    ["cookies", CookieStoreManager],
    ["pushManager", PushManager]
  ]) {
    const manager = Object.create(Class.prototype);
    states.set(manager, { kind: name, act, scope: info.scope });
    state[name] = manager;
  }
  const worker = (known) => {
    if (!known) {
      return null;
    }
    let object = workers.get(known.id);
    if (!object) {
      object = create(ServiceWorker, {
        kind: "worker",
        act,
        id: known.id,
        scriptURL: known.url,
        state: known.state
      });
      workers.set(known.id, object);
    }
    return object;
  };
  return {
    object: create(ServiceWorkerRegistration, state),
    /** Takes what KNOWN says about the workers, and tells the program. */
    change({ all, found, ...places }) {
      for (const place of ["installing", "waiting", "active"]) {
        state[place] = worker(places[place]);
      }
      if (found) {
        dispatch(state.self, new Event("updatefound"));
      }
      for (const known of all) {
        const object = worker(known);
        const own = states.get(object);
        if (own.state !== known.state) {
          own.state = known.state;
          dispatch(object, new Event("statechange"));
        }
      }
    },
    set(places) {
      for (const place of ["installing", "waiting", "active"]) {
        state[place] = worker(places[place]);
      }
    },
    worker
  };
}

class ServiceWorker extends Hidden {
  postMessage(data, options) {
    const { act, id } = own(this, "worker");
    if (!arguments.length) {
      refuse(
        "Failed to execute 'postMessage' on 'ServiceWorker': 1 argument required, but only 0 present."
      );
    }
    const list = Array.isArray(options) ? options : (options?.transfer ?? []);
    const ports = [...list].filter((each) => each instanceof MessagePort);
    const rest = [...list].filter((each) => !(each instanceof MessagePort));
    const copy = structuredClone(data, { transfer: rest });
    quiet(
      act("post", { data: copy, id, ports: ports.map((port) => host("port", port)) })
    );
  }
}
readable(ServiceWorker, "worker", "scriptURL", "state");
handlers(ServiceWorker, "statechange", "error");

const ask = (object, kind, action, value) =>
  attempt(() => own(object, kind).act(action, value));

class ServiceWorkerRegistration extends Hidden {
  update() {
    return ask(this, "registration", "update").then(() => this);
  }
  unregister() {
    return ask(this, "registration", "unregister");
  }
  getNotifications(filter) {
    return attempt(() => {
      own(this, "registration");
      const { tag = "" } = dictionary(filter, "parameter 1");
      void String(tag);
      return [];
    });
  }
  showNotification(title) {
    return attempt(() => {
      own(this, "registration");
      void String(title);
      refuse(
        "Failed to execute 'showNotification' on 'ServiceWorkerRegistration': No notification permission has been granted for this origin."
      );
    });
  }
}
readable(
  ServiceWorkerRegistration,
  "registration",
  "installing",
  "waiting",
  "active",
  "scope",
  "updateViaCache",
  "navigationPreload",
  "pushManager",
  "cookies"
);
handlers(ServiceWorkerRegistration, "updatefound");

/** Pages load without a worker, so what this says is only kept. */
class NavigationPreloadManager {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  enable() {
    return ask(this, "navigationPreload", "preload", { enabled: true }).then(() => {});
  }
  disable() {
    return ask(this, "navigationPreload", "preload", { enabled: false }).then(() => {});
  }
  setHeaderValue(value) {
    return attempt(() => {
      const { act } = own(this, "navigationPreload");
      const text = String(value);
      if (/[\0\r\n]|[^\0-\xff]/.test(text)) {
        refuse(
          "Failed to execute 'setHeaderValue' on 'NavigationPreloadManager': The string provided to setHeaderValue ('" +
            `${text}') is not a valid HTTP header field value.`
        );
      }
      return act("preload", { headerValue: text }).then(() => {});
    });
  }
  getState() {
    return ask(this, "navigationPreload", "preload", {});
  }
}

class CookieStoreManager {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  subscribe(list) {
    return attempt(() => {
      const { act, scope } = own(this, "cookies");
      return act("cookies add", readSubscriptions(list, scope)).then(() => {});
    });
  }
  unsubscribe(list) {
    return attempt(() => {
      const { act, scope } = own(this, "cookies");
      return act("cookies remove", readSubscriptions(list, scope)).then(() => {});
    });
  }
  getSubscriptions() {
    return ask(this, "cookies", "cookies");
  }
}

const readSubscriptions = (list, scope) =>
  [...list].map((each) => {
    const { name, url = scope } = dictionary(each, "subscription");
    const full = new URL(String(url), scope).href;
    if (!full.startsWith(scope)) {
      refuse("URL is not within the scope of this service worker");
    }
    return name === undefined ? { url: full } : { name: String(name), url: full };
  });

class PushManager {
  constructor() {
    throw new TypeError("Illegal constructor");
  }
  static get supportedContentEncodings() {
    return Object.freeze(["aes128gcm", "aesgcm"]);
  }
  getSubscription() {
    return attempt(() => own(this, "pushManager") && null);
  }
  permissionState(options) {
    return attempt(() => {
      own(this, "pushManager");
      const { userVisibleOnly } = readPush(options);
      return userVisibleOnly ? "prompt" : "denied";
    });
  }
  /** There is no push service, so this is refused as by a user. */
  subscribe(options) {
    return attempt(() => {
      own(this, "pushManager");
      const { key } = readPush(options);
      if (key?.length !== 65 || key[0] !== 4) {
        wrong(
          "InvalidAccessError",
          "Failed to execute 'subscribe' on 'PushManager': The provided applicationServerKey is not valid."
        );
      }
      wrong("NotAllowedError", "Registration failed - permission denied");
    });
  }
}

/** Reads the options of a subscription. Gives the bytes of the key of the server. */
const readPush = (options) => {
  const { applicationServerKey: key, userVisibleOnly } = dictionary(
    options,
    "parameter 1"
  );
  return { userVisibleOnly: Boolean(userVisibleOnly), key: pushKey(key) };
};

const pushKey = (key) => {
  if (typeof key === "string") {
    try {
      const text = atob(key.replace(/-/g, "+").replace(/_/g, "/"));
      return Uint8Array.from(text, (each) => each.charCodeAt(0));
    } catch {
      return undefined;
    }
  }
  return ArrayBuffer.isView(key)
    ? new Uint8Array(key.buffer, key.byteOffset, key.byteLength)
    : key && new Uint8Array(key);
};

return web({
  _newView: newView,
  CookieStoreManager,
  NavigationPreloadManager,
  PushManager,
  ServiceWorker,
  ServiceWorkerRegistration
});
