/* Public structure prefixes for x264 ABI 164. The versioned entry point must
 * match before the library can initialize any of these storage blocks. */
typedef struct {
  uint32_t cpu;
  int threads, lookahead, slices, deterministic, independent, sync;
  int width, height, format, depth, level;
  uint64_t rest[256];
} AvcParameters;

typedef struct {
  int type, qp, structure, key;
  int64_t pts, dts;
  void *parameters;
  int format, planes, stride[4];
  unsigned char *plane[4];
  uint64_t rest[64];
} AvcPicture;

typedef struct {
  int priority, type, start, first, last, size;
  unsigned char *payload;
  int padding;
} AvcNal;

typedef struct {
  uint8_t id;
  int32_t rate, area, buffer, bitrate, capacity;
  uint16_t motion;
  uint8_t constraints[6];
} AvcLevel;

typedef struct {
  void *library;
  const AvcLevel *levels;
  int (*preset)(AvcParameters *, const char *, const char *);
  int (*parse)(AvcParameters *, const char *, const char *);
  int (*profile)(AvcParameters *, const char *);
  void (*cleanup)(AvcParameters *);
  void *(*open)(AvcParameters *);
  void (*close)(void *);
  void (*init)(AvcPicture *);
  int (*encode)(void *, AvcNal **, int *, AvcPicture *, AvcPicture *);
} AvcLibrary;

static const AvcLibrary *avc_library(void) {
  static AvcLibrary avc;
  static const CodecSymbol symbols[] = {
      {"x264_encoder_open_164", offsetof(AvcLibrary, open)},
      {"x264_encoder_close", offsetof(AvcLibrary, close)},
      {"x264_levels", offsetof(AvcLibrary, levels)},
      {"x264_param_default_preset", offsetof(AvcLibrary, preset)},
      {"x264_param_parse", offsetof(AvcLibrary, parse)},
      {"x264_param_apply_profile", offsetof(AvcLibrary, profile)},
      {"x264_param_cleanup", offsetof(AvcLibrary, cleanup)},
      {"x264_picture_init", offsetof(AvcLibrary, init)},
      {"x264_encoder_encode", offsetof(AvcLibrary, encode)}};
  return open_codec_library(&avc, "libx264.so.164", symbols,
                            sizeof symbols / sizeof *symbols)
             ? &avc
             : NULL;
}

enum { AVC_I420 = 2, AVC_IDR = 1 };

static void *open_avc(ZxRuntime *r, ZxValue options, unsigned width, unsigned height) {
  const AvcLibrary *avc = avc_library();
  int id = (int)codec_option(r, options, "level", 0);
  double fps = codec_option(r, options, "framerate", 30);
  double kbps = ceil(codec_option(r, options, "bitrate", 0) / 1000);
  const AvcLevel *level = avc->levels;
  while (level->id && level->id != id) {
    level++;
  }
  unsigned x = (width + 15) / 16, y = (height + 15) / 16;
  if (!level->id || !width || !height || (width | height) & 1 || width > 16383 ||
      height > 16383 || x * y > (unsigned)level->area ||
      x * x > 8u * (unsigned)level->area || y * y > 8u * (unsigned)level->area ||
      !(fps > 0 && x * y * fps <= level->rate) ||
      !(kbps > 0 && kbps <= level->bitrate)) {
    return NULL;
  }
  AvcParameters p;
  if (avc->preset(&p, "veryfast", "zerolatency")) {
    return NULL;
  }
  p.threads = 1;
  p.width = (int)width;
  p.height = (int)height;
  p.format = AVC_I420;
  p.depth = 8;
  p.level = id;
  char rate[32], bitrate[32];
  snprintf(rate, sizeof rate, "%.6f", fps);
  snprintf(bitrate, sizeof bitrate, "%.0f", kbps);
  void *encoder = NULL;
  if (!avc->parse(&p, "fps", rate) && !avc->parse(&p, "bitrate", bitrate) &&
      !avc->parse(&p, "annexb", "1") && !avc->parse(&p, "repeat-headers", "1") &&
      !avc->parse(&p, "fullrange", "on") && !avc->parse(&p, "colormatrix", "bt709") &&
      !avc->parse(&p, "colorprim", "bt709") &&
      !avc->parse(&p, "transfer", "iec61966-2-1") && !avc->profile(&p, "baseline")) {
    encoder = avc->open(&p);
  }
  avc->cleanup(&p);
  return encoder;
}
