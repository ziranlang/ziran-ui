/* What library/peer-connection.js needs from the engine: the network, encryption,
 * tracks that show and play what comes in, and encoded frames that workers can change.
 */
#include "dom_peer_socket.h"
#include "dom_peer_dtls.h"

/* ---- Encoded frames */

enum { FRAME_DATA, FRAME_METADATA, FRAME_TIME, FRAME_TYPE, FRAME_SLOTS };

static const char *const peer_frames[] = {"RTCEncodedVideoFrame",
                                          "RTCEncodedAudioFrame"};

/* A frame can come from the runtime of a worker, whose key for the hidden state is its
 * own. So this knows the keys of all runtimes on this thread. They are only compared.
 */
static _Thread_local struct {
  ZxValue *keys;
  size_t count;
} frame_keys;

static ZxValue peer_frame_state(ZxRuntime *r, ZxValue value, int kind) {
  ZxValue name = value.type == ZX_OBJECT
                     ? zx_call(r, zx_builtin(r, ZX_BUILTIN_STATE_NAME), &value, 1)
                     : zx_void();
  if (!zx_same_value(name, zx_utf8(r, peer_frames[kind]))) {
    return zx_void();
  }
  for (size_t i = frame_keys.count; i > 0; i--) {
    ZxValue args[] = {value, frame_keys.keys[i - 1]};
    ZxValue state = zx_call(r, zx_builtin(r, ZX_BUILTIN_STATE_GET), args, 2);
    if (state.type == ZX_ARRAY) {
      return state;
    }
  }
  return zx_void();
}

static ZxValue new_peer_frame(ZxRuntime *r, int kind, ZxValue state) {
  return webidl_instance(r, HOST_PEER_VIDEO_KEY + kind, peer_frames[kind], state,
                         class_prototype(r, class_fields(r), peer_frames[kind]));
}

/* The copy of an encoded frame for a message, or nothing for another object. */
static ZxValue copy_peer_frame(ZxRuntime *r, ZxValue source, ZxValue seen,
                               unsigned depth, int copy_strings) {
  for (int kind = 0; kind < 2; kind++) {
    ZxValue state = peer_frame_state(r, source, kind);
    if (state.type == ZX_ARRAY) {
      return new_peer_frame(r, kind,
                            clone_item(r, state, seen, depth + 1, copy_strings));
    }
  }
  return zx_void();
}

static const char *const frame_props[] = {"data", NULL, "timestamp", "type"};

static ZxValue peer_frame_member(ZxRuntime *r, ZxValue fn, const ZxValue *args,
                                 size_t count) {
  (void)fn;
  (void)count;
  int code = (int)args[0].number, slot = code % FRAME_SLOTS;
  ZxValue *call = args[1].heap->items;
  ZxValue *state =
      webidl_state(r, call[0], HOST_PEER_VIDEO_KEY + code / FRAME_SLOTS).heap->items;
  if (slot == FRAME_METADATA) {
    return clone_value(r, state[slot]);
  }
  if (args[1].heap->length > 1 && slot == FRAME_DATA) {
    if (!zx_buffer_fixed_private(call[1]) || !zx_buffer_attached(call[1])) {
      dom_exception(r, "TypeError", "The data of a frame is an ArrayBuffer.");
    }
    state[slot] = call[1];
  }
  return state[slot];
}

static void peer_frame_globals(ZxRuntime *r, ZxValue fields) {
  for (int kind = 0; kind < 2; kind++) {
    ZxValue key = host_state(r).heap->items[HOST_PEER_VIDEO_KEY + kind];
    size_t known = 0;
    while (known < frame_keys.count && frame_keys.keys[known].heap != key.heap) {
      known++;
    }
    if (known == frame_keys.count) {
      frame_keys.keys = realloc(frame_keys.keys, (known + 1) * sizeof *frame_keys.keys);
      if (!frame_keys.keys) {
        zx_error("out of memory");
      }
      frame_keys.keys[frame_keys.count++] = key;
    }
    ZxValue proto = webidl_interface(r, fields, peer_frames[kind]);
    for (int slot = 0; slot < FRAME_SLOTS - kind; slot++) {
      if (slot != FRAME_METADATA) {
        om_accessor(r, proto, frame_props[slot], peer_frame_member,
                    kind * FRAME_SLOTS + slot, slot == FRAME_DATA);
      }
    }
    om_method(r, proto, "getMetadata", peer_frame_member,
              zx_number(kind * FRAME_SLOTS + FRAME_METADATA), 0);
  }
}

/* frame(whether it is sound, bytes, metadata, time, type) */
static ZxValue make_peer_frame(ZxRuntime *r, const ZxValue *args) {
  ZxValue state[] = {field(r, codec_snapshot(r, args[1], 0, zx_void()), "buffer"),
                     args[2], args[3], args[4]};
  return new_peer_frame(r, zx_truth(args[0]), zx_array(r, state, FRAME_SLOTS));
}

/* bytes(frame): what it holds now, after a script may have changed it */
static ZxValue peer_frame_bytes(ZxRuntime *r, ZxValue frame) {
  for (int kind = 0; kind < 2; kind++) {
    ZxValue state = peer_frame_state(r, frame, kind);
    if (state.type == ZX_ARRAY) {
      return zx_buffer_attached(state.heap->items[FRAME_DATA])
                 ? codec_view(r, state.heap->items[FRAME_DATA], 0)
                 : zx_void();
    }
  }
  return zx_void();
}

/* ---- Tracks for what comes in */

/* picture track(canvas): what a script of the engine draws on CANVAS. */
static ZxValue peer_picture_track(ZxRuntime *r, ZxValue canvas) {
  Canvas *source = canvas_source(r, canvas);
  ZxValue data = own_fields(r);
  put(r, data, "remote", zx_boolean(1));
  put(r, data, "canvas", source->owner);
  put(r, data, "width", zx_number(source->width));
  put(r, data, "height", zx_number(source->height));
  put(r, data, "rate", zx_number(60));
  put(r, data, "settings", zx_object(r, NULL, NULL, 0));
  ZxValue track =
      make_track(r, class_fields(r), "MediaStreamTrack", data, "video", zx_void());
  put(r, data, "muted", zx_boolean(1));
  return track;
}

static ZxValue peer_sound_track(ZxRuntime *r) {
  ZxValue track =
      make_audio_track(r, audio_ring(r, 48000), zx_utf8(r, "remote audio"), zx_void());
  put(r, track_data(r, track), "muted", zx_boolean(1));
  return track;
}

/* size(track, width, height): all copies of the track share the settings. */
static void size_peer_track(ZxRuntime *r, const ZxValue *args) {
  ZxValue data = track_data(r, args[0]), settings = field(r, data, "settings");
  put(r, data, "width", args[1]);
  put(r, data, "height", args[2]);
  put(r, settings, "aspectRatio", zx_number(args[1].number / args[2].number));
  put(r, settings, "frameRate", zx_number(60));
  put(r, settings, "height", args[2]);
  put(r, settings, "width", args[1]);
}

/* end(track): what stopped at its source. */
static void end_peer_track(ZxRuntime *r, ZxValue track) {
  ZxValue data = track_data(r, track), canvas = field(r, data, "canvas");
  put(r, data, "ended", zx_boolean(1));
  if (canvas.type != ZX_VOID) {
    put(r, data, "frame", zx_void());
    canvas_changed(r, canvas_source(r, canvas), data);
  }
}

/* sound(track, samples for two speakers) */
static void write_peer_sound(ZxRuntime *r, const ZxValue *args) {
  AudioRing *ring =
      zx_userdata_data(field(r, track_data(r, args[0]), "source"), &audio_ring_class);
  int kind;
  size_t length = 0;
  const float *samples = zx_numeric_elements(args[1], &kind, &length);
  for (size_t i = 0; ring && i + 1 < length; i += 2) {
    audio_ring_write(ring, samples + i);
  }
}

/* ---- Transforms in workers */

/* The hidden page of a worker, in which the scripts of the engine run. */
static Node *worker_page(ZxRuntime *r) {
  ZxValue *slot = &host_state(r).heap->items[HOST_WORKER_PAGE];
  WorkerRealm *w = r->host;
  if (slot->type == ZX_VOID) {
    int nonblocking = r->nonblocking_agent;
    DocumentLoad load = {0};
    *slot = allocate_node(r, HTML_DOCUMENT)->self;
    unwrap(*slot)->address = field(r, field(r, w->scope, "location"), "href");
    create_window(r, unwrap(*slot), zx_void(), &load);
    r->nonblocking_agent = nonblocking;
  }
  return unwrap(*slot);
}

/* The names of pages that workers have too. */
static const char *const worker_names[] = {"ReadableStream",
                                           "ReadableStreamDefaultReader",
                                           "ReadableStreamBYOBReader",
                                           "WritableStream",
                                           "WritableStreamDefaultWriter",
                                           "TransformStream",
                                           "ByteLengthQueuingStrategy",
                                           "CountQueuingStrategy",
                                           "RTCTransformEvent",
                                           "RTCRtpScriptTransformer",
                                           "fetch",
                                           "Headers",
                                           "Request",
                                           "Response",
                                           "FormData",
                                           "File",
                                           "FileReader",
                                           "URLSearchParams",
                                           "URLPattern",
                                           "atob",
                                           "btoa",
                                           "caches",
                                           "Cache",
                                           "CacheStorage",
                                           "indexedDB",
                                           "IDBKeyRange",
                                           "IDBCursor",
                                           "IDBCursorWithValue",
                                           "IDBDatabase",
                                           "IDBFactory",
                                           "IDBIndex",
                                           "IDBObjectStore",
                                           "IDBOpenDBRequest",
                                           "IDBRequest",
                                           "IDBTransaction",
                                           "IDBVersionChangeEvent",
                                           "cookieStore",
                                           "CookieStore",
                                           "TextEncoderStream",
                                           "TextDecoderStream",
                                           "CompressionStream",
                                           "DecompressionStream",
                                           "ReadableStreamDefaultController",
                                           "ReadableByteStreamController",
                                           "ReadableStreamBYOBRequest",
                                           "WritableStreamDefaultController",
                                           "TransformStreamDefaultController",
                                           "WebSocket",
                                           "XMLHttpRequest",
                                           "BroadcastChannel",
                                           "MediaSource",
                                           "MediaSourceHandle"};

/* Gives a worker what pages have when it first asks for one of the names. */
static ZxValue worker_page_value(ZxRuntime *r, ZxValue fn, const ZxValue *args,
                                 size_t count) {
  int i = (int)fn.heap->items[0].number;
  WorkerRealm *w = r->host;
  ZxValue value = count ? args[0] : zx_void(), key = zx_utf8(r, worker_names[i]);
  if (!count) {
    HeldHeap held = hold_heap(r);
    value = zx_get(r, worker_page(r)->window, key);
    release_heap(r, held);
  }
  define_with(r, w->scope, key, property_of(r, value, 1, 0));
  return value;
}

static void worker_page_globals(ZxRuntime *r, ZxValue scope) {
  for (int i = 0; i < (int)(sizeof worker_names / sizeof *worker_names); i++) {
    ZxValue desc = zx_object(r, NULL, NULL, 0), index = zx_number(i),
            access = zx_native_closure(r, worker_page_value, &index, 1);
    put(r, desc, "get", access);
    put(r, desc, "set", access);
    put(r, desc, "configurable", zx_boolean(1));
    define_with(r, scope, zx_utf8(r, worker_names[i]), desc);
  }
}

/* What a transformer of a worker sends goes to the page that made the transform. */
static ZxValue relay_transform(ZxRuntime *r, ZxValue fn, const ZxValue *args,
                               size_t count) {
  WorkerRealm *w = r->host;
  if (worker_closed(w) || w->agent) {
    return zx_void();
  }
  ZxRuntime *owner = w->owner;
  ZxValue live[] = {zx_array(owner, NULL, 0), zx_void()};
  HeldHeap held = hold_heap(owner);
  for (size_t i = 0; i < count; i++) {
    push(owner, live[0], worker_copy(owner, worker_pack(r, args[i])));
  }
  ZxValue call = w->relays.heap->items[(size_t)fn.heap->items[0].number];
  zx_protected_call(owner, call, live[0].heap->items, count, &live[1]);
  release_heap(owner, held);
  return zx_void();
}

/* Calls the library function NAME in the worker with OPTIONS and with a function that
 * sends to RECEIVE. What it gives takes what is sent to the place that this gives. */
static ZxValue start_relay(WorkerRealm *w, const char *name, ZxValue options,
                           ZxValue receive) {
  ZxRuntime *r = w->owner, *child = &w->runtime;
  if (w->relays.type != ZX_ARRAY) {
    w->relays = zx_array(r, NULL, 0);
  }
  ZxValue place = zx_number((double)w->relays.heap->length), result;
  push(r, w->relays, receive);
  HeldHeap held = hold_heap(child);
  Node *page = worker_page(child);
  ZxValue all = field(child, page->self, "[[transforms]]");
  if (all.type != ZX_ARRAY) {
    all = zx_array(child, NULL, 0);
    put(child, page->self, "[[transforms]]", all);
  }
  ZxValue call[] = {w->scope, worker_copy(child, worker_pack(r, options)),
                    zx_native_closure(child, relay_transform, &place, 1)};
  int done =
      zx_protected_call(child, library_value(child, page, name), call, 3, &result);
  push(child, all, done ? result : zx_void());
  release_heap(child, held);
  return done ? place : zx_null();
}

/* transform(worker, options, receive): the place of the transform in the worker,
 * nothing while that has not started, or null when it is gone. */
static ZxValue start_transform(ZxRuntime *r, const ZxValue *args) {
  WorkerRealm *w =
      zx_userdata_data(media_private(r, args[0], HOST_WORKER_KEY), &worker_class);
  if (!w || worker_closed(w) || w->agent) {
    return zx_null();
  }
  if (!w->entered) {
    return zx_void();
  }
  ZxValue place = start_relay(w, "_startTransformer", args[1], args[2]);
  schedule_worker(w, 0);
  return place;
}

/* service(worker, options, receive, address): makes a worker that has not started yet
 * the service worker with the script at ADDRESS. Its place for messages is 0. */
static void make_service(ZxRuntime *r, const ZxValue *args) {
  WorkerRealm *w =
      zx_userdata_data(media_private(r, args[0], HOST_WORKER_KEY), &worker_class);
  w->service = zx_array(r, args + 1, 2);
  w->url = args[3];
}

/* Gives a service worker its globals at the start of its script, which has just made
 * those of every worker. */
static void start_service(ZxRuntime *r) {
  WorkerRealm *w = r->host;
  if (w->service.type == ZX_ARRAY) {
    ZxValue *service = w->service.heap->items;
    w->service = zx_void();
    if (start_relay(w, "_startService", service[0], service[1]).type == ZX_NULL) {
      report_worker_error(w, zx_utf8(w->owner, "cannot start the service worker"));
    }
  }
}

/* transform frame(worker, place, frame): whether the worker has it. */
static ZxValue send_to_transform(ZxRuntime *r, const ZxValue *args) {
  WorkerRealm *w =
      zx_userdata_data(media_private(r, args[0], HOST_WORKER_KEY), &worker_class);
  if (!w || worker_closed(w) || w->agent) {
    return zx_boolean(0);
  }
  ZxRuntime *child = &w->runtime;
  HeldHeap held = hold_heap(child);
  ZxValue all = field(child, worker_page(child)->self, "[[transforms]]");
  ZxValue frame = worker_copy(child, worker_pack(r, args[2])), result;
  int done = zx_protected_call(child, all.heap->items[(size_t)args[1].number], &frame,
                               1, &result);
  release_heap(child, held);
  schedule_worker(w, 0);
  return zx_boolean(done);
}

/* peer(action, …) */
static ZxValue run_peer(ZxRuntime *r, const ZxValue *args) {
  char action[64];
  member_name(*args++, action);
  if (!strcmp(action, "send")) {
    return send_datagram(r, args);
  }
  if (!strcmp(action, "read")) {
    return read_datagrams(r, args[0]);
  }
  if (!strcmp(action, "srtp packet")) {
    return run_srtp(r, args);
  }
  if (!strcmp(action, "step")) {
    return step_dtls(r, args);
  }
  if (!strcmp(action, "write")) {
    return write_dtls(r, args);
  }
  if (!strcmp(action, "sum")) {
    return peer_sum(r, args);
  }
  if (!strcmp(action, "hash")) {
    return peer_hash(r, args);
  }
  if (!strcmp(action, "addresses")) {
    return peer_addresses(r);
  }
  if (!strcmp(action, "open")) {
    return open_peer_socket(r, args[0]);
  }
  if (!strcmp(action, "close")) {
    PeerSocket *s = peer_socket(args[0]);
    close(s->fd);
    s->fd = -1;
    return zx_void();
  }
  if (!strcmp(action, "lookup")) {
    return start_lookup(r, args[0]);
  }
  if (!strcmp(action, "found")) {
    return read_lookup(r, args[0]);
  }
  if (!strcmp(action, "certificate")) {
    return new_peer_certificate(r, args);
  }
  if (!strcmp(action, "fingerprint")) {
    return peer_fingerprint(r, args[0]);
  }
  if (!strcmp(action, "dtls")) {
    return open_dtls(r, args);
  }
  if (!strcmp(action, "info")) {
    return read_dtls(r, args[0]);
  }
  if (!strcmp(action, "srtp")) {
    return open_srtp(r, args[0]);
  }
  if (!strcmp(action, "frame")) {
    return make_peer_frame(r, args);
  }
  if (!strcmp(action, "bytes")) {
    return peer_frame_bytes(r, args[0]);
  }
  if (!strcmp(action, "transform")) {
    return start_transform(r, args);
  }
  if (!strcmp(action, "service")) {
    make_service(r, args);
    return zx_void();
  }
  if (!strcmp(action, "transform frame")) {
    return send_to_transform(r, args);
  }
  if (!strcmp(action, "picture track")) {
    return peer_picture_track(r, args[0]);
  }
  if (!strcmp(action, "sound track")) {
    return peer_sound_track(r);
  }
  if (!strcmp(action, "muted")) {
    put(r, track_data(r, args[0]), "muted", args[1]);
  } else if (!strcmp(action, "name")) {
    put(r, track_data(r, args[0]), "id", args[1]);
  } else if (!strcmp(action, "name stream")) {
    put(r, media_private(r, args[0], HOST_MEDIA_STREAM_KEY), "id", args[1]);
  } else if (!strcmp(action, "size")) {
    size_peer_track(r, args);
  } else if (!strcmp(action, "arrival")) {
    put(r, track_data(r, args[0]), "arrival", args[1]);
  } else if (!strcmp(action, "end")) {
    end_peer_track(r, args[0]);
  } else if (!strcmp(action, "sound")) {
    write_peer_sound(r, args);
  }
  return zx_void();
}
