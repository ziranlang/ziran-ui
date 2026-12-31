/* Query the default input's negotiated format without creating a recording stream.
 * The host may authorize metadata for one exact origin, independently of capture. */
#if defined(__linux__) && !defined(__ANDROID__)
#include <pulse/pulseaudio.h>

static void input_format(pa_context *context, const pa_source_info *source, int end,
                         void *data) {
  (void)context;
  if (!end && source && source->monitor_of_sink == PA_INVALID_INDEX) {
    *(pa_sample_spec *)data = source->sample_spec;
  }
}

static pa_sample_spec default_input_format(void) {
  pa_sample_spec format = {0};
  void *library = dlopen("libpulse.so.0", RTLD_NOW | RTLD_LOCAL);
  if (!library) {
    return format;
  }
#define PULSE(name)                                                                    \
  __typeof__(&pa_##name) name = (__typeof__(&pa_##name))dlsym(library, "pa_" #name);   \
  if (!name)                                                                           \
  goto done
  PULSE(mainloop_new);
  PULSE(mainloop_free);
  PULSE(mainloop_get_api);
  PULSE(mainloop_iterate);
  PULSE(context_new);
  PULSE(context_connect);
  PULSE(context_get_state);
  PULSE(context_get_source_info_by_name);
  PULSE(context_disconnect);
  PULSE(context_unref);
  PULSE(operation_get_state);
  PULSE(operation_unref);
#undef PULSE
  pa_mainloop *loop = mainloop_new();
  if (!loop) {
    goto done;
  }
  pa_context *client = context_new(mainloop_get_api(loop), "Ziran input metadata");
  if (client && !context_connect(client, NULL, PA_CONTEXT_NOAUTOSPAWN, NULL)) {
    pa_operation *query = NULL;
    for (int i = 0; i < 500; i++) {
      if (mainloop_iterate(loop, 0, NULL) < 0) {
        break;
      }
      pa_context_state_t state = context_get_state(client);
      if (!PA_CONTEXT_IS_GOOD(state)) {
        break;
      }
      if (state == PA_CONTEXT_READY && !query) {
        query = context_get_source_info_by_name(client, NULL, input_format, &format);
        if (!query) {
          break;
        }
      }
      if (query && operation_get_state(query) != PA_OPERATION_RUNNING) {
        break;
      }
      usleep(1000);
    }
    context_disconnect(client);
    if (query) {
      operation_unref(query);
    }
  }
  if (client) {
    context_unref(client);
  }
  mainloop_free(loop);
done:
  dlclose(library);
  return format;
}
#endif

static ZxValue audio_input_format(ZxRuntime *r, Node *page) {
#if defined(__linux__) && !defined(__ANDROID__)
  const char *grant = getenv("ZIRAN_HTML_AUDIO_INPUT_ORIGIN");
  if (grant && *grant && !page->opaque_origin && secure_context() &&
      policy_enabled(r, page, "microphone", grant)) {
    pa_sample_spec format = default_input_format();
    if (format.channels && format.rate) {
      ZxValue values[] = {zx_number(format.channels), zx_number(format.rate)};
      return zx_array(r, values, 2);
    }
  }
#else
  (void)r;
  (void)page;
#endif
  return zx_void();
}
