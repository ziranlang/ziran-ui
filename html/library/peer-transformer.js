// What a worker gets for a transform of peer-connection.js. The frames of a sender or of a
// receiver come from the page, and what the script writes goes back there.
class RTCRtpScriptTransformer {
  constructor(secret) {
    if (secret !== SECRET) {
      throw new TypeError("Illegal constructor");
    }
  }
  generateKeyFrame(rid) {
    return attempt(() => {
      own(this, "transformer").send("key", rid);
    });
  }
  sendKeyFrameRequest() {
    return attempt(() => {
      own(this, "transformer").send("request");
    });
  }
}
readable(RTCRtpScriptTransformer, "transformer", "options", "readable", "writable");

class RTCTransformEvent extends Event {
  constructor(type, init) {
    super(type, init);
    states.set(this, { kind: "transform event", transformer: init?.transformer });
  }
}
readable(RTCTransformEvent, "transform event", "transformer");

const MOST_FRAMES = 200;

/** Tells the worker with SCOPE about a transform. Gives the function that takes frames. */
function _startTransformer(scope, options, send) {
  const transformer = new RTCRtpScriptTransformer(SECRET);
  let frames;
  const input = new ReadableStream(
    {
      start(controller) {
        frames = controller;
      }
    },
    { highWaterMark: 0 }
  );
  const output = new WritableStream({
    write(frame) {
      send("frame", frame);
    }
  });
  states.set(transformer, {
    kind: "transformer",
    options,
    readable: input,
    send,
    writable: output
  });
  task(() => dispatch(scope, new RTCTransformEvent("rtctransform", { transformer })));
  return (frame) => {
    // A script that does not read any more must not fill the memory.
    if (frames.desiredSize > -MOST_FRAMES) {
      frames.enqueue(frame);
    }
  };
}

return web({
  RTCRtpScriptTransformer,
  RTCTransformEvent,
  _startTransformer
});
