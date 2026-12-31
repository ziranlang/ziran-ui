#include "motion.h"
#include <limits.h>
#include <math.h>
#include <strings.h>
#include <string.h>

#define MOTION_PI 3.14159265358979323846

typedef enum {
  ALPHA_COLOR,
  COLOR,
  BYTE,
  SHORT,
  SIZE,
  NUMBER,
  FONT_SIZE,
  OPACITY,
  TRANSFORM,
  SHADOW
} PropertyKind;

typedef struct {
  const char *name;
  size_t offset, mode;
  unsigned flag;
  PropertyKind kind;
} Property;

#define FIELD(name, member, flag, kind)                                                \
  {name, offsetof(Style, member), sizeof(Style), flag, kind}
#define DIMENSION(name, member, mode, flag, kind)                                      \
  {name, offsetof(Style, member), offsetof(Style, mode), flag, kind}

static const Property properties[] = {
    FIELD("background-color", bg, STYLE_BG, ALPHA_COLOR),
    FIELD("color", color, STYLE_COLOR, ALPHA_COLOR),
    FIELD("border-color", border_color, STYLE_BORDER_COLOR, ALPHA_COLOR),
    FIELD("outline-color", outline_color, STYLE_OUTLINE, ALPHA_COLOR),
    FIELD("accent-color", accent, STYLE_ACCENT, COLOR),
    DIMENSION("width", width, width_mode, STYLE_WIDTH, SIZE),
    DIMENSION("height", height, height_mode, STYLE_HEIGHT, SIZE),
    DIMENSION("min-width", min_width, min_width_mode, STYLE_MIN_WIDTH, SHORT),
    DIMENSION("max-width", max_width, max_width_mode, STYLE_MAX_WIDTH, SHORT),
    FIELD("min-height", min_height, STYLE_MIN_HEIGHT, SHORT),
    FIELD("max-height", max_height, STYLE_MAX_HEIGHT, SHORT),
    FIELD("margin-top", margin[0], STYLE_MARGIN, SHORT),
    FIELD("margin-right", margin[1], STYLE_MARGIN, SHORT),
    FIELD("margin-bottom", margin[2], STYLE_MARGIN, SHORT),
    FIELD("margin-left", margin[3], STYLE_MARGIN, SHORT),
    FIELD("padding-top", padding[0], STYLE_PADDING, SHORT),
    FIELD("padding-right", padding[1], STYLE_PADDING, SHORT),
    FIELD("padding-bottom", padding[2], STYLE_PADDING, SHORT),
    FIELD("padding-left", padding[3], STYLE_PADDING, SHORT),
    FIELD("gap", gap, STYLE_GAP, SHORT),
    FIELD("flex-grow", grow, STYLE_GROW, NUMBER),
    FIELD("flex-shrink", shrink, STYLE_SHRINK, NUMBER),
    FIELD("font-size", size, STYLE_SIZE, FONT_SIZE),
    FIELD("font-weight", weight, STYLE_WEIGHT, BYTE),
    DIMENSION("line-height", line_height, line_height_relative, STYLE_LINE_HEIGHT,
              NUMBER),
    FIELD("letter-spacing", letter_spacing, STYLE_LETTER_SPACING, NUMBER),
    FIELD("border-radius", radius, STYLE_RADIUS, BYTE),
    FIELD("border-width", border, STYLE_BORDER, BYTE),
    FIELD("outline-width", outline, STYLE_OUTLINE, SHORT),
    FIELD("outline-offset", outline_offset, STYLE_OUTLINE_OFFSET, SHORT),
    FIELD("opacity", opacity, 0, OPACITY),
    FIELD("transform", transform, 0, TRANSFORM),
    FIELD("box-shadow", shadows, 0, SHADOW),
};

_Static_assert(sizeof properties / sizeof *properties == CSS_MOTION_PROPERTIES,
               "native CSS motion property count");

#undef FIELD
#undef DIMENSION

uint64_t css_motion_properties(const char *name) {
  if (!strcasecmp(name, "all")) {
    return (UINT64_C(1) << CSS_MOTION_PROPERTIES) - 1;
  }
  if (!strcasecmp(name, "background")) {
    name = "background-color";
  }
  size_t length = strlen(name);
  int shorthand = !strcasecmp(name, "margin") || !strcasecmp(name, "padding") ||
                  !strcasecmp(name, "border") || !strcasecmp(name, "outline") ||
                  !strcasecmp(name, "flex");
  uint64_t mask = 0;
  for (unsigned i = 0; i < CSS_MOTION_PROPERTIES; i++) {
    const char *property = properties[i].name;
    if (!strcasecmp(name, property) ||
        (shorthand && !strncasecmp(name, property, length) && property[length] == '-' &&
         strcmp(property, "border-radius") && strcmp(property, "outline-offset"))) {
      mask |= UINT64_C(1) << i;
    }
  }
  return mask;
}

CssMotionValue css_motion_get(const Style *style, unsigned index) {
  const Property *p = &properties[index];
  const unsigned char *bytes = (const unsigned char *)style;
  const void *value = bytes + p->offset;
  CssMotionValue result = {.specified = !!(style->flags & p->flag)};
  if (p->mode < sizeof *style) {
    result.mode = bytes[p->mode];
  }
  switch (p->kind) {
  case ALPHA_COLOR:
  case COLOR:
    result.number = *(const unsigned long *)value;
    break;
  case BYTE:
    result.number = *(const unsigned char *)value;
    break;
  case SIZE:
    result.number = *(const int *)value;
    break;
  case SHORT:
    result.number = *(const short *)value;
    break;
  case NUMBER:
  case FONT_SIZE:
    result.number = *(const float *)value;
    break;
  case OPACITY:
    result.number = style->opacity_set ? style->opacity : 1;
    result.specified = 1;
    break;
  case TRANSFORM:
    /* none interpolates as the identity. */
    if (style->transform_set) {
      memcpy(result.matrix, style->transform, sizeof style->transform);
      memcpy(result.matrix + 6, style->translate_percent, sizeof style->translate_percent);
    } else {
      result.matrix[0] = result.matrix[3] = 1;
    }
    result.specified = 1;
    break;
  case SHADOW:
    result.shadows.count = style->shadows.count;
    for (unsigned i = 0; i < style->shadows.count && i < 3; i++) {
      result.shadows.layers[i] = style->shadows.layers[i];
    }
    result.specified = 1;
    break;
  }
  return result;
}

static int identity(const float *m) {
  static const float none[10] = {1, 0, 0, 1};
  return !memcmp(m, none, sizeof none);
}

void css_motion_set(Style *style, unsigned index, CssMotionValue value) {
  const Property *p = &properties[index];
  unsigned char *bytes = (unsigned char *)style;
  void *field = bytes + p->offset;
  if (value.specified) {
    style->flags |= p->flag;
  }
  if (p->mode < sizeof *style) {
    bytes[p->mode] = value.mode;
  }
  switch (p->kind) {
  case ALPHA_COLOR:
  case COLOR:
    *(unsigned long *)field = (unsigned long)value.number;
    break;
  case BYTE:
    *(unsigned char *)field =
        (unsigned char)lround(fmin(UCHAR_MAX, fmax(0, value.number)));
    break;
  case SIZE:
    *(int *)field =
        (int)lround(fmin(STYLE_SIZE_MAX, fmax(-STYLE_SIZE_MAX, value.number)));
    break;
  case SHORT:
    *(short *)field = (short)lround(fmin(SHRT_MAX, fmax(SHRT_MIN, value.number)));
    break;
  case NUMBER:
    *(float *)field = (float)value.number;
    break;
  case FONT_SIZE:
    /* In steps, so that a slow animation opens a few fonts and not one per frame. */
    *(float *)field = (float)(round(fmin(UCHAR_MAX, fmax(0, value.number)) * 8) / 8);
    break;
  case OPACITY:
    style->opacity = (float)fmin(1, fmax(0, value.number));
    style->opacity_set = 1;
    break;
  case TRANSFORM:
    style->transform_set = !identity(value.matrix);
    memcpy(style->transform, value.matrix, sizeof style->transform);
    memcpy(style->translate_percent, value.matrix + 6, sizeof style->translate_percent);
    break;
  case SHADOW:
    style->shadows = value.shadows;
    break;
  }
}

static int same_shadows(const BoxShadows *a, const BoxShadows *b) {
  if (a->count != b->count) {
    return 0;
  }
  for (unsigned i = 0; i < a->count && i < 3; i++) {
    const BoxShadow *x = &a->layers[i], *y = &b->layers[i];
    if (x->x != y->x || x->y != y->y || x->blur != y->blur || x->spread != y->spread ||
        x->color != y->color || !x->inset != !y->inset) {
      return 0;
    }
  }
  return 1;
}

/* Lists of different lengths pad the short one with transparent, zero shadows of the
 * other's kind; inset and outer layers do not mix. */
static int shadow_pair(const BoxShadows *a, const BoxShadows *b, BoxShadow pa[3],
                       BoxShadow pb[3], unsigned *count) {
  *count = a->count > b->count ? a->count : b->count;
  for (unsigned i = 0; i < *count && i < 3; i++) {
    pa[i] = i < a->count ? a->layers[i] : (BoxShadow){.inset = b->layers[i].inset};
    pb[i] = i < b->count ? b->layers[i] : (BoxShadow){.inset = a->layers[i].inset};
    if (!pa[i].inset != !pb[i].inset) {
      return 0;
    }
  }
  return 1;
}

static uint32_t mix_argb(uint32_t a, uint32_t b, double t) {
  double alpha_a = (a >> 24) / 255.0, alpha_b = (b >> 24) / 255.0;
  double alpha = alpha_a + (alpha_b - alpha_a) * t;
  if (alpha <= 0) {
    return 0;
  }
  uint32_t result = (uint32_t)lround(fmin(1, alpha) * 255) << 24;
  for (unsigned bit = 0; bit < 24; bit += 8) {
    double x = ((a >> bit) & 255) * alpha_a, y = ((b >> bit) & 255) * alpha_b;
    result |= (uint32_t)lround(fmin(255, fmax(0, (x + (y - x) * t) / alpha))) << bit;
  }
  return result;
}

/* A 2D matrix as rotation, scale and shear (x' = R(angle) [sx shear; 0 sy] x + t),
 * the decomposition that CSS Transforms interpolates. */
typedef struct {
  double angle, sx, sy, shear, tx, ty;
} Unmatrix;

static Unmatrix unmatrix(const float *m) {
  Unmatrix u = {.tx = m[4], .ty = m[5]};
  u.sx = hypot(m[0], m[1]);
  u.angle = u.sx > 0 ? atan2(m[1], m[0]) : 0;
  double c = cos(u.angle), s = sin(u.angle);
  u.shear = c * m[2] + s * m[3];
  u.sy = -s * m[2] + c * m[3];
  return u;
}

static void interpolate_matrix(const float *a, const float *b, double t, float *out) {
  Unmatrix x = unmatrix(a), y = unmatrix(b);
  double turn = y.angle - x.angle;
  if (turn > MOTION_PI) {
    turn -= 2 * MOTION_PI;
  } else if (turn < -MOTION_PI) {
    turn += 2 * MOTION_PI;
  }
  double angle = x.angle + turn * t, sx = x.sx + (y.sx - x.sx) * t,
         sy = x.sy + (y.sy - x.sy) * t, shear = x.shear + (y.shear - x.shear) * t;
  double c = cos(angle), s = sin(angle);
  out[0] = (float)(c * sx);
  out[1] = (float)(s * sx);
  out[2] = (float)(c * shear - s * sy);
  out[3] = (float)(s * shear + c * sy);
  out[4] = (float)(x.tx + (y.tx - x.tx) * t);
  out[5] = (float)(x.ty + (y.ty - x.ty) * t);
  for (int i = 6; i < 10; i++) {
    out[i] = (float)(a[i] + (b[i] - a[i]) * t);
  }
}

int css_motion_equal(CssMotionValue a, CssMotionValue b) {
  return a.specified == b.specified && a.mode == b.mode && a.number == b.number &&
         !memcmp(a.matrix, b.matrix, sizeof a.matrix) &&
         same_shadows(&a.shadows, &b.shadows);
}

int css_motion_interpolable(unsigned index, CssMotionValue a, CssMotionValue b) {
  const Property *p = &properties[index];
  if (p->kind == SHADOW) {
    BoxShadow pa[3], pb[3];
    unsigned count;
    return shadow_pair(&a.shadows, &b.shadows, pa, pb, &count);
  }
  return a.mode == b.mode && a.specified && b.specified &&
         (p->kind != COLOR ||
          (a.number != STYLE_TRANSPARENT && b.number != STYLE_TRANSPARENT));
}

CssMotionValue css_motion_interpolate(unsigned index, CssMotionValue from,
                                      CssMotionValue to, double progress) {
  if (!css_motion_interpolable(index, from, to)) {
    return progress < 0.5 ? from : to;
  }
  PropertyKind kind = properties[index].kind;
  if (kind == TRANSFORM) {
    interpolate_matrix(from.matrix, to.matrix, progress, from.matrix);
    return from;
  }
  if (kind == SHADOW) {
    BoxShadow pa[3], pb[3];
    unsigned count;
    shadow_pair(&from.shadows, &to.shadows, pa, pb, &count);
    from.shadows.count = (unsigned char)count;
    for (unsigned i = 0; i < count && i < 3; i++) {
      BoxShadow *out = &from.shadows.layers[i];
      out->x = (short)lround(pa[i].x + (pb[i].x - pa[i].x) * progress);
      out->y = (short)lround(pa[i].y + (pb[i].y - pa[i].y) * progress);
      out->blur = (short)lround(fmax(0, pa[i].blur + (pb[i].blur - pa[i].blur) * progress));
      out->spread = (short)lround(pa[i].spread + (pb[i].spread - pa[i].spread) * progress);
      out->color = mix_argb(pa[i].color, pb[i].color, progress);
      out->inset = pa[i].inset;
    }
    return from;
  }
  if (kind == COLOR || kind == ALPHA_COLOR) {
    unsigned long a = (unsigned long)from.number, b = (unsigned long)to.number;
    unsigned long color = 0;
    unsigned from_alpha = kind == ALPHA_COLOR ? style_background_alpha(a) : 255;
    unsigned to_alpha = kind == ALPHA_COLOR ? style_background_alpha(b) : 255;
    double alpha = from_alpha + ((int)to_alpha - (int)from_alpha) * progress;
    if (alpha <= 0) {
      from.number = STYLE_TRANSPARENT;
      return from;
    }
    for (unsigned bit = 0; bit < 24; bit += 8) {
      int x = ((a >> bit) & 255) * from_alpha, y = ((b >> bit) & 255) * to_alpha;
      double channel = (x + (y - x) * progress) / alpha;
      color |= (unsigned long)lround(fmin(255, fmax(0, channel))) << bit;
    }
    from.number = style_background_color(color, (unsigned)lround(fmin(255, alpha)));
  } else {
    from.number += (to.number - from.number) * progress;
  }
  return from;
}
