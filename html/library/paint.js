// When a page first shows something, and the largest thing it has shown so far. The engine asks
// for _watchPaint when a page observes one of these.
const SHOWN = [
  "name",
  "entryType",
  "startTime",
  "duration",
  "paintTime",
  "presentationTime"
];
const TIMED = [
  "name",
  "entryType",
  "startTime",
  "duration",
  "processingStart",
  "processingEnd",
  "cancelable",
  "interactionId"
];
const LARGEST = ["size", "renderTime", "loadTime", "id", "url"];

function hidden() {
  throw new TypeError("Illegal constructor");
}

class PerformancePaintTiming {
  constructor() {
    hidden();
  }
  toJSON() {
    const state = own(this, "paint");
    return Object.fromEntries(SHOWN.map((name) => [name, state[name]]));
  }
}

class LargestContentfulPaint {
  constructor() {
    hidden();
  }
  toJSON() {
    const state = own(this, "largest");
    return Object.fromEntries(
      [...SHOWN, ...LARGEST].map((name) => [name, state[name]])
    );
  }
}

class PerformanceEventTiming {
  constructor() {
    hidden();
  }
  toJSON() {
    const state = own(this, "input");
    return Object.fromEntries(TIMED.map((name) => [name, state[name]]));
  }
}
readable(PerformanceEventTiming, "input", ...TIMED, "target");
readable(PerformancePaintTiming, "paint", ...SHOWN);
readable(LargestContentfulPaint, "largest", ...SHOWN, ...LARGEST, "element");
for (const Class of [
  PerformanceEventTiming,
  PerformancePaintTiming,
  LargestContentfulPaint
]) {
  Object.setPrototypeOf(Class.prototype, PerformanceEntry.prototype);
}

let contentful = false;
let largest = 0;
let waiting = false;
let watched = false;

/** The visible area of ELEMENT with text or a picture of its own, or 0. */
function area(element) {
  const picture = element.localName === "img";
  if (
    picture
      ? !element.complete || !element.naturalWidth
      : ![...element.childNodes].some((node) => node.nodeType === 3 && node.data.trim())
  ) {
    return 0;
  }
  const { width, height } = element.getBoundingClientRect();
  if (getComputedStyle(element).visibility !== "visible") {
    return 0;
  }
  // A picture that is shown larger than it is has no more to show.
  return picture
    ? Math.min(width * height, element.naturalWidth * element.naturalHeight)
    : width * height;
}

function look() {
  waiting = false;
  const now = performance.now();
  const times = { startTime: now, duration: 0, paintTime: now, presentationTime: now };
  let found;
  for (const element of document.body?.querySelectorAll("*") ?? []) {
    const size = Math.round(area(element));
    if (size > largest) {
      largest = size;
      found = element;
    }
  }
  if (!found) {
    return;
  }
  if (!contentful) {
    contentful = true;
    for (const name of ["first-paint", "first-contentful-paint"]) {
      host("timing", { kind: "paint", name, entryType: "paint", ...times });
    }
  }
  const picture = found.localName === "img";
  const url = picture ? found.currentSrc || found.src : "";
  host("timing", {
    kind: "largest",
    name: "",
    entryType: "largest-contentful-paint",
    ...times,
    size: largest,
    renderTime: now,
    loadTime: picture ? now : 0,
    id: found.id,
    url: url.startsWith("data:") ? url.slice(0, 100) : url,
    element: found
  });
}

function wait() {
  if (!waiting) {
    waiting = true;
    requestAnimationFrame(look);
  }
}

let interactions = Math.floor(Math.random() * 9900) + 100;

/** An entry of TYPE for the input EVENT, whose handlers ran from START to END. */
function timeInput(type, event, start, end, duration) {
  interactions += 7;
  host(
    "timing",
    make(PerformanceEventTiming, {
      kind: "input",
      name: event.type,
      entryType: type,
      startTime: Math.min(event.timeStamp, start),
      duration,
      processingStart: start,
      processingEnd: end,
      cancelable: event.cancelable,
      interactionId: interactions,
      target: event.target
    })
  );
}

return web({
  LargestContentfulPaint,
  PerformanceEventTiming,
  PerformancePaintTiming,
  _timeInput: timeInput,
  // The first reader creates the wrapper in its realm. Later observers and
  // performance.getEntriesByType share that same object on the timeline.
  _paintEntry(record) {
    if (Object.hasOwn(record, "self")) {
      return record.self;
    }
    return make(
      record.kind === "paint" ? PerformancePaintTiming : LargestContentfulPaint,
      record
    );
  },
  _watchPaint() {
    if (!watched) {
      watched = true;
      new MutationObserver(wait).observe(document, {
        childList: true,
        characterData: true,
        subtree: true
      });
      document.addEventListener("load", wait, true);
      wait();
    }
  }
});
