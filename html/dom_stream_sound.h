/* The sound of a stream that a media element shows: all its audio tracks together, for
 * as long as the element plays. An element without a picture gets its clock from here
 * too. */
#define STREAM_TICK_MS 10

static ZxValue recorded_sound(ZxRuntime *, ZxValue, double, double);

/* The live audio tracks of the stream of NODE. */
static ZxValue stream_voices(ZxRuntime *r, Node *node) {
  ZxValue stream = field(r, node->media, "srcObject"), out = zx_array(r, NULL, 0);
  if (stream.type != ZX_OBJECT) {
    return out;
  }
  ZxValue tracks = field(r, media_private(r, stream, HOST_MEDIA_STREAM_KEY), "tracks");
  for (size_t i = 0; i < tracks.heap->length; i++) {
    ZxValue data = track_data(r, tracks.heap->items[i]);
    if (zx_same_value(field(r, data, "kind"), zx_utf8(r, "audio")) &&
        !zx_truth(field(r, data, "ended"))) {
      push(r, out, data);
    }
  }
  return out;
}

/* Where the reading of the sound of DATA goes on: PLACES has [track, place] pairs. */
static ZxValue stream_place(ZxRuntime *r, ZxValue places, ZxValue data) {
  for (size_t i = 0; i < places.heap->length; i++) {
    if (zx_same_value(places.heap->items[i].heap->items[0], data)) {
      return places.heap->items[i];
    }
  }
  ZxValue pair[] = {data, zx_number(-1)};
  ZxValue place = zx_array(r, pair, 2);
  push(r, places, place);
  return place;
}

/* Tells about a stream without a picture that it can be heard. Gives whether the
 * element still plays it after the handlers. */
static int stream_ready(ZxRuntime *r, Node *node, ZxValue turn) {
  static const char *const events[] = {"durationchange", "loadedmetadata",
                                       "loadeddata",     "canplay",
                                       "playing",        "canplaythrough"};
  ZxValue media = node->media;
  put(r, media, "readyState", zx_number(4));
  put(r, media, "networkState", zx_number(1));
  put(r, media, "duration", zx_number(INFINITY));
  for (size_t i = 0; i < sizeof events / sizeof *events; i++) {
    dispatch_event(r, node->self, new_event(r, "Event", events[i]));
    if (!zx_same_value(field(r, media, "soundTask"), turn)) {
      return 0;
    }
  }
  return 1;
}

static ZxValue stream_turn(ZxRuntime *r, ZxValue fn, const ZxValue *args,
                           size_t count) {
  (void)args;
  (void)count;
  Node *node = unwrap(fn.heap->items[0]);
  ZxValue media = node->media;
  if (!zx_same_value(field(r, media, "soundTask"), fn)) {
    return zx_void();
  }
  ZxValue voices = stream_voices(r, node);
  int alone = field(r, media, "capture").type != ZX_OBJECT;
  if (!voices.heap->length) {
    put(r, media, "soundTask", zx_void());
    if (alone) {
      pause_capture(r, node);
      put(r, media, "ended", zx_boolean(1));
      queue_event(r, node->self, new_event(r, "Event", "ended"));
    }
    return zx_void();
  }
  static _Thread_local float mixed[2 * 48000];
  size_t size = 0;
  double volume =
      zx_truth(field(r, media, "muted")) ? 0 : field(r, media, "volume").number;
  for (size_t i = 0; i < voices.heap->length; i++) {
    ZxValue place = stream_place(r, fn.heap->items[1], voices.heap->items[i]);
    ZxValue sound =
        recorded_sound(r, voices.heap->items[i], place.heap->items[1].number, 48000);
    place.heap->items[1] = sound.heap->items[0];
    int kind;
    size_t length = 0;
    const float *samples = zx_numeric_elements(sound.heap->items[1], &kind, &length);
    for (; size < length; size++) {
      mixed[size] = 0;
    }
    for (size_t at = 0; at < length; at++) {
      mixed[at] += (float)volume * samples[at];
    }
  }
  /* Without speakers the stream runs on in silence. */
  if (size && volume && !zx_truth(field(r, media, "silent"))) {
    WaveOutput *out = wave_output(r, media, 48000);
    if (!out || out->write(out->stream, mixed, size * sizeof *mixed, NULL) < 0) {
      put(r, media, "output", zx_void());
      put(r, media, "silent", zx_boolean(1));
    }
  }
  if (alone) {
    media_advance(r, node, (video_now(r) - field(r, media, "epoch").number) / 1000);
    settle_play(r, node, NULL);
    if (field(r, media, "readyState").number < 4 && !stream_ready(r, node, fn)) {
      return zx_void();
    }
  }
  if (zx_same_value(field(r, media, "soundTask"), fn)) {
    queue_task(r, fn, zx_array(r, NULL, 0), STREAM_TICK_MS, 0, 0);
  }
  return zx_void();
}

/* Starts the sound of the stream of NODE. Gives whether it has any. */
static int start_stream_sound(ZxRuntime *r, Node *node) {
  if (!stream_voices(r, node).heap->length) {
    return 0;
  }
  ZxValue state[] = {node->self, zx_array(r, NULL, 0)};
  ZxValue turn = zx_native_closure(r, stream_turn, state, 2);
  put(r, node->media, "soundTask", turn);
  put(r, node->media, "epoch", zx_number(video_now(r) - 1000 * node->media_time));
  queue_task(r, turn, zx_array(r, NULL, 0), 0, 0, 0);
  return 1;
}
