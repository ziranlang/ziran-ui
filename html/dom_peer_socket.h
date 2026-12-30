/* What peer connections need from the network: datagrams on UDP sockets, the addresses
 * of this computer and those of other hosts. library/peer-connection.js has the rest.
 */
#include <arpa/inet.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <netdb.h>
#include <netinet/in.h>
#include <sys/socket.h>

enum { PEER_DATAGRAM = 65536, PEER_BATCH = 256 };

typedef struct {
  int fd;
} PeerSocket;

static void close_peer_socket(void *pointer) {
  PeerSocket *s = pointer;
  if (s->fd >= 0) {
    close(s->fd);
  }
  free(s);
}

static const ZxClass peer_socket_class = {"PeerSocket", close_peer_socket, NULL};

static PeerSocket *peer_socket(ZxValue value) {
  PeerSocket *s = zx_userdata_data(value, &peer_socket_class);
  if (!s) {
    zx_error("expected a peer socket");
  }
  return s;
}

/* Reads a numeric address into STORE. Gives its size, or 0 for a name. */
static socklen_t peer_address(ZxRuntime *r, ZxValue host, double port,
                              struct sockaddr_storage *store) {
  char *text = zx_to_utf8(r, host);
  struct sockaddr_in *four = (struct sockaddr_in *)store;
  struct sockaddr_in6 *six = (struct sockaddr_in6 *)store;
  memset(store, 0, sizeof *store);
  socklen_t size = 0;
  if (inet_pton(AF_INET, text, &four->sin_addr) == 1) {
    four->sin_family = AF_INET;
    four->sin_port = htons((uint16_t)port);
    size = sizeof *four;
  } else if (inet_pton(AF_INET6, text, &six->sin6_addr) == 1) {
    six->sin6_family = AF_INET6;
    six->sin6_port = htons((uint16_t)port);
    size = sizeof *six;
  }
  free(text);
  return size;
}

static ZxValue peer_host(ZxRuntime *r, const struct sockaddr *address, int *port) {
  char text[INET6_ADDRSTRLEN] = "";
  if (address->sa_family == AF_INET) {
    const struct sockaddr_in *four = (const struct sockaddr_in *)address;
    inet_ntop(AF_INET, &four->sin_addr, text, sizeof text);
    *port = ntohs(four->sin_port);
  } else {
    const struct sockaddr_in6 *six = (const struct sockaddr_in6 *)address;
    inet_ntop(AF_INET6, &six->sin6_addr, text, sizeof text);
    *port = ntohs(six->sin6_port);
  }
  return zx_utf8(r, text);
}

/* The addresses at which others can reach this computer. Without a network that is only
 * the computer itself. */
static ZxValue peer_addresses(ZxRuntime *r) {
  ZxValue out = zx_array(r, NULL, 0);
  struct ifaddrs *all = NULL;
  if (!getifaddrs(&all)) {
    for (struct ifaddrs *i = all; i; i = i->ifa_next) {
      const struct sockaddr *a = i->ifa_addr;
      if (!a || !(i->ifa_flags & IFF_UP) || (i->ifa_flags & IFF_LOOPBACK) ||
          (a->sa_family != AF_INET && a->sa_family != AF_INET6) ||
          (a->sa_family == AF_INET6 &&
           IN6_IS_ADDR_LINKLOCAL(&((const struct sockaddr_in6 *)a)->sin6_addr))) {
        continue;
      }
      int port;
      push(r, out, peer_host(r, a, &port));
    }
    freeifaddrs(all);
  }
  if (!out.heap->length) {
    push(r, out, zx_utf8(r, "127.0.0.1"));
  }
  return out;
}

/* open(address): [socket, port], or nothing when the address cannot be used. */
static ZxValue open_peer_socket(ZxRuntime *r, ZxValue host) {
  struct sockaddr_storage store;
  socklen_t size = peer_address(r, host, 0, &store);
  int fd =
      size ? socket(store.ss_family, SOCK_DGRAM | SOCK_NONBLOCK | SOCK_CLOEXEC, 0) : -1;
  int room = 1 << 20;
  if (fd < 0) {
    return zx_void();
  }
  setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &room, sizeof room);
  setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &room, sizeof room);
  if (bind(fd, (struct sockaddr *)&store, size) ||
      getsockname(fd, (struct sockaddr *)&store, &size)) {
    close(fd);
    return zx_void();
  }
  PeerSocket *s = malloc(sizeof *s);
  if (!s) {
    zx_error("out of memory");
  }
  s->fd = fd;
  int port;
  peer_host(r, (struct sockaddr *)&store, &port);
  ZxValue pair[] = {zx_userdata(r, &peer_socket_class, s, zx_void()), zx_number(port)};
  return zx_array(r, pair, 2);
}

/* send(socket, host, port, bytes): whether the system took the datagram. */
static ZxValue send_datagram(ZxRuntime *r, const ZxValue *args) {
  PeerSocket *s = peer_socket(args[0]);
  struct sockaddr_storage store;
  socklen_t to = peer_address(r, args[1], args[2].number, &store);
  size_t size;
  const unsigned char *bytes = codec_bytes(r, args[3], &size);
  return zx_boolean(to && s->fd >= 0 &&
                    sendto(s->fd, bytes, size, MSG_NOSIGNAL, (struct sockaddr *)&store,
                           to) == (ssize_t)size);
}

/* read(socket): what came in, as [bytes, host, port] each. */
static ZxValue read_datagrams(ZxRuntime *r, ZxValue socket) {
  static _Thread_local unsigned char bytes[PEER_DATAGRAM];
  PeerSocket *s = peer_socket(socket);
  ZxValue out = zx_array(r, NULL, 0);
  for (int i = 0; s->fd >= 0 && i < PEER_BATCH; i++) {
    struct sockaddr_storage store;
    socklen_t from = sizeof store;
    ssize_t size =
        recvfrom(s->fd, bytes, sizeof bytes, 0, (struct sockaddr *)&store, &from);
    if (size < 0) {
      if (errno == ECONNREFUSED || errno == EINTR) {
        continue;
      }
      break;
    }
    int port;
    ZxValue host = peer_host(r, (struct sockaddr *)&store, &port);
    ZxValue item[] = {zx_numeric_array(r, ZX_TA_U8, bytes, (size_t)size), host,
                      zx_number(port)};
    push(r, out, zx_array(r, item, 3));
  }
  return out;
}

/* The search for the addresses of a name. It runs on a thread, because the system can
 * take seconds. Whoever is last, the thread or the page, frees it. */
typedef struct {
  char *name;
  struct addrinfo *found;
  int done, users;
} PeerLookup;

static void leave_lookup(void *pointer) {
  PeerLookup *look = pointer;
  if (__atomic_sub_fetch(&look->users, 1, __ATOMIC_ACQ_REL)) {
    return;
  }
  if (look->found) {
    freeaddrinfo(look->found);
  }
  free(look->name);
  free(look);
}

static const ZxClass peer_lookup_class = {"PeerLookup", leave_lookup, NULL};

static void *run_lookup(void *pointer) {
  PeerLookup *look = pointer;
  struct addrinfo wanted = {.ai_family = AF_UNSPEC, .ai_socktype = SOCK_DGRAM};
  if (getaddrinfo(look->name, NULL, &wanted, &look->found)) {
    look->found = NULL;
  }
  __atomic_store_n(&look->done, 1, __ATOMIC_RELEASE);
  leave_lookup(look);
  return NULL;
}

static ZxValue start_lookup(ZxRuntime *r, ZxValue name) {
  PeerLookup *look = calloc(1, sizeof *look);
  if (!look) {
    zx_error("out of memory");
  }
  look->name = zx_to_utf8(r, name);
  look->users = 2;
  pthread_t thread;
  if (pthread_create(&thread, NULL, run_lookup, look)) {
    look->users = 1;
    look->done = 1;
  } else {
    pthread_detach(thread);
  }
  return zx_userdata(r, &peer_lookup_class, look, zx_void());
}

/* The addresses that a search found, or nothing while it goes on. */
static ZxValue read_lookup(ZxRuntime *r, ZxValue value) {
  PeerLookup *look = zx_userdata_data(value, &peer_lookup_class);
  if (!__atomic_load_n(&look->done, __ATOMIC_ACQUIRE)) {
    return zx_void();
  }
  ZxValue out = zx_array(r, NULL, 0);
  for (struct addrinfo *i = look->found; i; i = i->ai_next) {
    int port;
    push(r, out, peer_host(r, i->ai_addr, &port));
  }
  return out;
}
