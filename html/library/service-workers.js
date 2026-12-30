// Service workers for the pages of an app. A worker installs, activates, gets messages and
// serves the requests of the pages that it has claimed. Registrations last as long as the
// session, and pages get a worker only when it claims them: they load without one.
const peer = (...args) => host("peer", ...args);
const refuse = (message) => {
  throw new TypeError(message);
};
const wrong = (name, message) => {
  throw new DOMException(message, name);
};
const plain = (error) => ({
  message: String(error?.message ?? error),
  name: error?.name
});

/** What all windows know: the registrations by scope, the pages, and what waits. */
const shared = () =>
  (states.services ??= {
    clients: [],
    jobs: new Map(),
    next: 1,
    registrations: new Map(),
    waiting: []
  });

// ---- Workers

const describe = (worker) =>
  worker && { id: worker.id, state: worker.state, url: worker.url };

const places = (reg) => ({
  active: describe(reg.active),
  installing: describe(reg.installing),
  waiting: describe(reg.waiting)
});

/** Tells everybody who knows REG about its workers. */
function changed(reg, found = false) {
  const news = { ...places(reg), all: [...reg.workers].map(describe), found };
  for (const tell of reg.views) {
    tell(news);
  }
  for (const worker of [...reg.workers]) {
    if (worker.state === "redundant") {
      reg.workers.delete(worker);
    }
  }
}

function setState(reg, worker, state, found) {
  worker.state = state;
  if (state === "redundant") {
    worker.closed = true;
    worker.stop();
  }
  changed(reg, found);
}

/** Runs the script TEXT as a worker of REG. */
function start(reg, url, text) {
  const { type } = reg;
  const address = URL.createObjectURL(new Blob([text], { type: "text/javascript" }));
  const engine = new Worker(address, { type });
  const questions = new Map();
  const worker = {
    id: shared().next++,
    engine,
    ports: new Map(),
    state: "parsed",
    text,
    url
  };
  const { promise, reject, resolve } = deferred();
  const send = (message) => peer("transform frame", engine, 0, message);
  worker.tell = send;
  worker.ask = (action, value) =>
    new Promise((answer) => {
      const id = shared().next++;
      questions.set(id, answer);
      send({ action, id, value });
    });
  engine.onerror = () => {
    reject(
      new TypeError(
        `Failed to register a ServiceWorker for scope ('${reg.scope}') with script ('${url}'): ServiceWorker script evaluation failed`
      )
    );
    if (worker.state === "parsed") {
      URL.revokeObjectURL(address);
      worker.stop();
    }
  };
  peer(
    "service",
    engine,
    {
      ...places(reg),
      id: worker.id,
      url,
      scope: reg.scope,
      updateViaCache: reg.updateViaCache
    },
    ({ action, id, value }) =>
      task(() => {
        if (action === "ready") {
          URL.revokeObjectURL(address);
          resolve(worker);
        } else if (action === "answer") {
          questions.get(id)?.(value);
          questions.delete(id);
        } else if (!worker.closed) {
          act(reg, worker, action, value).then(
            (result) => send({ action: "answer", id, value: { result } }),
            (error) => send({ action: "answer", id, value: { error: plain(error) } })
          );
        }
      }),
    url
  );
  const tell = (news) => !worker.closed && send({ action: "change", value: news });
  worker.stop = () => {
    reg.views.delete(tell);
    for (const answer of questions.values()) {
      answer(false);
    }
    questions.clear();
    engine.terminate();
  };
  reg.views.add(tell);
  return promise;
}

/** The script at URL, if it may be the worker of SCOPE. */
async function load(url, scope) {
  const failedTo = `Failed to register a ServiceWorker for scope ('${scope}') with script ('${url}'): `;
  let response;
  try {
    response = await host(
      "request",
      new Request(url, { headers: { "Service-Worker": "script" } })
    );
  } catch {
    refuse(`${failedTo}An unknown error occurred when fetching the script.`);
  }
  if (!response.ok) {
    refuse(
      `${failedTo}A bad HTTP response code (${response.status}) was received when fetching the script.`
    );
  }
  const type = (response.headers.get("content-type") ?? "").split(";")[0].trim();
  if (!/^(text|application)\/(x-)?(java|ecma)script$/i.test(type)) {
    wrong(
      "SecurityError",
      `${failedTo}The script has an unsupported MIME type ('${type}').`
    );
  }
  const allowed = new URL(response.headers.get("service-worker-allowed") ?? "./", url);
  if (!new URL(scope).pathname.startsWith(allowed.pathname)) {
    wrong(
      "SecurityError",
      `${failedTo}The path of the provided scope ('${new URL(scope).pathname}') is not under the max scope allowed ('${allowed.pathname}').`
    );
  }
  return response.text();
}

const newest = ({ active, installing, waiting }) => installing ?? waiting ?? active;

/** Runs ACTION after what was asked before for SCOPE. */
function job(scope, action) {
  const { jobs } = shared();
  const result = (jobs.get(scope) ?? Promise.resolve()).then(action);
  jobs.set(
    scope,
    quiet(result.then(() => {})).catch(() => {})
  );
  return result;
}

/** Gives REG the worker with the script at URL, unless that is what it has. */
async function renew(reg, url) {
  const text = await load(url, reg.scope);
  const known = newest(reg);
  if (known?.url === url && known.text === text) {
    return;
  }
  const worker = await start(reg, url, text);
  reg.workers.add(worker);
  shared().registrations.set(reg.scope, reg);
  reg.installing = worker;
  setState(reg, worker, "installing", true);
  reg.busy = install(reg, worker);
}

async function install(reg, worker) {
  const done = await worker.ask("install");
  if (worker.closed) {
    return;
  }
  reg.installing = null;
  if (!done) {
    setState(reg, worker, "redundant");
    if (!newest(reg)) {
      shared().registrations.delete(reg.scope);
    }
    return;
  }
  const { waiting } = reg;
  reg.waiting = worker;
  setState(reg, worker, "installed");
  if (waiting) {
    setState(reg, waiting, "redundant");
  }
  await activate(reg);
}

const controlled = (reg) =>
  shared().clients.filter(
    (client) => client.registration === reg && !client.window.closed
  );

async function activate(reg) {
  const { active, waiting } = reg;
  if (!waiting || (active && !waiting.skip && controlled(reg).length)) {
    return;
  }
  reg.active = waiting;
  reg.waiting = null;
  setState(reg, waiting, "activating");
  if (active) {
    setState(reg, active, "redundant");
  }
  controlled(reg).forEach((client) => client.controllerChanged?.());
  shared()
    .waiting.splice(0)
    .forEach((look) => look());
  await waiting.ask("activate");
  if (!waiting.closed) {
    setState(reg, waiting, "activated");
  }
}

// ---- Pages

/** The pages of the app that this origin may see. */
function pages() {
  const { clients } = shared();
  const found = [];
  const visit = (page) => {
    try {
      if (page.location.origin === location.origin) {
        let client = clients.find((each) => each.window === page);
        if (!client) {
          client = { id: crypto.randomUUID(), window: page };
          clients.push(client);
        }
        found.push(client);
      }
      for (let i = 0; i < page.frames.length; i++) {
        visit(page.frames[i]);
      }
    } catch {
      // It belongs to another origin.
    }
  };
  visit(window.top);
  return found;
}

const describePage = ({ id, window: page }) => ({
  focused: page.document.hasFocus(),
  frameType: page === page.top ? "top-level" : "nested",
  id,
  type: "window",
  url: page.document.URL,
  visibilityState: page.document.visibilityState
});

/** Does for a page or for the worker FROM of REG what one of them asks for. */
async function act(reg, from, action, value) {
  switch (action) {
    case "post": {
      const { data, id, ports = [] } = value;
      const worker = [...reg.workers].find((each) => each.id === id);
      const numbers = ports.map((port) => {
        const number = shared().next++;
        worker?.ports.set(number, port);
        port.onmessage = ({ data: message }) =>
          worker?.tell({ action: "port", id: number, value: message });
        return number;
      });
      const source = from ? undefined : describePage(value.page);
      worker?.tell({ action: "message", ports: numbers, source, value: data });
      return undefined;
    }
    case "port":
      from.ports.get(value.id)?.postMessage(value.data);
      return undefined;
    case "update": {
      const known = newest(reg);
      if (reg.gone || !known) {
        refuse(
          `Failed to update a ServiceWorker for scope ('${reg.scope}') with script ('Unknown'): Not found`
        );
      }
      if (from) {
        quiet(job(reg.scope, () => renew(reg, known.url)));
        return undefined;
      }
      return job(reg.scope, () => renew(reg, known.url));
    }
    case "unregister":
      return job(reg.scope, () => {
        if (reg.gone) {
          return false;
        }
        reg.gone = true;
        shared().registrations.delete(reg.scope);
        if (!controlled(reg).length) {
          for (const place of ["installing", "waiting", "active"]) {
            const worker = reg[place];
            reg[place] = null;
            if (worker) {
              setState(reg, worker, "redundant");
            }
          }
        }
        return true;
      });
    case "preload":
      if (Object.keys(value).length) {
        if (!reg.active) {
          wrong(
            "InvalidStateError",
            "Failed to change the navigation preload: there is no active worker."
          );
        }
        Object.assign(reg.preload, value);
      }
      return { ...reg.preload };
    case "cookies":
      return reg.cookies.map((each) => ({ ...each }));
    case "cookies add":
      for (const each of value) {
        if (
          !reg.cookies.some(
            (known) => known.name === each.name && known.url === each.url
          )
        ) {
          reg.cookies.push(each);
        }
      }
      watchCookies();
      return undefined;
    case "cookies remove":
      reg.cookies = reg.cookies.filter(
        (known) =>
          !value.some((each) => known.name === each.name && known.url === each.url)
      );
      return undefined;
    case "skip waiting":
      from.skip = true;
      if (reg.waiting === from) {
        quiet(activate(reg));
      }
      return undefined;
    case "claim":
      if (from !== reg.active) {
        wrong(
          "InvalidStateError",
          "Failed to execute 'claim' on 'Clients': Only the active worker can claim clients."
        );
      }
      for (const client of pages()) {
        if (
          client.registration !== reg &&
          findRegistration(client.window.document.URL) === reg
        ) {
          client.registration = reg;
          controlPage(client);
        }
      }
      return undefined;
    case "clients":
      return value.type === "window" || value.type === "all"
        ? pages()
            .filter(
              (client) => value.includeUncontrolled || client.registration === reg
            )
            .map(describePage)
        : [];
    case "client":
      return pages()
        .filter(({ id }) => id === value)
        .map(describePage)[0];
    case "post to client":
      pages()
        .find(({ id }) => id === value.id)
        ?.receive?.(reg, from, value.data);
      return undefined;
    default:
      return wrong("NotSupportedError", `The service worker asks for '${action}'.`);
  }
}

let watching = false;
/** Tells the workers about the cookies that they want to know of. */
function watchCookies() {
  if (watching) {
    return;
  }
  watching = true;
  cookieStore.addEventListener("change", ({ changed: set, deleted }) => {
    for (const { active, cookies } of shared().registrations.values()) {
      const wanted = ({ name }) =>
        cookies.some((each) => each.name === undefined || each.name === name);
      const news = { changed: set.filter(wanted), deleted: deleted.filter(wanted) };
      if (active && news.changed.length + news.deleted.length) {
        active.ask("cookiechange", {
          changed: news.changed.map((cookie) => ({ ...cookie })),
          deleted: news.deleted.map((cookie) => ({ ...cookie }))
        });
      }
    }
  });
}

/** The registration with the longest scope that ADDRESS is in. */
function findRegistration(address) {
  let best;
  for (const reg of shared().registrations.values()) {
    if (
      address.startsWith(reg.scope) &&
      reg.scope.length > (best?.scope.length ?? 0) &&
      newest(reg)
    ) {
      best = reg;
    }
  }
  return best;
}

/** Lets the active worker of its registration answer the requests of CLIENT. */
function controlPage(client) {
  host("control", client.window.document, async (request) => {
    const { active } = client.registration;
    const { cache, credentials, destination, integrity, method, mode, redirect, url } =
      request;
    const body = ["GET", "HEAD"].includes(method)
      ? undefined
      : new Uint8Array(await request.clone().arrayBuffer());
    const answer =
      active &&
      (await active.ask("fetch", {
        clientId: client.id,
        init: {
          body,
          cache,
          credentials,
          headers: [...request.headers],
          integrity,
          method,
          mode: mode === "navigate" ? "same-origin" : mode,
          redirect
        },
        destination,
        url
      }));
    if (!answer) {
      return host("request", request);
    }
    if (!answer.status) {
      throw new TypeError("Failed to fetch");
    }
    const { bytes, headers, status, statusText } = answer;
    return new Response([101, 204, 205, 304].includes(status) ? null : bytes, {
      headers,
      status,
      statusText
    });
  });
  client.controllerChanged?.();
}

// ---- navigator.serviceWorker

const views = new Map();

function viewOf(reg) {
  let view = views.get(reg);
  if (!view) {
    view = host("library", "_newView")(reg, (action, value) =>
      act(reg, undefined, action, action === "post" ? { ...value, page: me() } : value)
    );
    view.set(places(reg));
    reg.views.add((news) => task(() => view.change(news)));
    views.set(reg, view);
  }
  return view;
}

const me = () => pages().find((client) => client.window === window);

class ServiceWorkerContainer extends Hidden {
  get controller() {
    own(this, "workers");
    const { registration } = me() ?? {};
    return registration?.active
      ? viewOf(registration).worker(describe(registration.active))
      : null;
  }
  get ready() {
    const state = own(this, "workers");
    if (!state.ready) {
      state.ready = new Promise((resolve) => {
        const look = () => {
          const reg = findRegistration(document.URL);
          if (reg?.active) {
            resolve(viewOf(reg).object);
          } else {
            shared().waiting.push(look);
          }
        };
        look();
      });
    }
    return state.ready;
  }
  register(script, options) {
    return attempt(() => {
      own(this, "workers");
      const {
        scope,
        type: kind = "classic",
        updateViaCache: cache = "imports"
      } = dictionary(options, "parameter 2");
      const type = String(kind);
      const updateViaCache = String(cache);
      if (!["classic", "module"].includes(type)) {
        refuse(
          `The provided value '${type}' is not a valid enum value of type WorkerType.`
        );
      }
      if (!["imports", "all", "none"].includes(updateViaCache)) {
        refuse(
          `The provided value '${updateViaCache}' is not a valid enum value of type ServiceWorkerUpdateViaCache.`
        );
      }
      const url = new URL(String(script), document.baseURI);
      url.hash = "";
      const place =
        scope === undefined
          ? new URL("./", url)
          : new URL(String(scope), document.baseURI);
      place.hash = "";
      for (const [what, { protocol }] of [
        ["script", url],
        ["scope", place]
      ]) {
        if (!/^https?:$/.test(protocol)) {
          refuse(
            `Failed to register a ServiceWorker: The URL protocol of the ${what} ('${what === "script" ? url : place}') is not supported.`
          );
        }
      }
      for (const [what, { origin }] of [
        ["scriptURL", url],
        ["scope", place]
      ]) {
        if (origin !== location.origin) {
          wrong(
            "SecurityError",
            `Failed to register a ServiceWorker: The origin of the provided ${what} ('${origin}') does not match the current origin ('${location.origin}').`
          );
        }
      }
      return job(place.href, async () => {
        const known = shared().registrations.get(place.href);
        const reg = known ?? {
          active: null,
          cookies: [],
          installing: null,
          preload: { enabled: false, headerValue: "true" },
          scope: place.href,
          views: new Set(),
          waiting: null,
          workers: new Set()
        };
        const same = reg.type === type && reg.updateViaCache === updateViaCache;
        Object.assign(reg, { type, updateViaCache });
        if (!known || !same || newest(reg)?.url !== url.href) {
          await renew(reg, url.href);
        }
        return viewOf(reg).object;
      });
    });
  }
  getRegistration(address = "") {
    return attempt(() => {
      own(this, "workers");
      const url = new URL(String(address), document.baseURI);
      if (url.origin !== location.origin) {
        wrong(
          "SecurityError",
          `Failed to get a ServiceWorkerRegistration: The origin of the provided documentURL ('${url.origin}') does not match the current origin ('${location.origin}').`
        );
      }
      const reg = findRegistration(url.href);
      return reg && viewOf(reg).object;
    });
  }
  getRegistrations() {
    return attempt(() => {
      own(this, "workers");
      return [...shared().registrations.values()].map((reg) => viewOf(reg).object);
    });
  }
  startMessages() {
    own(this, "workers");
  }
}
handlers(ServiceWorkerContainer, "controllerchange", "message", "messageerror");

const container = create(ServiceWorkerContainer, { kind: "workers" });
first.push(() => {
  const page = me();
  if (!page) {
    return;
  }
  page.receive = (reg, worker, data) =>
    task(() =>
      dispatch(
        container,
        new MessageEvent("message", {
          data,
          origin: location.origin,
          source: viewOf(reg).worker(describe(worker))
        })
      )
    );
  page.controllerChanged = () =>
    task(() => dispatch(container, new Event("controllerchange")));
});

return web({
  _serviceWorker: container,
  ServiceWorkerContainer
});
