/* The secure part of peer connections: certificates, DTLS and SRTP. DTLS is that of
 * OpenSSL 3, which works on datagrams in memory here. */
#define PEER_LIBRARY(X)                                                                \
  X(const void *, DTLS_method, (void))                                                 \
  X(void *, SSL_CTX_new, (const void *))                                               \
  X(void, SSL_CTX_free, (void *))                                                      \
  X(int, SSL_CTX_use_certificate, (void *, void *))                                    \
  X(int, SSL_CTX_use_PrivateKey, (void *, void *))                                     \
  X(int, SSL_CTX_set_cipher_list, (void *, const char *))                              \
  X(int, SSL_CTX_set_tlsext_use_srtp, (void *, const char *))                          \
  X(void, SSL_CTX_set_verify, (void *, int, int (*)(int, void *)))                     \
  X(void *, SSL_new, (void *))                                                         \
  X(void, SSL_free, (void *))                                                          \
  X(uint64_t, SSL_set_options, (void *, uint64_t))                                     \
  X(long, SSL_ctrl, (void *, int, long, void *))                                       \
  X(void, SSL_set_bio, (void *, void *, void *))                                       \
  X(void, SSL_set_connect_state, (void *))                                             \
  X(void, SSL_set_accept_state, (void *))                                              \
  X(int, SSL_do_handshake, (void *))                                                   \
  X(int, SSL_read, (void *, void *, int))                                              \
  X(int, SSL_write, (void *, const void *, int))                                       \
  X(int, SSL_shutdown, (void *))                                                       \
  X(int, SSL_get_error, (const void *, int))                                           \
  X(int, SSL_is_init_finished, (const void *))                                         \
  X(const char *, SSL_get_version, (const void *))                                     \
  X(const void *, SSL_get_current_cipher, (const void *))                              \
  X(const char *, SSL_CIPHER_standard_name, (const void *))                            \
  X(void *, SSL_get1_peer_certificate, (const void *))                                 \
  X(int, SSL_export_keying_material,                                                   \
    (void *, unsigned char *, size_t, const char *, size_t, const unsigned char *,     \
     size_t, int))                                                                     \
  X(void *, BIO_new, (const void *))                                                   \
  X(const void *, BIO_s_mem, (void))                                                   \
  X(int, BIO_read, (void *, void *, int))                                              \
  X(int, BIO_write, (void *, const void *, int))                                       \
  X(long, BIO_ctrl, (void *, int, long, void *))                                       \
  X(void *, EVP_PKEY_Q_keygen, (void *, const char *, const char *, ...))              \
  X(void, EVP_PKEY_free, (void *))                                                     \
  X(void *, X509_new, (void))                                                          \
  X(void, X509_free, (void *))                                                         \
  X(int, X509_set_version, (void *, long))                                             \
  X(void *, X509_get_serialNumber, (void *))                                           \
  X(int, ASN1_INTEGER_set_uint64, (void *, uint64_t))                                  \
  X(void *, X509_getm_notBefore, (const void *))                                       \
  X(void *, X509_getm_notAfter, (const void *))                                        \
  X(void *, X509_gmtime_adj, (void *, long))                                           \
  X(int, X509_set_pubkey, (void *, void *))                                            \
  X(void *, X509_get_subject_name, (const void *))                                     \
  X(int, X509_NAME_add_entry_by_txt,                                                   \
    (void *, const char *, int, const unsigned char *, int, int, int))                 \
  X(int, X509_set_issuer_name, (void *, const void *))                                 \
  X(int, X509_sign, (void *, void *, const void *))                                    \
  X(int, i2d_X509, (const void *, unsigned char **))

typedef struct {
#define X(result, name, arguments) result(*name) arguments;
  PEER_LIBRARY(X)
#undef X
} PeerLibrary;

static const PeerLibrary *peer_library(ZxRuntime *r) {
  static _Thread_local PeerLibrary library;
  static _Thread_local int ready;
  if (!ready) {
    void *lib = dlopen("libssl.so.3", RTLD_NOW | RTLD_LOCAL);
    if (!lib) {
      dom_exception(r, "NotSupportedError", "Peer connections require OpenSSL 3");
    }
#define X(result, name, arguments)                                                     \
  library.name = (result(*) arguments)dlsym(lib, #name);                               \
  if (!library.name) {                                                                 \
    dom_exception(r, "NotSupportedError", "OpenSSL has no " #name);                    \
  }
    PEER_LIBRARY(X)
#undef X
    ready = 1;
  }
  crypto_library(r);
  return &library;
}

/* The numbers are those of openssl/ssl.h, bio.h and asn1.h. */
enum {
  PEER_MTU = 1200,
  PEER_SET_MTU = 17,
  PEER_TIMEOUT = 73,
  PEER_LATE = 74,
  PEER_NO_QUERY = 1 << 12,
  PEER_VERIFY = 3,
  PEER_WANT_READ = 2,
  PEER_CLOSED = 6,
  PEER_EMPTY = 130,
  PEER_ASCII = 0x1001,
  PEER_SHA256 = 32,
  SRTP_KEY = 16,
  SRTP_SALT = 14,
  SRTP_TAG = 10
};

typedef struct {
  void *certificate, *key;
} PeerCertificate;

/* Nothing here frees through a library that this thread has not opened. */
static _Thread_local const PeerLibrary *peer;

static void free_peer_certificate(void *pointer) {
  PeerCertificate *c = pointer;
  peer->X509_free(c->certificate);
  peer->EVP_PKEY_free(c->key);
  free(c);
}

static const ZxClass peer_certificate_class = {"PeerCertificate", free_peer_certificate,
                                               NULL};

static ZxValue certificate_bytes(ZxRuntime *r, const void *certificate) {
  int size = peer->i2d_X509(certificate, NULL);
  unsigned char *bytes = malloc((size_t)(size > 0 ? size : 1)), *end = bytes;
  if (!bytes) {
    zx_error("out of memory");
  }
  if (size > 0) {
    peer->i2d_X509(certificate, &end);
  }
  ZxValue out = zx_numeric_array(r, ZX_TA_U8, bytes, (size_t)(size > 0 ? size : 0));
  free(bytes);
  return out;
}

/* certificate(bits, seconds): [certificate, its bytes]. With no bits the key is one on
 * the curve P-256, and otherwise one of RSA. */
static ZxValue new_peer_certificate(ZxRuntime *r, const ZxValue *args) {
  peer = peer_library(r);
  PeerCertificate *c = calloc(1, sizeof *c);
  if (!c) {
    zx_error("out of memory");
  }
  c->certificate = peer->X509_new();
  size_t bits = (size_t)args[0].number;
  c->key = bits ? peer->EVP_PKEY_Q_keygen(NULL, NULL, "RSA", bits)
                : peer->EVP_PKEY_Q_keygen(NULL, NULL, "EC", "P-256");
  ZxValue handle = zx_userdata(r, &peer_certificate_class, c, zx_void());
  uint64_t serial;
  random_bytes((unsigned char *)&serial, sizeof serial);
  if (!c->certificate || !c->key) {
    dom_exception(r, "OperationError", "The key could not be made.");
  }
  void *name = peer->X509_get_subject_name(c->certificate);
  peer->X509_set_version(c->certificate, 2);
  peer->ASN1_INTEGER_set_uint64(peer->X509_get_serialNumber(c->certificate),
                                serial >> 1);
  peer->X509_gmtime_adj(peer->X509_getm_notBefore(c->certificate), -86400);
  peer->X509_gmtime_adj(peer->X509_getm_notAfter(c->certificate), (long)args[1].number);
  peer->X509_NAME_add_entry_by_txt(name, "CN", PEER_ASCII,
                                   (const unsigned char *)"WebRTC", -1, -1, 0);
  if (!peer->X509_set_pubkey(c->certificate, c->key) ||
      !peer->X509_set_issuer_name(c->certificate, name) ||
      !peer->X509_sign(c->certificate, c->key,
                       crypto_library(r)->EVP_get_digestbyname("SHA256"))) {
    dom_exception(r, "OperationError", "The certificate could not be signed.");
  }
  ZxValue pair[] = {handle, certificate_bytes(r, c->certificate)};
  return zx_array(r, pair, 2);
}

/* ---- DTLS */

enum { DTLS_CONNECTING, DTLS_OPEN, DTLS_CLOSED, DTLS_FAILED };

typedef struct {
  void *context, *ssl, *in, *out;
  int state;
} PeerDtls;

static void free_peer_dtls(void *pointer) {
  PeerDtls *d = pointer;
  peer->SSL_free(d->ssl);
  peer->SSL_CTX_free(d->context);
  free(d);
}

static const ZxClass peer_dtls_class = {"PeerDtls", free_peer_dtls, NULL};

static PeerDtls *peer_dtls(ZxValue value) {
  PeerDtls *d = zx_userdata_data(value, &peer_dtls_class);
  if (!d) {
    zx_error("expected a DTLS connection");
  }
  return d;
}

/* The page compares the certificate of the other side with its fingerprint. */
static int accept_certificate(int valid, void *store) {
  (void)valid;
  (void)store;
  return 1;
}

/* dtls(certificate, whether this side starts) */
static ZxValue open_dtls(ZxRuntime *r, const ZxValue *args) {
  PeerCertificate *c = zx_userdata_data(args[0], &peer_certificate_class);
  peer = peer_library(r);
  PeerDtls *d = calloc(1, sizeof *d);
  if (!c || !d) {
    zx_error("out of memory");
  }
  d->context = peer->SSL_CTX_new(peer->DTLS_method());
  ZxValue handle = zx_userdata(r, &peer_dtls_class, d, zx_void());
  if (!d->context || !peer->SSL_CTX_use_certificate(d->context, c->certificate) ||
      !peer->SSL_CTX_use_PrivateKey(d->context, c->key) ||
      !peer->SSL_CTX_set_cipher_list(
          d->context, "ECDHE+AESGCM:ECDHE+CHACHA20:ECDHE+AES:!aNULL:!PSK") ||
      peer->SSL_CTX_set_tlsext_use_srtp(d->context, "SRTP_AES128_CM_SHA1_80")) {
    dom_exception(r, "OperationError", "DTLS is not available.");
  }
  peer->SSL_CTX_set_verify(d->context, PEER_VERIFY, accept_certificate);
  d->ssl = peer->SSL_new(d->context);
  d->in = peer->BIO_new(peer->BIO_s_mem());
  d->out = peer->BIO_new(peer->BIO_s_mem());
  if (!d->ssl || !d->in || !d->out) {
    zx_error("out of memory");
  }
  peer->BIO_ctrl(d->in, PEER_EMPTY, -1, NULL);
  peer->BIO_ctrl(d->out, PEER_EMPTY, -1, NULL);
  peer->SSL_set_bio(d->ssl, d->in, d->out);
  peer->SSL_set_options(d->ssl, PEER_NO_QUERY);
  peer->SSL_ctrl(d->ssl, PEER_SET_MTU, PEER_MTU, NULL);
  (zx_truth(args[1]) ? peer->SSL_set_connect_state
                     : peer->SSL_set_accept_state)(d->ssl);
  return handle;
}

/* Adds the records that DTLS wrote to LIST, as many in a datagram as fit. */
static void dtls_records(ZxRuntime *r, PeerDtls *d, ZxValue list) {
  static _Thread_local unsigned char bytes[PEER_DATAGRAM];
  size_t size = 0, at = 0;
  for (int n;
       size < sizeof bytes &&
       (n = peer->BIO_read(d->out, bytes + size, (int)(sizeof bytes - size))) > 0;) {
    size += (size_t)n;
  }
  while (at < size) {
    size_t end = at;
    while (end + 13 <= size) {
      size_t next = end + 13 + (size_t)bytes[end + 11] * 256 + bytes[end + 12];
      if (next > size || (next - at > PEER_MTU && end > at)) {
        break;
      }
      end = next;
    }
    if (end == at) {
      return;
    }
    push(r, list, zx_numeric_array(r, ZX_TA_U8, bytes + at, end - at));
    at = end;
  }
}

static void dtls_failed(PeerDtls *d, int result) {
  int error = peer->SSL_get_error(d->ssl, result);
  if (error == PEER_CLOSED) {
    d->state = DTLS_CLOSED;
  } else if (error != PEER_WANT_READ && error != PEER_WANT_READ + 1) {
    d->state = DTLS_FAILED;
  }
}

/* step(dtls, datagram or nothing): [state, datagrams to send, data that came in, the
 * milliseconds until it has to be called again or -1] */
static ZxValue step_dtls(ZxRuntime *r, const ZxValue *args) {
  static _Thread_local unsigned char bytes[PEER_DATAGRAM];
  PeerDtls *d = peer_dtls(args[0]);
  ZxValue result[] = {zx_void(), zx_array(r, NULL, 0), zx_array(r, NULL, 0),
                      zx_number(-1)};
  ZxRoots roots = {r->roots, result, 4};
  r->roots = &roots;
  crypto_library(r); /* forgets old errors */
  if (args[1].type != ZX_VOID) {
    size_t size;
    const unsigned char *data = codec_bytes(r, args[1], &size);
    peer->BIO_write(d->in, data, (int)size);
  } else if (d->state <= DTLS_OPEN) {
    peer->SSL_ctrl(d->ssl, PEER_LATE, 0, NULL);
  }
  if (d->state == DTLS_CONNECTING) {
    int done = peer->SSL_do_handshake(d->ssl);
    if (done == 1) {
      d->state = DTLS_OPEN;
    } else {
      dtls_failed(d, done);
    }
  }
  while (d->state == DTLS_OPEN) {
    int size = peer->SSL_read(d->ssl, bytes, sizeof bytes);
    if (size <= 0) {
      dtls_failed(d, size);
      break;
    }
    push(r, result[2], zx_numeric_array(r, ZX_TA_U8, bytes, (size_t)size));
  }
  dtls_records(r, d, result[1]);
  struct timeval wait;
  if (d->state <= DTLS_OPEN && peer->SSL_ctrl(d->ssl, PEER_TIMEOUT, 0, &wait) > 0) {
    result[3] = zx_number(ceil((double)wait.tv_sec * 1000 + wait.tv_usec / 1000.0));
  }
  result[0] = zx_number(d->state);
  r->roots = roots.parent;
  return zx_array(r, result, 4);
}

/* write(dtls, bytes or nothing to end it): the datagrams to send */
static ZxValue write_dtls(ZxRuntime *r, const ZxValue *args) {
  PeerDtls *d = peer_dtls(args[0]);
  ZxValue out = zx_array(r, NULL, 0);
  crypto_library(r);
  if (args[1].type == ZX_VOID) {
    if (d->state == DTLS_OPEN) {
      peer->SSL_shutdown(d->ssl);
    }
    d->state = DTLS_CLOSED;
  } else if (d->state == DTLS_OPEN) {
    size_t size;
    const unsigned char *data = codec_bytes(r, args[1], &size);
    peer->SSL_write(d->ssl, data, (int)size);
  }
  dtls_records(r, d, out);
  return out;
}

/* info(dtls): [certificate of the other side, keys of SRTP, cipher, version] */
static ZxValue read_dtls(ZxRuntime *r, ZxValue value) {
  PeerDtls *d = peer_dtls(value);
  unsigned char keys[2 * (SRTP_KEY + SRTP_SALT)];
  static const char label[] = "EXTRACTOR-dtls_srtp";
  void *other = peer->SSL_get1_peer_certificate(d->ssl);
  if (!other || peer->SSL_export_keying_material(d->ssl, keys, sizeof keys, label,
                                                 sizeof label - 1, NULL, 0, 0) != 1) {
    peer->X509_free(other);
    return zx_void();
  }
  ZxValue result[] = {
      certificate_bytes(r, other), zx_numeric_array(r, ZX_TA_U8, keys, sizeof keys),
      zx_utf8(r, peer->SSL_CIPHER_standard_name(peer->SSL_get_current_cipher(d->ssl))),
      zx_utf8(r, peer->SSL_get_version(d->ssl))};
  peer->X509_free(other);
  return zx_array(r, result, 4);
}

/* ---- SRTP, RFC 3711, with AES in counter mode and a tag of HMAC-SHA1 */

typedef struct {
  unsigned char key[SRTP_KEY], salt[SRTP_SALT], tag[20];
} SrtpKeys;

/* The sender with a number: what is the highest packet, and which of the last 64 came.
 */
typedef struct {
  uint32_t source, index;
  uint64_t highest, seen;
  int control, started;
} SrtpStream;

typedef struct {
  SrtpKeys keys[2]; /* of media and of its control */
  SrtpStream *streams;
  size_t count;
} PeerSrtp;

static void free_peer_srtp(void *pointer) {
  PeerSrtp *s = pointer;
  free(s->streams);
  free(s);
}

static const ZxClass peer_srtp_class = {"PeerSrtp", free_peer_srtp, NULL};

/* Encrypts or decrypts SIZE bytes in place. */
static void srtp_counter(ZxRuntime *r, const unsigned char *key,
                         const unsigned char *iv, unsigned char *bytes, size_t size) {
  const CryptoLibrary *c = crypto_library(r);
  static _Thread_local void *context;
  static _Thread_local const void *cipher;
  if (!context) {
    context = c->EVP_CIPHER_CTX_new();
    cipher = c->EVP_get_cipherbyname("AES-128-CTR");
  }
  int done = 0;
  if (!context || !c->EVP_CipherInit_ex(context, cipher, NULL, key, iv, 1) ||
      !c->EVP_CipherUpdate(context, bytes, &done, bytes, (int)size)) {
    dom_exception(r, "OperationError", "AES is not available.");
  }
}

static void srtp_derive(ZxRuntime *r, const unsigned char *master, int label,
                        unsigned char *out, size_t size) {
  unsigned char iv[16] = {0};
  memcpy(iv, master + SRTP_KEY, SRTP_SALT);
  iv[7] ^= (unsigned char)label;
  memset(out, 0, size);
  srtp_counter(r, master, iv, out, size);
}

/* srtp(key and salt) */
static ZxValue open_srtp(ZxRuntime *r, ZxValue value) {
  size_t size;
  const unsigned char *master = codec_bytes(r, value, &size);
  PeerSrtp *s = calloc(1, sizeof *s);
  if (!s || size != SRTP_KEY + SRTP_SALT) {
    zx_error("expected the keys of SRTP");
  }
  ZxValue handle = zx_userdata(r, &peer_srtp_class, s, zx_void());
  for (int i = 0; i < 2; i++) {
    srtp_derive(r, master, i * 3, s->keys[i].key, SRTP_KEY);
    srtp_derive(r, master, i * 3 + 1, s->keys[i].tag, sizeof s->keys[i].tag);
    srtp_derive(r, master, i * 3 + 2, s->keys[i].salt, SRTP_SALT);
  }
  return handle;
}

/* The stream that SOURCE sends, or an empty one that is not listed yet. */
static SrtpStream srtp_stream(const PeerSrtp *s, uint32_t source, int control) {
  for (size_t i = 0; i < s->count; i++) {
    if (s->streams[i].source == source && s->streams[i].control == control) {
      return s->streams[i];
    }
  }
  return (SrtpStream){.source = source, .control = control};
}

static void srtp_keep(PeerSrtp *s, SrtpStream stream) {
  for (size_t i = 0; i < s->count; i++) {
    if (s->streams[i].source == stream.source &&
        s->streams[i].control == stream.control) {
      s->streams[i] = stream;
      return;
    }
  }
  s->streams = realloc(s->streams, (s->count + 1) * sizeof *s->streams);
  if (!s->streams) {
    zx_error("out of memory");
  }
  s->streams[s->count++] = stream;
}

static uint32_t read_word(const unsigned char *p) {
  return (uint32_t)p[0] << 24 | (uint32_t)p[1] << 16 | (uint32_t)p[2] << 8 | p[3];
}

static void write_word(unsigned char *p, uint32_t value) {
  for (int i = 0; i < 4; i++) {
    p[i] = (unsigned char)(value >> (24 - 8 * i));
  }
}

/* Where the encrypted part of a media packet starts, or 0 if it is no such packet. */
static size_t rtp_header(const unsigned char *p, size_t size) {
  size_t at = 12 + 4 * (size_t)(size ? p[0] & 15 : 0);
  if (size < at || p[0] >> 6 != 2) {
    return 0;
  }
  if (p[0] & 16) {
    if (size < at + 4) {
      return 0;
    }
    at += 4 + 4 * ((size_t)p[at + 2] * 256 + p[at + 3]);
  }
  return at <= size ? at : 0;
}

static void srtp_crypt(ZxRuntime *r, const SrtpKeys *keys, uint32_t source,
                       uint64_t index, unsigned char *bytes, size_t size) {
  unsigned char iv[16] = {0};
  write_word(iv + 4, source);
  write_word(iv + 8, (uint32_t)(index >> 16));
  iv[12] = (unsigned char)(index >> 8);
  iv[13] = (unsigned char)index;
  for (int i = 0; i < SRTP_SALT; i++) {
    iv[i] ^= keys->salt[i];
  }
  srtp_counter(r, keys->key, iv, bytes, size);
}

/* Which of the numbers that end in LOW is next to the highest one so far. */
static uint64_t srtp_index(const SrtpStream *stream, uint32_t low) {
  if (!stream->started) {
    return low;
  }
  uint64_t round = stream->highest >> 16, last = stream->highest & 0xffff;
  if (last < 0x8000 && low > last + 0x8000 && round) {
    round--;
  } else if (last >= 0x8000 && low < last - 0x8000) {
    round++;
  }
  return round << 16 | low;
}

/* Whether the packet INDEX is new. */
static int srtp_fresh(const SrtpStream *stream, uint64_t index) {
  return !stream->started || index > stream->highest ||
         (stream->highest - index < 64 &&
          !(stream->seen >> (stream->highest - index) & 1));
}

static void srtp_note(SrtpStream *stream, uint64_t index) {
  if (!stream->started) {
    stream->highest = index;
    stream->seen = 1;
    stream->started = 1;
  } else if (index > stream->highest) {
    uint64_t steps = index - stream->highest;
    stream->seen = (steps < 64 ? stream->seen << steps : 0) | 1;
    stream->highest = index;
  } else if (stream->highest - index < 64) {
    stream->seen |= (uint64_t)1 << (stream->highest - index);
  }
}

static void srtp_tag(ZxRuntime *r, const SrtpKeys *keys, const unsigned char *bytes,
                     size_t size, unsigned char *tag) {
  const CryptoLibrary *c = crypto_library(r);
  unsigned length = 20;
  if (!c->HMAC(c->EVP_get_digestbyname("SHA1"), keys->tag, sizeof keys->tag, bytes,
               size, tag, &length)) {
    dom_exception(r, "OperationError", "SHA-1 is not available.");
  }
}

static int same_proof(const unsigned char *a, const unsigned char *b) {
  int different = 0;
  for (int i = 0; i < SRTP_TAG; i++) {
    different |= a[i] ^ b[i];
  }
  return !different;
}

/* srtp(connection, packet, whether to open it, whether it is control): the packet as it
 * is on the network or as it was before, and nothing if it is not genuine. */
static ZxValue run_srtp(ZxRuntime *r, const ZxValue *args) {
  PeerSrtp *s = zx_userdata_data(args[0], &peer_srtp_class);
  size_t size, start;
  const unsigned char *packet = codec_bytes(r, args[1], &size);
  int opening = zx_truth(args[2]), control = zx_truth(args[3]);
  size_t tail = SRTP_TAG + (control ? 4 : 0);
  if (!s || size > PEER_DATAGRAM || (opening && size < tail)) {
    return zx_void();
  }
  size_t body = opening ? size - tail : size;
  start = control ? (body < 8 ? 0 : 8) : rtp_header(packet, body);
  if (!start) {
    return zx_void();
  }
  const SrtpKeys *keys = &s->keys[control];
  uint32_t source = read_word(packet + (control ? 4 : 8));
  SrtpStream stream = srtp_stream(s, source, control);
  /* Four bytes for the round of the numbers, which only the tag covers. */
  unsigned char *work = malloc(size + tail + 4), tag[20];
  if (!work) {
    zx_error("out of memory");
  }
  memcpy(work, packet, size);
  uint64_t index;
  uint32_t word;
  if (!control) {
    index = srtp_index(&stream, (uint32_t)packet[2] << 8 | packet[3]);
    word = (uint32_t)(index >> 16);
  } else if (opening) {
    word = read_word(packet + body);
    index = word & 0x7fffffff;
  } else {
    index = stream.index = (stream.index + 1) & 0x7fffffff;
    word = (uint32_t)index | 0x80000000;
  }
  size_t covered = body + 4, length;
  if (opening) {
    write_word(work + body, word);
    srtp_tag(r, keys, work, covered, tag);
    if (!same_proof(tag, packet + size - SRTP_TAG) || !srtp_fresh(&stream, index)) {
      free(work);
      return zx_void();
    }
    if (!control || word >> 31) {
      srtp_crypt(r, keys, source, index, work + start, body - start);
    }
    length = body;
  } else {
    srtp_crypt(r, keys, source, index, work + start, body - start);
    write_word(work + body, word);
    srtp_tag(r, keys, work, covered, tag);
    length = size + tail;
    memcpy(work + length - SRTP_TAG, tag, SRTP_TAG);
  }
  srtp_note(&stream, index);
  srtp_keep(s, stream);
  ZxValue out = zx_numeric_array(r, ZX_TA_U8, work, length);
  free(work);
  return out;
}

/* ---- Sums */

/* sum(bytes, whether it is the one of SCTP): CRC-32 or CRC-32C */
static ZxValue peer_sum(ZxRuntime *r, const ZxValue *args) {
  static uint32_t tables[2][256];
  int kind = zx_truth(args[1]);
  uint32_t *table = tables[kind], sum = UINT32_MAX;
  if (!__atomic_load_n(&table[255], __ATOMIC_ACQUIRE)) {
    for (uint32_t i = 0; i < 256; i++) {
      uint32_t value = i;
      for (int k = 0; k < 8; k++) {
        value = value & 1 ? value >> 1 ^ (kind ? 0x82f63b78 : 0xedb88320) : value >> 1;
      }
      __atomic_store_n(&table[i], value, __ATOMIC_RELEASE);
    }
  }
  size_t size;
  const unsigned char *bytes = codec_bytes(r, args[0], &size);
  for (size_t i = 0; i < size; i++) {
    sum = sum >> 8 ^ table[(sum ^ bytes[i]) & 255];
  }
  return zx_number(~sum);
}

/* hash(key, bytes): HMAC-SHA1 */
static ZxValue peer_hash(ZxRuntime *r, const ZxValue *args) {
  const CryptoLibrary *c = crypto_library(r);
  size_t key_size, size;
  const unsigned char *key = codec_bytes(r, args[0], &key_size),
                      *bytes = codec_bytes(r, args[1], &size);
  unsigned char tag[20];
  unsigned length = sizeof tag;
  if (!c->HMAC(c->EVP_get_digestbyname("SHA1"), key, (int)key_size, bytes, size, tag,
               &length)) {
    dom_exception(r, "OperationError", "SHA-1 is not available.");
  }
  return zx_numeric_array(r, ZX_TA_U8, tag, length);
}

/* fingerprint(bytes): SHA-256 as pairs of digits */
static ZxValue peer_fingerprint(ZxRuntime *r, ZxValue value) {
  const CryptoLibrary *c = crypto_library(r);
  size_t size;
  const unsigned char *bytes = codec_bytes(r, value, &size);
  unsigned char hash[64];
  unsigned length = 0;
  char text[3 * PEER_SHA256 + 1] = "";
  c->EVP_Digest(bytes, size, hash, &length, c->EVP_get_digestbyname("SHA256"), NULL);
  for (int i = 0; i < PEER_SHA256; i++) {
    snprintf(text + 3 * i, 4, "%02x%s", hash[i], i + 1 < PEER_SHA256 ? ":" : "");
  }
  return zx_utf8(r, text);
}
