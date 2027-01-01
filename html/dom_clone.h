/* Errors, dates, patterns and big integers in messages. Their classes belong to one
 * runtime. The sender packs what they hold as plain data, a packet of a worker thread
 * can carry that, and the receiver makes the value with classes of its own. */
enum { CLONE_HERE, CLONE_ACROSS, CLONE_PACKED };

enum { PACKED_BIG, PACKED_ERROR, PACKED_EXCEPTION, PACKED_DATE, PACKED_PATTERN };

static const ZxClass packed_class = {"PackedValue", NULL, NULL, NULL};

static ZxValue clone_item(ZxRuntime *, ZxValue, ZxValue, unsigned, int);
static ZxValue language_value(ZxRuntime *, ZxValue document, ZxValue name);

/* The parts of SOURCE, a value of R itself: what it is, up to three plain values and
 * in a list what caused an error. Nothing for any other value. */
static ZxValue clone_parts(ZxRuntime *r, ZxValue source) {
  ZxValue parts[5] = {zx_void(), zx_void(), zx_void(), zx_void(), zx_void()};
  if (source.type == ZX_USERDATA) {
    if (strcmp(source.heap->userdata_class->name, "BigInt")) {
      return zx_void();
    }
    parts[0] = zx_number(PACKED_BIG);
    parts[1] = zx_text(r, source);
    return zx_array(r, parts, 5);
  }
  if (source.type != ZX_OBJECT) {
    return zx_void();
  }
  int kind = source.heap->builtin;
  if (kind >= ZX_BUILTIN_ERROR && kind <= ZX_BUILTIN_SUPPRESSED_ERROR) {
    ZxValue key[] = {source, host_state(r).heap->items[HOST_EXCEPTION_KEY]};
    ZxValue data = zx_call(r, zx_builtin(r, ZX_BUILTIN_STATE_GET), key, 2);
    if (data.type == ZX_ARRAY) {
      parts[0] = zx_number(PACKED_EXCEPTION);
      parts[1] = data.heap->items[0];
      parts[2] = data.heap->items[1];
      return zx_array(r, parts, 5);
    }
    static const char *const names[] = {"Error",          "EvalError",   "RangeError",
                                        "ReferenceError", "SyntaxError", "TypeError",
                                        "URIError"};
    ZxValue name = zx_text(r, field(r, source, "name"));
    int known = 0;
    for (int i = 1; i < (int)(sizeof names / sizeof *names); i++) {
      known = zx_same_value(name, zx_utf8(r, names[i])) ? i : known;
    }
    parts[0] = zx_number(PACKED_ERROR);
    parts[1] = zx_number(known);
    parts[2] = zx_text(r, field(r, source, "message"));
    parts[3] = field(r, source, "stack");
    parts[3] = parts[3].type == ZX_STRING ? parts[3] : zx_void();
    ZxValue cause[] = {source, zx_utf8(r, "cause")};
    if (zx_has(r, source, cause[1])) {
      cause[0] = field(r, source, "cause");
      parts[4] = zx_array(r, cause, 1);
    }
    return zx_array(r, parts, 5);
  }
  if (!source.heap->data) {
    return zx_void();
  }
  ZxValue name = zx_call(r, zx_builtin(r, ZX_BUILTIN_STATE_NAME), &source, 1);
  if (name.type != ZX_STRING) {
    return zx_void();
  }
  if (zx_same_value(name, zx_utf8(r, "Date"))) {
    parts[0] = zx_number(PACKED_DATE);
    HeldHeap held = hold_heap(r);
    parts[1] = zx_call_this(r, field(r, source, "getTime"), source, NULL, 0);
    release_heap(r, held);
  } else if (zx_same_value(name, zx_utf8(r, "RegExp"))) {
    parts[0] = zx_number(PACKED_PATTERN);
    /* A program that names a way to send a pattern keeps both getters. */
    parts[1] = library_field(r, source, "source");
    parts[2] = library_field(r, source, "flags");
  } else {
    return zx_void();
  }
  return zx_array(r, parts, 5);
}

/* The value that PARTS describe, with the classes of R. */
static ZxValue clone_from_parts(ZxRuntime *r, const ZxValue *parts) {
  int kind = (int)parts[0].number;
  if (kind == PACKED_BIG) {
    return zx_call(r, zx_builtin(r, ZX_BUILTIN_BIGINT), parts + 1, 1);
  }
  if (kind == PACKED_EXCEPTION) {
    return make_exception(r, parts[1], parts[2]);
  }
  if (kind == PACKED_ERROR) {
    ZxValue make = zx_builtin(r, ZX_BUILTIN_ERROR + (int)parts[1].number);
    ZxValue error = zx_call(r, make, parts + 2, parts[2].heap->length != 0);
    if (parts[3].type == ZX_STRING) {
      define_hidden(r, error, "stack", parts[3], 1);
    }
    return error;
  }
  /* RegExp as a value has all its members; the receiver may not name one itself. */
  int date = kind == PACKED_DATE;
  HeldHeap held = hold_heap(r);
  ZxValue make =
      language_value(r, host_state(r).heap->items[0],
                     zx_utf8(r, date ? "(value => new Date(value))"
                                     : "((a, b, c = RegExp) => new c(a, b))"));
  ZxValue made = library_call(r, make, parts + 1, date ? 1 : 2);
  release_heap(r, held);
  return made;
}

/* The copy of SOURCE, if it is a value of one of those classes or the packed form of
 * one, or else nothing. */
static ZxValue clone_special(ZxRuntime *r, ZxValue source, ZxValue seen, unsigned depth,
                             int mode) {
  ZxValue parts;
  if (source.type == ZX_USERDATA && source.heap->userdata_class == &packed_class) {
    parts = field(r, source.heap->items[0], "parts");
  } else if (mode == CLONE_ACROSS) {
    return zx_void();
  } else {
    parts = clone_parts(r, source);
  }
  if (parts.type != ZX_ARRAY) {
    return zx_void();
  }
  /* A packet has a heap and no program. */
  int packed = mode == CLONE_PACKED || !r->program.function_count;
  ZxValue own[5], copy, list;
  for (int i = 0; i < 4; i++) {
    own[i] = clone_item(r, parts.heap->items[i], seen, depth + 1, mode);
  }
  own[4] = zx_void();
  if (packed) {
    ZxValue holder = zx_object(r, NULL, NULL, 0);
    list = zx_array(r, own, 5);
    put(r, holder, "parts", list);
    copy = zx_userdata(r, &packed_class, NULL, holder);
  } else {
    copy = clone_from_parts(r, own);
  }
  push(r, seen, source);
  push(r, seen, copy);
  ZxValue cause = parts.heap->items[4];
  if (cause.type == ZX_ARRAY) {
    ZxValue own_cause = clone_item(r, cause.heap->items[0], seen, depth + 1, mode);
    if (packed) {
      list.heap->items[4] = zx_array(r, &own_cause, 1);
    } else {
      define_hidden(r, copy, "cause", own_cause, 1);
    }
  }
  return copy;
}
