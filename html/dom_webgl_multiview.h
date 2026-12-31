/* WebGL 2 multiview uses array-texture layers. On GLES, a draw visits the
 * selected layers in order. A driver with OVR can submit all views at once.
 * Keep the attachment state on the framebuffer, never on a texture or binding. */
static WebGLObject *webgl_framebuffer(ZxValue state, GLenum target) {
  GLint id = 0;
  dom_gl.GetIntegerv(target == GL_READ_FRAMEBUFFER ? GL_READ_FRAMEBUFFER_BINDING
                                                   : GL_DRAW_FRAMEBUFFER_BINDING,
                     &id);
  return id ? webgl_find(state, WG_FRAMEBUFFER, id, zx_void()) : NULL;
}

static int webgl_view_slot(WebGLDevice *d, GLenum attachment) {
  if (attachment == GL_DEPTH_ATTACHMENT || attachment == GL_DEPTH_STENCIL_ATTACHMENT) {
    return d->colors;
  }
  if (attachment == GL_STENCIL_ATTACHMENT) {
    return d->colors + 1;
  }
  return attachment >= GL_COLOR_ATTACHMENT0 &&
                 attachment < GL_COLOR_ATTACHMENT0 + d->colors
             ? (int)(attachment - GL_COLOR_ATTACHMENT0)
             : -1;
}

static GLenum webgl_view_attachment(WebGLDevice *d, int i) {
  return i == d->colors  ? GL_DEPTH_ATTACHMENT
         : i > d->colors ? GL_STENCIL_ATTACHMENT
                         : GL_COLOR_ATTACHMENT0 + i;
}

/* Update metadata only after GLES has accepted the attachment change. */
static void webgl_record_view(WebGLDevice *d, ZxValue state, GLenum target,
                              GLenum attachment, WebGLView view) {
  if (!webgl_enabled(d, WX_MULTIVIEW)) {
    return;
  }
  GLenum error = dom_gl.GetError();
  if (error) {
    webgl_error(d, error);
    return;
  }
  WebGLObject *fb = webgl_framebuffer(state, target);
  int slot = webgl_view_slot(d, attachment);
  if (fb && fb->layers && slot >= 0) {
    fb->layers[slot] = view;
    if (attachment == GL_DEPTH_STENCIL_ATTACHMENT) {
      fb->layers[slot + 1] = view;
    }
  }
}

static void webgl_attach_views(WebGLDevice *d, ZxValue state, const GLuint *a,
                               WebGLObject *texture) {
  GLenum target = a[0], attachment = a[1];
  GLint level = a[3], base = a[4], count = a[5];
  if (!webgl_target(d, WG_FRAMEBUFFER, target) || webgl_view_slot(d, attachment) < 0) {
    webgl_error(d, GL_INVALID_ENUM);
    return;
  }
  WebGLObject *fb = webgl_framebuffer(state, target);
  if (!fb || (texture && texture->target != GL_TEXTURE_2D_ARRAY)) {
    webgl_error(d, GL_INVALID_OPERATION);
    return;
  }
  if (texture && (base < 0 || count < 1 || count > d->max_views ||
                  base > d->max_layers - count || level < 0)) {
    webgl_error(d, GL_INVALID_VALUE);
    return;
  }
  if (!fb->layers && texture) {
    fb->layers = calloc(d->colors + 2, sizeof *fb->layers);
    if (!fb->layers) {
      webgl_error(d, GL_OUT_OF_MEMORY);
      return;
    }
  }
  WebGLView view =
      texture ? (WebGLView){texture->id, level, base, count} : (WebGLView){0};
  if (d->native_views) {
    dom_gl.FramebufferTextureMultiviewOVR(target, attachment, view.texture, view.level,
                                          view.base, texture ? count : 1);
  } else {
    dom_gl.FramebufferTextureLayer(target, attachment, view.texture, view.level,
                                   view.base);
  }
  webgl_record_view(d, state, target, attachment, view);
}

/* Zero denotes incompatible attachments. Ordinary targets have one view. */
static int webgl_views(WebGLDevice *d, ZxValue state, GLenum target,
                       WebGLObject **frame) {
  *frame = NULL;
  if (!webgl_enabled(d, WX_MULTIVIEW)) {
    return 1;
  }
  WebGLObject *fb = webgl_framebuffer(state, target);
  if (!fb || !fb->layers) {
    return 1;
  }
  int count = 0, base = 0;
  for (int i = 0; i < d->colors + 2; i++) {
    WebGLView v = fb->layers[i];
    if (!v.texture) {
      GLint type = 0;
      dom_gl.GetFramebufferAttachmentParameteriv(target, webgl_view_attachment(d, i),
                                                 GL_FRAMEBUFFER_ATTACHMENT_OBJECT_TYPE,
                                                 &type);
      if (type == GL_NONE) {
        continue;
      }
      v.count = 1;
    }
    if (count && (v.count != count || v.base != base)) {
      return 0;
    }
    base = v.base;
    count = v.count;
  }
  *frame = fb;
  return count ? count : 1;
}

static int webgl_readable(WebGLDevice *d, ZxValue state) {
  WebGLObject *fb;
  if (webgl_views(d, state, GL_READ_FRAMEBUFFER, &fb) != 1) {
    webgl_error(d, GL_INVALID_FRAMEBUFFER_OPERATION);
    return 0;
  }
  return 1;
}

static void webgl_select_view(WebGLDevice *d, WebGLObject *fb, GLint index) {
  for (int i = 0; i < d->colors + 2; i++) {
    WebGLView v = fb->layers[i];
    if (v.texture) {
      dom_gl.FramebufferTextureLayer(GL_DRAW_FRAMEBUFFER, webgl_view_attachment(d, i),
                                     v.texture, v.level, v.base + index);
    }
  }
}

/* Run the base layer last so subsequent queries see the original attachment. */
static int webgl_passes(WebGLDevice *d, ZxValue state, WebGLObject **fb,
                        WebGLObject *program) {
  int count = webgl_views(d, state, GL_DRAW_FRAMEBUFFER, fb);
  if (!count) {
    webgl_error(d, GL_INVALID_FRAMEBUFFER_OPERATION);
    return 0;
  }
  if (count > 1 && program) {
    GLboolean active = 0, paused = 0;
    dom_gl.GetBooleanv(GL_TRANSFORM_FEEDBACK_ACTIVE, &active);
    dom_gl.GetBooleanv(GL_TRANSFORM_FEEDBACK_PAUSED, &paused);
    if (active && !paused) {
      webgl_error(d, GL_INVALID_OPERATION);
      return 0;
    }
  }
  if (d->native_views) {
    return 1;
  }
  if (program && count != (program->views ? program->views : 1)) {
    webgl_error(d, GL_INVALID_OPERATION);
    return 0;
  }
  return count;
}

/* Lower the multiview shader input to the current array layer. Tokenize
 * directives and layout qualifiers so comments cannot enable the extension. */
#define WEBGL_VIEW_ID "zx_ViewID_OVR"

static char *webgl_glsl_space(char *p) {
  for (;;) {
    p += strspn(p, " \t\r\n");
    if (!strncmp(p, "//", 2)) {
      p += strcspn(p, "\n");
    } else if (!strncmp(p, "/*", 2)) {
      char *end = strstr(p + 2, "*/");
      if (!end) {
        return p + strlen(p);
      }
      p = end + 2;
    } else {
      return p;
    }
  }
}

static int webgl_glsl_word(char **cursor, const char *word) {
  char *p = webgl_glsl_space(*cursor);
  size_t n = strlen(word);
  if (strncmp(p, word, n) || (n > 1 && (isalnum((unsigned char)p[n]) || p[n] == '_'))) {
    return 0;
  }
  *cursor = p + n;
  return 1;
}

static void webgl_view_source(WebGLDevice *d, WebGLObject *shader, char *input) {
  shader->views = 0;
  char *p = input, *insert = NULL;
  int enabled = 0;
  while (*(p = webgl_glsl_space(p))) {
    char *start = p;
    if (*p == '#') {
      char *next = p + 1;
      p += strcspn(p, "\r\n");
      if (webgl_glsl_word(&next, "extension") &&
          webgl_glsl_word(&next, "GL_OVR_multiview2") && webgl_glsl_word(&next, ":") &&
          (webgl_glsl_word(&next, "require") || webgl_glsl_word(&next, "enable") ||
           webgl_glsl_word(&next, "warn")) &&
          next <= p) {
        memset(start, ' ', next - start);
        enabled = 1;
      }
      continue;
    }
    if (!insert) {
      insert = p;
    }
    char *next = p;
    if (enabled && webgl_glsl_word(&next, "layout") && webgl_glsl_word(&next, "(") &&
        webgl_glsl_word(&next, "num_views") && webgl_glsl_word(&next, "=")) {
      char *number = webgl_glsl_space(next);
      long count = strtol(number, &next, 0);
      if (count > 0 && count <= d->max_views &&
          (!shader->views || shader->views == count) && webgl_glsl_word(&next, ")") &&
          webgl_glsl_word(&next, "in") && webgl_glsl_word(&next, ";")) {
        shader->views = count;
        for (; p < next; p++) {
          if (*p != '\n') {
            *p = ' ';
          }
        }
        continue;
      }
    }
    if (enabled && webgl_glsl_word(&p, "gl_ViewID_OVR")) {
      memcpy(start, WEBGL_VIEW_ID, sizeof(WEBGL_VIEW_ID) - 1);
      continue;
    }
    if (isalnum((unsigned char)*p) || *p == '_') {
      do {
        p++;
      } while (isalnum((unsigned char)*p) || *p == '_');
    } else {
      p++;
    }
  }
  if (enabled && insert) {
    const char *parts[] = {input, "uniform highp uint " WEBGL_VIEW_ID ";\n", insert};
    GLint lengths[] = {insert - input, -1, -1};
    dom_gl.ShaderSource(shader->id, 3, parts, lengths);
  } else {
    dom_gl.ShaderSource(shader->id, 1, (const char *const *)&input, NULL);
  }
}
