/* The host grants ordinary MIDI to one exact secure origin. A page cannot
 * grant itself access and this grant never permits system-exclusive traffic. */
static int midi_allowed(ZxRuntime *r, Node *page) {
  const char *grant = getenv("ZIRAN_HTML_MIDI_ORIGIN");
  if (!grant || !*grant || page->opaque_origin || !secure_context() ||
      !policy_enabled(r, page, "midi", grant)) {
    return 0;
  }
  return !strncmp(grant, "https://", 8) || !strcmp(grant, "http://127.0.0.1") ||
         !strncmp(grant, "http://127.0.0.1:", 17) ||
         !strcmp(grant, "http://localhost") || !strncmp(grant, "http://localhost:", 17);
}

#if defined(__linux__) && !defined(__ANDROID__)
#include <alsa/asoundlib.h>

/* Load the sequencer only for authorized documents. Each open port owns one
 * non-exported local endpoint, so closing it drops just that subscription. */
// clang-format off
#define MIDI_API(X) \
  X(seq_open) X(seq_close) X(seq_set_client_name) X(seq_client_info_sizeof)\
  X(seq_client_info_set_client) X(seq_query_next_client)\
  X(seq_client_info_get_client) X(seq_port_info_sizeof)\
  X(seq_port_info_set_client) X(seq_port_info_set_port) X(seq_query_next_port)\
  X(seq_port_info_get_port) X(seq_port_info_get_name) X(seq_port_info_get_type)\
  X(seq_port_info_get_capability) X(seq_create_simple_port) X(seq_connect_from)\
  X(seq_connect_to) X(seq_event_input) X(seq_event_output_direct)\
  X(midi_event_new) X(midi_event_free) X(midi_event_no_status)\
  X(midi_event_decode) X(midi_event_encode_byte) X(midi_event_reset_encode)
// clang-format on

static _Thread_local struct {
  void *library;
#define MIDI_DECL(name) __typeof__(&snd_##name) name;
  MIDI_API(MIDI_DECL)
#undef MIDI_DECL
} midi;

static snd_seq_t *midi_client(void) {
  if (!midi.library) {
    void *lib = dlopen("libasound.so.2", RTLD_NOW | RTLD_LOCAL);
    if (!lib) {
      return NULL;
    }
#define MIDI_LOAD(name)                                                                \
  if (!(midi.name = (__typeof__(midi.name))dlsym(lib, "snd_" #name))) {                \
    dlclose(lib);                                                                      \
    return NULL;                                                                       \
  }
    MIDI_API(MIDI_LOAD)
#undef MIDI_LOAD
#undef MIDI_API
    midi.library = lib;
  }
  snd_seq_t *seq = NULL;
  if (midi.seq_open(&seq, "default", SND_SEQ_OPEN_DUPLEX, SND_SEQ_NONBLOCK) < 0) {
    return NULL;
  }
  midi.seq_set_client_name(seq, "Ziran Web MIDI");
  return seq;
}

static ZxValue midi_ports(ZxRuntime *r) {
  snd_seq_t *seq = midi_client();
  if (!seq) {
    return zx_null();
  }
  ZxValue list = zx_array(r, NULL, 0);
  snd_seq_client_info_t *client = calloc(1, midi.seq_client_info_sizeof());
  snd_seq_port_info_t *port = calloc(1, midi.seq_port_info_sizeof());
  if (!client || !port) {
    free(client);
    free(port);
    midi.seq_close(seq);
    zx_error("out of memory");
  }
  midi.seq_client_info_set_client(client, -1);
  while (midi.seq_query_next_client(seq, client) >= 0) {
    int id = midi.seq_client_info_get_client(client);
    midi.seq_port_info_set_client(port, id);
    midi.seq_port_info_set_port(port, -1);
    while (midi.seq_query_next_port(seq, port) >= 0) {
      unsigned caps = midi.seq_port_info_get_capability(port);
      unsigned type = midi.seq_port_info_get_type(port);
      if ((caps & SND_SEQ_PORT_CAP_NO_EXPORT) ||
          !(type & (SND_SEQ_PORT_TYPE_MIDI_GENERIC | SND_SEQ_PORT_TYPE_SYNTHESIZER |
                    SND_SEQ_PORT_TYPE_SYNTH))) {
        continue;
      }
      for (int input = 0; input <= 1; input++) {
        unsigned need = input ? SND_SEQ_PORT_CAP_READ | SND_SEQ_PORT_CAP_SUBS_READ
                              : SND_SEQ_PORT_CAP_WRITE | SND_SEQ_PORT_CAP_SUBS_WRITE;
        if ((caps & need) == need) {
          ZxValue entry[] = {
              zx_number(id), zx_number(midi.seq_port_info_get_port(port)),
              zx_boolean(input), zx_utf8(r, midi.seq_port_info_get_name(port))};
          push(r, list, zx_array(r, entry, 4));
        }
      }
    }
  }
  free(client);
  free(port);
  midi.seq_close(seq);
  return list;
}

typedef struct {
  snd_seq_t *seq;
  snd_midi_event_t *codec;
  int local;
} MidiEndpoint;

static void midi_close(MidiEndpoint *endpoint) {
  if (endpoint->seq) {
    midi.seq_close(endpoint->seq);
    endpoint->seq = NULL;
  }
  if (endpoint->codec) {
    midi.midi_event_free(endpoint->codec);
    endpoint->codec = NULL;
  }
}

static void midi_free(void *value) {
  midi_close(value);
  free(value);
}

static const ZxClass midi_class = {"MIDI endpoint", midi_free, NULL};

static ZxValue midi_open(ZxRuntime *r, int client, int port, int input) {
  MidiEndpoint *e = calloc(1, sizeof *e);
  if (!e) {
    zx_error("out of memory");
  }
  e->seq = midi_client();
  if (!e->seq || midi.midi_event_new(0, &e->codec) < 0) {
    midi_free(e);
    return zx_null();
  }
  midi.midi_event_no_status(e->codec, 1);
  int caps = input ? SND_SEQ_PORT_CAP_WRITE : SND_SEQ_PORT_CAP_READ;
  e->local =
      midi.seq_create_simple_port(e->seq, "Web MIDI", caps | SND_SEQ_PORT_CAP_NO_EXPORT,
                                  SND_SEQ_PORT_TYPE_APPLICATION);
  if (e->local < 0 || (input ? midi.seq_connect_from : midi.seq_connect_to)(
                          e->seq, e->local, client, port) < 0) {
    midi_free(e);
    return zx_null();
  }
  return zx_userdata(r, &midi_class, e, zx_void());
}

static ZxValue midi_read(ZxRuntime *r, MidiEndpoint *e) {
  ZxValue batch = zx_array(r, NULL, 0);
  snd_seq_event_t *event;
  for (int i = 0; i < 128 && midi.seq_event_input(e->seq, &event) >= 0; i++) {
    if (event->type == SND_SEQ_EVENT_SYSEX) {
      continue;
    }
    unsigned char bytes[16];
    long n = midi.midi_event_decode(e->codec, bytes, sizeof bytes, event);
    if (n > 0) {
      push(r, batch, zx_numeric_array(r, ZX_TA_U8, bytes, (size_t)n));
    }
  }
  return batch;
}

static int midi_write(MidiEndpoint *e, ZxValue data) {
  int kind = 0;
  size_t size = 0;
  const unsigned char *bytes = zx_numeric_elements(data, &kind, &size);
  if (!bytes || kind != ZX_TA_U8) {
    return 0;
  }
  midi.midi_event_reset_encode(e->codec);
  for (size_t i = 0; i < size; i++) {
    snd_seq_event_t event = {0};
    if (bytes[i] == 0xf0) {
      return 0;
    }
    int ready = midi.midi_event_encode_byte(e->codec, bytes[i], &event);
    if (ready < 0) {
      return 0;
    }
    if (ready) {
      snd_seq_ev_set_source(&event, e->local);
      snd_seq_ev_set_subs(&event);
      snd_seq_ev_set_direct(&event);
      if (midi.seq_event_output_direct(e->seq, &event) < 0) {
        return 0;
      }
    }
  }
  return 1;
}
#endif

static ZxValue midi_host(ZxRuntime *r, Node *page, const char *action,
                         const ZxValue *args) {
  int allowed = midi_allowed(r, page);
  if (!strcmp(action, "midi permission")) {
    return zx_boolean(allowed);
  }
#if defined(__linux__) && !defined(__ANDROID__)
  if (allowed && !strcmp(action, "midi ports")) {
    return midi_ports(r);
  }
  if (allowed && !strcmp(action, "midi open")) {
    return midi_open(r, args[1].number, args[2].number, zx_truth(args[3]));
  }
  if (!strcmp(action, "midi close")) {
    MidiEndpoint *e = zx_userdata_data(args[1], &midi_class);
    if (e) {
      midi_close(e);
    }
  } else if (allowed) {
    MidiEndpoint *e = zx_userdata_data(args[1], &midi_class);
    if (e && e->seq) {
      return !strcmp(action, "midi read") ? midi_read(r, e)
                                          : zx_boolean(midi_write(e, args[2]));
    }
  }
#else
  (void)args;
#endif
  return zx_null();
}
