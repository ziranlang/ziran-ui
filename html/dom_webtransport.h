static unsigned char *codec_bytes(ZxRuntime *, ZxValue, size_t *);

/* A session owns one native HTTP/3 client. The host library never calls back
 * into the VM. Stream payloads cross the boundary as bytes, not text. */
typedef struct {
  uintptr_t handle;
  char *(*poll)(uintptr_t, void **, size_t *);
  void (*command)(uintptr_t, const char *, int64_t, uint32_t, const void *, int);
} TransportClient;

static void dispose_transport(void *pointer) {
  TransportClient *client = pointer;
  if (client->handle) {
    client->command(client->handle, "dispose", 0, 0, NULL, 0);
  }
  free(client);
}

static const ZxClass transport_class = {.name = "WebTransportClient",
                                        .finalize = dispose_transport};

static int transport_secure(ZxRuntime *r, Node *page) {
  ZxValue url = document_url(r, page);
  ZxValue protocol = url_part(r, url, "protocol");
  if (!zx_same_value(protocol, zx_utf8(r, "http:"))) {
    return secure_context();
  }
  char *host = zx_to_utf8(r, url_part(r, url, "hostname"));
  int trusted = cookie_loopback(host);
  free(host);
  return trusted;
}

static ZxValue transport_host(ZxRuntime *r, Node *page, const ZxValue *args) {
  char op[64];
  member_name(args[1], op);
  if (!strcmp(op, "start")) {
    static _Thread_local void *library;
    if (!library) {
      library = dlopen("$ORIGIN/libzx-webtransport.so", RTLD_NOW | RTLD_LOCAL);
    }
    if (!library || !transport_secure(r, page)) {
      return zx_void();
    }
    uintptr_t (*start)(const char *, const char *) = dlsym(library, "wt_start");
    TransportClient *client = calloc(1, sizeof *client);
    if (!client) {
      zx_error("out of memory");
    }
    client->poll = dlsym(library, "wt_poll");
    client->command = dlsym(library, "wt_command");
    if (start && client->poll && client->command) {
      char *config = zx_to_utf8(r, args[2]);
      char *origin = zx_to_utf8(r, url_part(r, document_url(r, page), "origin"));
      client->handle = start(config, page->opaque_origin ? "null" : origin);
      free(origin);
      free(config);
    }
    if (!client->handle) {
      free(client);
      return zx_void();
    }
    return zx_userdata(r, &transport_class, client, zx_void());
  }
  TransportClient *client = zx_userdata_data(args[2], &transport_class);
  if (!client || !client->handle) {
    return zx_void();
  }
  size_t size = 0;
  void *bytes = NULL;
  if (!strcmp(op, "poll")) {
    char *info = client->poll(client->handle, &bytes, &size);
    if (!info) {
      return zx_void();
    }
    ZxValue pair[] = {zx_utf8(r, info), zx_numeric_array(r, ZX_TA_U8, bytes, size)};
    free(info);
    free(bytes);
    return zx_array(r, pair, 2);
  }
  if (args[5].type != ZX_VOID) {
    bytes = codec_bytes(r, args[5], &size);
    if (size > INT_MAX) {
      dom_exception(r, "RangeError", "Transport buffer too large");
    }
  }
  client->command(client->handle, op, args[3].number, args[4].number, bytes, (int)size);
  if (!strcmp(op, "close") || !strcmp(op, "dispose")) {
    client->handle = 0;
  }
  return zx_void();
}
