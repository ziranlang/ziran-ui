/* A MediaSource belongs to the dedicated worker. Only the index of its attachment
 * callback crosses to the page. The page's handle keeps the worker alive. */
static const ZxClass source_handle_class = {.name = "MediaSourceHandle"};

static int is_source_handle(ZxValue value) {
  return value.type == ZX_USERDATA &&
         value.heap->userdata_class == &source_handle_class;
}

static ZxValue handle_access(ZxRuntime *r, ZxValue fn, const ZxValue *args,
                             size_t count) {
  (void)r;
  (void)fn;
  (void)args;
  (void)count;
  return zx_void();
}

static ZxValue source_handle(ZxRuntime *r, ZxValue worker, ZxValue index,
                             ZxValue prototype) {
  ZxValue slots[] = {worker, index, zx_boolean(0)};
  ZxValue handle = zx_userdata(r, &source_handle_class, NULL,
                               zx_native_closure(r, handle_access, slots, 3));
  link_parent(r, handle, prototype);
  return handle;
}

static ZxValue worker_source_handle(ZxRuntime *r, ZxValue callback, ZxValue prototype) {
  if (host_state(r).heap->items[0].type != ZX_OBJECT) {
    return zx_void();
  }
  WorkerRealm *w = r->host;
  if (w->shared || w->agent) {
    return zx_void();
  }
  ZxValue index = zx_number((double)w->ports.heap->length);
  push(r, w->ports, callback);
  return source_handle(r, zx_void(), index, prototype);
}

/* Seed the clone maps with the handles in the transfer list. This preserves aliases
 * in nested messages and keeps a failed clone from detaching anything. */
static int send_source_handles(WorkerRealm *w, ZxValue message, ZxValue transfer) {
  ZxRuntime *r = &w->runtime, *owner = w->owner;
  if (transfer.type != ZX_ARRAY || w->agent) {
    return 0;
  }
  ZxValue handles = zx_void(), buffers = zx_void();
  for (size_t i = 0; i < transfer.heap->length; i++) {
    ZxValue value = transfer.heap->items[i];
    if (!is_source_handle(value)) {
      continue;
    }
    if (handles.type == ZX_VOID) {
      handles = zx_array(r, NULL, 0);
      buffers = zx_array(r, NULL, 0);
    }
    ZxValue *slots = value.heap->items[0].heap->items;
    if (slots[0].type != ZX_VOID || zx_truth(slots[2])) {
      dom_exception(r, "DataCloneError", "media source handle already transferred");
    }
    for (size_t j = 0; j < handles.heap->length; j += 2) {
      if (handles.heap->items[j].heap == value.heap) {
        dom_exception(r, "DataCloneError", "duplicate transfer");
      }
    }
    push(r, handles, value);
    push(r, handles, value);
  }
  if (handles.type == ZX_VOID) {
    return 0;
  }
  for (size_t i = 0; i < transfer.heap->length; i++) {
    if (!is_source_handle(transfer.heap->items[i])) {
      push(r, buffers, transfer.heap->items[i]);
    }
  }
  validate_transfers(r, buffers);
  size_t count = handles.heap->length;
  ZxValue data = clone_item(r, message, handles, 0, CLONE_PACKED);
  HeldHeap held = hold_heap(owner);
  ZxValue seen = zx_array(owner, NULL, 0);
  ZxValue prototype =
      field(owner,
            field(owner, field(owner, host_state(owner).heap->items[0], "defaultView"),
                  "MediaSourceHandle"),
            "prototype");
  for (size_t i = 0; i < count; i += 2) {
    ZxValue original = handles.heap->items[i];
    ZxValue *slots = original.heap->items[0].heap->items;
    push(owner, seen, original);
    push(owner, seen, source_handle(owner, w->handle, slots[1], prototype));
    slots[2] = zx_boolean(1);
  }
  ZxValue event = new_event(owner, "MessageEvent", "message");
  set_part(owner, event, "data", clone_item(owner, data, seen, 0, CLONE_ACROSS));
  seen.heap->length = 0;
  detach_transfers(buffers);
  send_worker_event(w, w->clients.heap->items[0], event);
  release_heap(owner, held);
  return 1;
}

static void connect_source_handle(ZxRuntime *r, ZxValue handle, int attach) {
  ZxValue *slots = handle.heap->items[0].heap->items;
  WorkerRealm *w = zx_userdata_data(slots[0], &worker_class);
  if (!w || (attach && zx_truth(slots[2]))) {
    dom_exception(r, "InvalidStateError", "media source handle already used");
  }
  if (worker_closed(w) || w->agent) {
    return;
  }
  slots[2] = zx_boolean(1);
  ZxRuntime *child = &w->runtime;
  ZxValue value = zx_boolean(attach);
  queue_task(child, w->ports.heap->items[(size_t)slots[1].number],
             zx_array(child, &value, 1), 0, 0, 0);
  schedule_worker(w, 0);
}
