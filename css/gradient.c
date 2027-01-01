#include "gradient.h"
#include <math.h>
#include <stddef.h>
#include <stdlib.h>
#include <stdio.h>
#include <string.h>
#include <strings.h>

#define GRADIENT_PI 3.14159265358979323846

typedef struct {
  const char *start;
  size_t length;
} Slice;

static int copy(Slice s, char *out, size_t capacity) {
  if (s.length >= capacity) {
    return 0;
  }
  memcpy(out, s.start, s.length);
  out[s.length] = 0;
  return 1;
}

/* Commas and spaces inside functions/strings do not split components. */
static int parts(const char *text, int comma, Slice *out, unsigned capacity) {
  const char *cursor = text, *begin = NULL, *end = NULL;
  int closing[32], depth = 0, after_comma = 0;
  unsigned count = 0;
  for (;;) {
    CssLexeme token;
    css_token_next(&cursor, &token);
    int kind = token.kind;
    if (token.truncated || kind == CSS_TOKEN_BAD_STRING || kind == CSS_TOKEN_BAD_URL) {
      return -1;
    }
    if (!kind || (!depth && (comma ? kind == ',' : kind == CSS_TOKEN_WHITESPACE))) {
      if (begin) {
        if (count == capacity) {
          return -1;
        }
        out[count++] = (Slice){begin, (size_t)(end - begin)};
        begin = end = NULL;
      } else if (comma && kind == ',') {
        return -1;
      }
      if (!kind) {
        return depth || after_comma ? -1 : (int)count;
      }
      if (comma) {
        after_comma = 1;
      }
      continue;
    }
    if (!depth && !begin && kind == CSS_TOKEN_WHITESPACE) {
      continue;
    }
    if (!begin) {
      begin = token.start;
      after_comma = 0;
    }
    if (kind == '(' || kind == '[' || kind == '{' || kind == CSS_TOKEN_FUNCTION) {
      if (depth == 32) {
        return -1;
      }
      closing[depth++] = kind == '[' ? ']' : kind == '{' ? '}' : ')';
    } else if (kind == ')' || kind == ']' || kind == '}') {
      if (!depth || kind != closing[--depth]) {
        return -1;
      }
    }
    if (kind != CSS_TOKEN_WHITESPACE) {
      end = cursor;
    }
  }
}

static int keyword(Slice s, const char *name) {
  char text[128];
  const char *cursor = text;
  CssLexeme token;
  if (!copy(s, text, sizeof text)) {
    return 0;
  }
  css_token_next(&cursor, &token);
  return token.kind == CSS_TOKEN_IDENT && !token.truncated &&
         !strcasecmp(token.text, name) && !*cursor;
}

static int numeric(Slice s, const CssNumericContext *context, int angle,
                   CssNumeric *out) {
  char text[512];
  CssNumeric value;
  if (!copy(s, text, sizeof text) || !css_numeric_read(text, context, &value) ||
      fabs(value.value) > 1e9) {
    return 0;
  }
  if (value.unit == CSS_NUM_NUMBER && value.value == 0) {
    value.unit = angle ? CSS_NUM_DEG : CSS_NUM_PX;
  }
  if (value.unit != CSS_NUM_PERCENT &&
      value.unit != (angle ? CSS_NUM_DEG : CSS_NUM_PX)) {
    return 0;
  }
  *out = value;
  return 1;
}

static int position(Slice *tokens, int count, const CssNumericContext *context,
                    CssGradient *g) {
  if (count < 1 || count > 4) {
    return 0;
  }
  int assigned[2] = {0, 0};
  if (count <= 2) {
    int swapped = keyword(tokens[0], "top") || keyword(tokens[0], "bottom") ||
                  (count == 2 && keyword(tokens[0], "center") &&
                   (keyword(tokens[1], "left") || keyword(tokens[1], "right")));
    for (int i = 0; i < count; i++) {
      int axis = swapped ? 1 - i : i;
      if (keyword(tokens[i], "center")) {
        g->center[axis] = (CssNumeric){50, CSS_NUM_PERCENT};
      } else if (keyword(tokens[i], axis ? "top" : "left")) {
        g->center[axis] = (CssNumeric){0, CSS_NUM_PERCENT};
      } else if (keyword(tokens[i], axis ? "bottom" : "right")) {
        g->center[axis] = (CssNumeric){100, CSS_NUM_PERCENT};
      } else if (swapped || !numeric(tokens[i], context, 0, &g->center[axis])) {
        return 0;
      }
    }
    return 1;
  }
  for (int i = 0; i < count; i++) {
    if (keyword(tokens[i], "center")) {
      int axis = assigned[0]   ? 1
                 : assigned[1] ? 0
                 : i + 1 < count && (keyword(tokens[i + 1], "left") ||
                                     keyword(tokens[i + 1], "right"))
                     ? 1
                     : 0;
      if (assigned[axis]) {
        return 0;
      }
      assigned[axis] = 1;
      g->center[axis] = (CssNumeric){50, CSS_NUM_PERCENT};
      continue;
    }
    int axis = keyword(tokens[i], "left") || keyword(tokens[i], "right")   ? 0
               : keyword(tokens[i], "top") || keyword(tokens[i], "bottom") ? 1
                                                                           : -1;
    if (axis < 0 || assigned[axis]) {
      return 0;
    }
    assigned[axis] = 1;
    g->from_end[axis] = keyword(tokens[i], axis ? "bottom" : "right");
    g->center[axis] = (CssNumeric){0, CSS_NUM_PX};
    if (i + 1 < count) {
      CssNumeric offset;
      if (numeric(tokens[i + 1], context, 0, &offset)) {
        g->center[axis] = offset;
        i++;
      }
    }
  }
  return assigned[0] && assigned[1];
}

int css_position_read(const char *text, const CssNumericContext *ctx, CssNumeric out[2],
                      unsigned char end[2]) {
  Slice tokens[4];
  int n = parts(text, 0, tokens, 4);
  CssGradient g = {0};
  g.center[0] = g.center[1] = (CssNumeric){50, CSS_NUM_PERCENT};
  if (!position(tokens, n, ctx, &g)) {
    return 0;
  }
  memcpy(out, g.center, sizeof g.center);
  memcpy(end, g.from_end, sizeof g.from_end);
  return 1;
}

static int prelude(Slice slice, const CssNumericContext *context, CssGradient *g) {
  char text[512];
  Slice tokens[16];
  if (!copy(slice, text, sizeof text)) {
    return 0;
  }
  int count = parts(text, 0, tokens, 16);
  if (count < 1) {
    return 0;
  }
  /* Explicit interpolation is shared by all three image functions. */
  for (int i = 0; i < count; i++) {
    if (keyword(tokens[i], "in")) {
      if (i + 1 >= count) {
        return 0;
      }
      static const char *const spaces[] = {"srgb", "srgb-linear", "oklab", "oklch"};
      int space = -1;
      for (int k = 0; k < 4; k++) {
        if (keyword(tokens[i + 1], spaces[k])) {
          space = k;
        }
      }
      if (space < 0) {
        return 0;
      }
      g->space = (unsigned char)space;
      g->linear_light = space == CSS_GRADIENT_SRGB_LINEAR;
      int used = 2;
      /* A polar space may name its hue interpolation method. */
      static const char *const hues[] = {"shorter", "longer", "increasing",
                                         "decreasing"};
      for (int k = 0; k < 4 && space == CSS_GRADIENT_OKLCH && i + 2 < count; k++) {
        if (keyword(tokens[i + 2], hues[k])) {
          if (i + 3 >= count || !keyword(tokens[i + 3], "hue")) {
            return 0;
          }
          g->hue = (unsigned char)k;
          used = 4;
        }
      }
      memmove(tokens + i, tokens + i + used,
              (size_t)(count - i - used) * sizeof *tokens);
      count -= used;
      for (int j = 0; j < count; j++) {
        if (keyword(tokens[j], "in")) {
          return 0;
        }
      }
      break;
    }
  }
  if (!count) {
    return 1;
  }
  if (g->kind == 0) {
    if (count == 1) {
      CssNumeric angle;
      if (!numeric(tokens[0], context, 1, &angle) || angle.unit != CSS_NUM_DEG) {
        return 0;
      }
      g->angle = angle.value;
      return 1;
    }
    if (count < 2 || count > 3 || !keyword(tokens[0], "to")) {
      return 0;
    }
    for (int i = 1; i < count; i++) {
      int x = keyword(tokens[i], "left") ? -1 : keyword(tokens[i], "right") ? 1 : 0;
      int y = keyword(tokens[i], "top") ? -1 : keyword(tokens[i], "bottom") ? 1 : 0;
      if ((!x && !y) || (x && g->direction_x) || (y && g->direction_y)) {
        return 0;
      }
      g->direction_x += x;
      g->direction_y += y;
    }
    return 1;
  }
  int at = count;
  for (int i = 0; i < count; i++) {
    if (keyword(tokens[i], "at")) {
      at = i;
      break;
    }
  }
  if (at < count && !position(tokens + at + 1, count - at - 1, context, g)) {
    return 0;
  }
  count = at;
  if (g->kind == 2) {
    if (!count) {
      return 1;
    }
    CssNumeric angle;
    if (count != 2 || !keyword(tokens[0], "from") ||
        !numeric(tokens[1], context, 1, &angle) || angle.unit != CSS_NUM_DEG) {
      return 0;
    }
    g->angle = angle.value;
    return 1;
  }
  int shape = 0, extent = 0, radii = 0;
  for (int i = 0; i < count; i++) {
    if (keyword(tokens[i], "circle") || keyword(tokens[i], "ellipse")) {
      if (shape++) {
        return 0;
      }
      g->circle = keyword(tokens[i], "circle");
      continue;
    }
    static const char *const extents[] = {"farthest-corner", "closest-side",
                                          "farthest-side", "closest-corner"};
    int found = 0;
    for (int k = 0; k < 4; k++) {
      if (keyword(tokens[i], extents[k])) {
        if (extent++ || radii) {
          return 0;
        }
        g->extent = k;
        found = 1;
        break;
      }
    }
    if (found) {
      continue;
    }
    if (extent || radii == 2 || !numeric(tokens[i], context, 0, &g->radius[radii]) ||
        g->radius[radii].value < 0) {
      return 0;
    }
    radii++;
  }
  if (radii) {
    if ((shape && g->circle && radii != 1) || (shape && !g->circle && radii != 2) ||
        (radii == 1 && g->radius[0].unit == CSS_NUM_PERCENT)) {
      return 0;
    }
    g->circle = radii == 1;
    g->explicit_size = 1;
    if (radii == 1) {
      g->radius[1] = g->radius[0];
    }
  }
  return 1;
}

static int stop(Slice slice, const Style *style, const Style *parent,
                const CssNumericContext *context, CssGradient *g) {
  char text[512], color_text[512];
  Slice tokens[4];
  if (!copy(slice, text, sizeof text)) {
    return 0;
  }
  int count = parts(text, 0, tokens, 4);
  if (count < 1 || count > 3 || !copy(tokens[0], color_text, sizeof color_text)) {
    return 0;
  }
  unsigned rgb, alpha;
  if (!css_color(color_text, style, parent, &rgb, &alpha)) {
    if (count != 1 || !g->count || g->stops[g->count - 1].hinted ||
        !numeric(tokens[0], context, g->kind == 2, &g->stops[g->count - 1].hint)) {
      return 0;
    }
    g->stops[g->count - 1].hinted = 1;
    return 1;
  }
  unsigned number = count == 3 ? 2 : 1;
  if (g->count + number > CSS_GRADIENT_STOPS) {
    return 0;
  }
  for (unsigned i = 0; i < number; i++) {
    CssGradientStop value = {.color = (alpha << 24) | rgb};
    if (count > 1) {
      if (!numeric(tokens[1 + i], context, g->kind == 2, &value.position)) {
        return 0;
      }
      value.positioned = 1;
    }
    g->stops[g->count++] = value;
  }
  return 1;
}

int css_gradient_read(const char *text, const Style *style, const Style *parent,
                      const CssNumericContext *context, CssGradient *out) {
  if (!text || !out || strlen(text) >= 4096) {
    return 0;
  }
  const char *cursor = text, *begin;
  CssLexeme token;
  do {
    css_token_next(&cursor, &token);
  } while (token.kind == CSS_TOKEN_WHITESPACE);
  if (token.kind != CSS_TOKEN_FUNCTION || token.truncated) {
    return 0;
  }
  CssGradient g = {.angle = 180,
                   .center = {{50, CSS_NUM_PERCENT}, {50, CSS_NUM_PERCENT}}};
  const char *name = token.text;
  if (!strncasecmp(name, "repeating-", 10)) {
    g.repeating = 1;
    name += 10;
  }
  if (!strcasecmp(name, "linear-gradient")) {
    g.kind = 0;
  } else if (!strcasecmp(name, "radial-gradient")) {
    g.kind = 1;
  } else if (!strcasecmp(name, "conic-gradient")) {
    g.kind = 2;
    g.angle = 0;
  } else {
    return 0;
  }
  begin = cursor;
  int depth = 1;
  while (depth) {
    css_token_next(&cursor, &token);
    if (!token.kind || token.kind == CSS_TOKEN_BAD_STRING ||
        token.kind == CSS_TOKEN_BAD_URL || token.truncated) {
      return 0;
    }
    if (token.kind == CSS_TOKEN_FUNCTION || token.kind == '(') {
      if (++depth > 32) {
        return 0;
      }
    } else if (token.kind == ')') {
      depth--;
    }
  }
  size_t length = (size_t)(token.start - begin);
  do {
    css_token_next(&cursor, &token);
  } while (token.kind == CSS_TOKEN_WHITESPACE);
  if (token.kind) {
    return 0;
  }
  char content[4096];
  memcpy(content, begin, length);
  content[length] = 0;
  Slice segments[CSS_GRADIENT_STOPS + 1];
  int count = parts(content, 1, segments, CSS_GRADIENT_STOPS + 1);
  if (count < 2) {
    return 0;
  }
  int first = 0;
  CssGradient candidate = g;
  if (prelude(segments[0], context, &candidate)) {
    g = candidate;
    first = 1;
  }
  for (int i = first; i < count; i++) {
    if (!stop(segments[i], style, parent, context, &g)) {
      return 0;
    }
  }
  if (g.count < 2 || g.stops[g.count - 1].hinted) {
    return 0;
  }
  *out = g;
  return 1;
}

static double resolve(CssNumeric value, double extent, int angular) {
  return value.unit == CSS_NUM_PERCENT ? value.value * extent / 100
         : angular                     ? value.value / 360
                                       : value.value;
}

int css_gradient_prepare(const CssGradient *g, double width, double height,
                         CssGradientPaint *out) {
  if (!g || !out || !isfinite(width) || !isfinite(height) || width <= 0 ||
      height <= 0 || width > 1e9 || height > 1e9 || g->count < 2 ||
      g->count > CSS_GRADIENT_STOPS) {
    return 0;
  }
  CssGradientPaint p = {.gradient = g};
  p.center_x = resolve(g->center[0], width, 0);
  p.center_y = resolve(g->center[1], height, 0);
  if (g->from_end[0]) {
    p.center_x = width - p.center_x;
  }
  if (g->from_end[1]) {
    p.center_y = height - p.center_y;
  }
  if (!g->kind) {
    if (g->direction_x && g->direction_y) {
      double diagonal = hypot(width, height);
      p.axis_x = g->direction_x * height / diagonal;
      p.axis_y = g->direction_y * width / diagonal;
    } else if (g->direction_x || g->direction_y) {
      p.axis_x = g->direction_x;
      p.axis_y = g->direction_y;
    } else {
      double degrees = fmod(g->angle, 360);
      double angle = degrees * GRADIENT_PI / 180;
      p.axis_x = fabs(degrees) == 180 ? 0 : sin(angle);
      p.axis_y = -cos(angle);
    }
    p.center_x = width / 2;
    p.center_y = height / 2;
    p.length = fabs(width * p.axis_x) + fabs(height * p.axis_y);
  } else if (g->kind == 1) {
    double near_x = fmin(fabs(p.center_x), fabs(width - p.center_x));
    double near_y = fmin(fabs(p.center_y), fabs(height - p.center_y));
    double far_x = fmax(fabs(p.center_x), fabs(width - p.center_x));
    double far_y = fmax(fabs(p.center_y), fabs(height - p.center_y));
    int near = g->extent == 1 || g->extent == 3;
    p.radius_x = near ? near_x : far_x;
    p.radius_y = near ? near_y : far_y;
    if (g->explicit_size) {
      p.radius_x = resolve(g->radius[0], width, 0);
      p.radius_y = resolve(g->radius[1], height, 0);
    } else if (g->circle) {
      p.radius_x = p.radius_y = g->extent == 1   ? fmin(near_x, near_y)
                                : g->extent == 2 ? fmax(far_x, far_y)
                                                 : hypot(p.radius_x, p.radius_y);
    } else if (g->extent == 0 || g->extent == 3) {
      p.radius_x *= sqrt(2);
      p.radius_y *= sqrt(2);
    }
    p.length = p.radius_x;
  } else {
    p.length = 1;
  }
  double extent = g->kind == 2 ? 1 : p.length;
  if (extent <= 0) {
    extent = 1; /* Degenerate images use the final stop below. */
  }
  for (unsigned i = 0; i < g->count; i++) {
    p.positions[i] = g->stops[i].positioned
                         ? resolve(g->stops[i].position, extent, g->kind == 2)
                         : NAN;
    p.hints[i] = NAN;
  }
  if (isnan(p.positions[0])) {
    p.positions[0] = 0;
  }
  if (isnan(p.positions[g->count - 1])) {
    p.positions[g->count - 1] = extent;
  }
  unsigned previous = 0;
  for (unsigned i = 1; i < g->count; i++) {
    if (isnan(p.positions[i])) {
      continue;
    }
    p.positions[i] = fmax(p.positions[i], p.positions[previous]);
    for (unsigned j = previous + 1; j < i; j++) {
      p.positions[j] =
          p.positions[previous] +
          (p.positions[i] - p.positions[previous]) * (j - previous) / (i - previous);
    }
    previous = i;
  }
  for (unsigned i = 0; i + 1 < g->count; i++) {
    if (g->stops[i].hinted) {
      double hint = resolve(g->stops[i].hint, extent, g->kind == 2);
      p.hints[i] = fmin(p.positions[i + 1], fmax(p.positions[i], hint));
    }
  }
  *out = p;
  return 1;
}

static double decode(double v) {
  return v <= .04045 ? v / 12.92 : pow((v + .055) / 1.055, 2.4);
}

static double encode(double v) {
  return v <= .0031308 ? v * 12.92 : 1.055 * pow(v, 1 / 2.4) - .055;
}

/* OKLab of an ARGB color (CSS Color 4 matrices, via linear sRGB). */
static void oklab(uint32_t color, double out[3]) {
  double r = decode(((color >> 16) & 255) / 255.0),
         g = decode(((color >> 8) & 255) / 255.0), b = decode((color & 255) / 255.0);
  double l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  double m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  double s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  out[0] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
}

/* ARGB of an OKLab color, clipped into sRGB. */
static uint32_t oklab_argb(const double lab[3], double alpha) {
  double l = lab[0] + 0.3963377774 * lab[1] + 0.2158037573 * lab[2];
  double m = lab[0] - 0.1055613458 * lab[1] - 0.0638541728 * lab[2];
  double s = lab[0] - 0.0894841775 * lab[1] - 1.2914855480 * lab[2];
  l = l * l * l;
  m = m * m * m;
  s = s * s * s;
  double rgb[3] = {4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
                   -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
                   -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s};
  uint32_t result = (uint32_t)lround(fmin(1, fmax(0, alpha)) * 255) << 24;
  for (int i = 0; i < 3; i++) {
    double c = encode(fmin(1, fmax(0, rgb[i])));
    result |= (uint32_t)lround(fmin(1, fmax(0, c)) * 255) << (16 - 8 * i);
  }
  return result;
}

/* Premultiplied interpolation in OKLab or OKLCH (CSS Color 4, section 12). */
static uint32_t mix_oklab(const CssGradient *g, uint32_t a, uint32_t b, double t) {
  double alpha_a = (a >> 24) / 255.0, alpha_b = (b >> 24) / 255.0;
  double alpha = alpha_a * (1 - t) + alpha_b * t;
  if (alpha <= 0) {
    return 0;
  }
  double la[3], lb[3], out[3];
  oklab(a, la);
  oklab(b, lb);
  double wa = alpha_a * (1 - t) / alpha, wb = alpha_b * t / alpha;
  if (g->space != CSS_GRADIENT_OKLCH) {
    for (int i = 0; i < 3; i++) {
      out[i] = la[i] * wa + lb[i] * wb;
    }
    return oklab_argb(out, alpha);
  }
  double ca = hypot(la[1], la[2]), cb = hypot(lb[1], lb[2]);
  double ha = atan2(la[2], la[1]) * 180 / GRADIENT_PI,
         hb = atan2(lb[2], lb[1]) * 180 / GRADIENT_PI;
  /* An achromatic end has no hue and takes the other one. */
  if (ca < 2e-4) {
    ha = hb;
  }
  if (cb < 2e-4) {
    hb = ha;
  }
  double d = hb - ha;
  if (g->hue == CSS_HUE_SHORTER) {
    d = d > 180 ? d - 360 : d < -180 ? d + 360 : d;
  } else if (g->hue == CSS_HUE_LONGER) {
    d = d > 0 && d < 180 ? d - 360 : d > -180 && d <= 0 ? d + 360 : d;
  } else if (g->hue == CSS_HUE_INCREASING) {
    d = d < 0 ? d + 360 : d;
  } else {
    d = d > 0 ? d - 360 : d;
  }
  double h = (ha + d * t) * GRADIENT_PI / 180, c = ca * wa + cb * wb;
  out[0] = la[0] * wa + lb[0] * wb;
  out[1] = c * cos(h);
  out[2] = c * sin(h);
  return oklab_argb(out, alpha);
}

/* CSS Images 3, repeating-gradient average for subpixel/zero periods. */
static uint32_t average(const CssGradientPaint *p) {
  const CssGradient *g = p->gradient;
  double total = p->positions[g->count - 1] - p->positions[0];
  double alpha = 0, channels[3] = {0};
  for (unsigned i = 0; i + 1 < g->count; i++) {
    double weight = total > 0 ? (p->positions[i + 1] - p->positions[i]) / total / 2
                              : .5 / (g->count - 1);
    for (unsigned j = i; j <= i + 1; j++) {
      uint32_t color = g->stops[j].color;
      double a = (color >> 24) / 255.0;
      alpha += a * weight;
      for (int channel = 0; channel < 3; channel++) {
        double c = ((color >> (channel * 8)) & 255) / 255.0;
        channels[channel] += (g->linear_light ? decode(c) : c) * a * weight;
      }
    }
  }
  uint32_t result = (uint32_t)lround(alpha * 255) << 24;
  for (int channel = 0; channel < 3; channel++) {
    double c = alpha > 0 ? channels[channel] / alpha : 0;
    if (g->linear_light) {
      c = encode(c);
    }
    result |= (uint32_t)lround(fmin(1, fmax(0, c)) * 255) << (channel * 8);
  }
  return result;
}

/* The color at POSITION between the first and the last stop, or outside them. */
static uint32_t position_color(const CssGradientPaint *p, double position) {
  const CssGradient *g = p->gradient;
  double first = p->positions[0];
  if (position < first) {
    return g->stops[0].color;
  }
  unsigned right = 1;
  while (right < g->count && position >= p->positions[right]) {
    right++;
  }
  if (right == g->count) {
    return g->stops[g->count - 1].color;
  }
  unsigned left = right - 1;
  double length = p->positions[right] - p->positions[left];
  double fraction = length > 0 ? (position - p->positions[left]) / length : 1;
  if (!isnan(p->hints[left]) && length > 0) {
    double hint = (p->hints[left] - p->positions[left]) / length;
    fraction = hint <= 0 ? 1 : hint >= 1 ? 0 : pow(fraction, log(.5) / log(hint));
  }
  uint32_t a = g->stops[left].color, b = g->stops[right].color;
  if (g->space >= CSS_GRADIENT_OKLAB) {
    return mix_oklab(g, a, b, fraction);
  }
  double alpha_a = (a >> 24) / 255.0, alpha_b = (b >> 24) / 255.0;
  double alpha = alpha_a * (1 - fraction) + alpha_b * fraction;
  uint32_t result = (uint32_t)lround(alpha * 255) << 24;
  for (int shift = 0; shift < 24; shift += 8) {
    double ca = ((a >> shift) & 255) / 255.0, cb = ((b >> shift) & 255) / 255.0;
    if (g->linear_light) {
      ca = decode(ca);
      cb = decode(cb);
    }
    double c = alpha > 0
                   ? (ca * alpha_a * (1 - fraction) + cb * alpha_b * fraction) / alpha
                   : 0;
    if (g->linear_light) {
      c = encode(c);
    }
    result |= (uint32_t)lround(fmin(1, fmax(0, c)) * 255) << shift;
  }
  return result;
}

uint32_t css_gradient_sample(const CssGradientPaint *p, double x, double y) {
  const CssGradient *g = p->gradient;
  /* 64-bit ARM calculates a long double in software, at every pixel. */
  double position;
  if (!isfinite(x) || !isfinite(y)) {
    return 0;
  }
  double period = p->positions[g->count - 1] - p->positions[0];
  if (g->repeating && (period <= 0 || (g->kind != 2 && period < .5))) {
    return average(p);
  }
  if (!g->kind) {
    position =
        (x - p->center_x) * p->axis_x + (y - p->center_y) * p->axis_y + p->length / 2;
  } else if (g->kind == 1) {
    if (p->radius_x <= 0 || p->radius_y <= 0) {
      return g->repeating ? average(p) : g->stops[g->count - 1].color;
    }
    double across = x - p->center_x,
           down = (y - p->center_y) * p->radius_x / p->radius_y;
    position = sqrt(across * across + down * down);
  } else {
    position =
        atan2(x - p->center_x, p->center_y - y) / (2 * GRADIENT_PI) - g->angle / 360;
    position -= floor(position);
  }
  double first = p->positions[0], last = p->positions[g->count - 1];
  if (g->repeating) {
    double period = last - first;
    if (period <= 0) {
      return g->stops[g->count - 1].color;
    }
    position = first + fmod(position - first, period);
    if (position < first) {
      position += period;
    }
  }
  return position_color(p, position);
}

/* The pair of stops around the pixel X,Y of a linear gradient. */
static unsigned linear_stop(const CssGradientPaint *p, double x, double y) {
  double position =
      (x - p->center_x) * p->axis_x + (y - p->center_y) * p->axis_y + p->length / 2;
  unsigned stop = 0;
  while (stop < p->gradient->count && position >= p->positions[stop]) {
    stop++;
  }
  return stop;
}

/* Between two stops each channel only rises or only falls. Pixels between two of one
 * color have that color too. */
static void linear_run(const CssGradientPaint *p, double x, double y, unsigned from,
                       unsigned to, uint32_t *pixels) {
  /* Through OKLab or OKLCH a channel may rise and fall between two stops. */
  if (p->gradient->space >= CSS_GRADIENT_OKLAB) {
    for (unsigned i = from + 1; i < to; i++) {
      pixels[i] = css_gradient_sample(p, x + i, y);
    }
    return;
  }
  while (to - from > 1) {
    if (pixels[from] == pixels[to] &&
        linear_stop(p, x + from, y) == linear_stop(p, x + to, y)) {
      for (unsigned i = from + 1; i < to; i++) {
        pixels[i] = pixels[from];
      }
      return;
    }
    unsigned middle = from + (to - from) / 2;
    pixels[middle] = css_gradient_sample(p, x + middle, y);
    linear_run(p, x, y, from, middle, pixels);
    from = middle;
  }
}

/* A small glow on a large box: past the last stop, every pixel has its color. Narrows
 * the pixels FROM..TO to those within the last stop, and one more on both sides. */
static void radial_reach(const CssGradientPaint *p, double x, double y, unsigned *from,
                         unsigned *to) {
  double last = p->positions[p->gradient->count - 1];
  if (p->radius_x <= 0 || p->radius_y <= 0 || !isfinite(x) || !isfinite(y)) {
    return;
  }
  double down = (y - p->center_y) * p->radius_x / p->radius_y;
  double half = last > 0 ? sqrt(fmax(0, last * last - down * down)) + 1 : 1;
  double left = floor(p->center_x - half - x), right = ceil(p->center_x + half - x) + 1;
  double count = *to;
  *from = (unsigned)fmin(count, fmax(0, left));
  *to = (unsigned)fmin(count, fmax(0, right));
}

/* The colors of a radial gradient by the square of the distance from its center. Each
 * change of color lies between LOW and HIGH, from where on COLOR holds. */
typedef struct {
  double low, high;
  uint32_t color;
} RampChange;

/* The last gradient that had a table. A box is drawn in tiles, which share it. */
static _Thread_local struct {
  unsigned stops, count, capacity;
  int linear_light;
  uint32_t colors[CSS_GRADIENT_STOPS], center;
  double positions[CSS_GRADIENT_STOPS], hints[CSS_GRADIENT_STOPS];
  RampChange *changes;
} ramp;

static int ramp_matches(const CssGradientPaint *p) {
  const CssGradient *g = p->gradient;
  if (!ramp.stops || ramp.stops != g->count || ramp.linear_light != g->linear_light) {
    return 0;
  }
  for (unsigned i = 0; i < g->count; i++) {
    if (ramp.colors[i] != g->stops[i].color || ramp.positions[i] != p->positions[i] ||
        memcmp(&ramp.hints[i], &p->hints[i], sizeof *ramp.hints)) {
      return 0;
    }
  }
  return 1;
}

static int ramp_change(double low, double high, uint32_t color) {
  if (ramp.count == ramp.capacity) {
    unsigned capacity = ramp.capacity ? 2 * ramp.capacity : 256;
    RampChange *changes = realloc(ramp.changes, capacity * sizeof *changes);
    if (!changes) {
      return 0;
    }
    ramp.changes = changes;
    ramp.capacity = capacity;
  }
  ramp.changes[ramp.count++] = (RampChange){low, high, color};
  return 1;
}

/* Between two stops each channel only rises or only falls, so equal ends have only
 * that color between them. Few pixels fall into a hundredth of a square pixel. */
static int ramp_between(const CssGradientPaint *p, double low, uint32_t from,
                        double high, uint32_t to) {
  while (from != to && high - low > .01) {
    double middle = low + (high - low) / 2;
    uint32_t color = position_color(p, sqrt(middle));
    if (!ramp_between(p, low, from, middle, color)) {
      return 0;
    }
    low = middle;
    from = color;
  }
  return from == to || ramp_change(low, high, to);
}

static int ramp_make(const CssGradientPaint *p) {
  const CssGradient *g = p->gradient;
  ramp.stops = ramp.count = 0;
  double low = 0;
  uint32_t color = ramp.center = position_color(p, 0);
  for (unsigned i = 0; i < g->count; i++) {
    /* Just before a stop, and at it, where the color can jump. */
    double high = p->positions[i] * p->positions[i], before = high - 1e-6 * (1 + high);
    if (!(p->positions[i] > 0) || before <= low) {
      before = low;
    }
    uint32_t last = position_color(p, sqrt(before));
    if (!ramp_between(p, low, color, before, last)) {
      return 0;
    }
    if (p->positions[i] > 0 && high > before) {
      color = position_color(p, sqrt(high));
      if (color != last && !ramp_change(before, high, color)) {
        return 0;
      }
      low = high;
    } else {
      color = last;
    }
  }
  ramp.linear_light = g->linear_light;
  for (unsigned i = 0; i < g->count; i++) {
    ramp.colors[i] = g->stops[i].color;
    ramp.positions[i] = p->positions[i];
    ramp.hints[i] = p->hints[i];
  }
  ramp.stops = g->count;
  return 1;
}

/* Colors the pixels from FIRST, COUNT of them in steps of STEP away from the center, so
 * that the place in the table only moves up. */
static void radial_walk(const CssGradientPaint *p, double x, double down, int first,
                        int step, unsigned count, uint32_t *pixels) {
  const RampChange *changes = ramp.changes;
  double across = x + first - p->center_x, square = across * across + down * down;
  unsigned at = 0, end = ramp.count;
  while (at < end) {
    unsigned middle = at + (end - at) / 2;
    if (square >= changes[middle].high) {
      at = middle + 1;
    } else {
      end = middle;
    }
  }
  double low = at < ramp.count ? changes[at].low : INFINITY;
  double high = at < ramp.count ? changes[at].high : INFINITY;
  uint32_t color = at ? changes[at - 1].color : ramp.center;
  for (int i = first; count; i += step, count--) {
    across = x + i - p->center_x;
    square = across * across + down * down;
    while (square >= high) {
      color = changes[at++].color;
      low = at < ramp.count ? changes[at].low : INFINITY;
      high = at < ramp.count ? changes[at].high : INFINITY;
    }
    pixels[i] = square >= low ? position_color(p, sqrt(square)) : color;
  }
}

/* Along a row the distance falls to the center and then rises. */
static void radial_run(const CssGradientPaint *p, double x, double y, unsigned from,
                       unsigned to, uint32_t *pixels) {
  double down = (y - p->center_y) * p->radius_x / p->radius_y;
  double twice = 2 * (p->center_x - x), split = ceil(twice / 2);
  unsigned middle = split <= from ? from : split >= to ? to : (unsigned)split;
  if (middle < to) {
    radial_walk(p, x, down, (int)middle, 1, to - middle, pixels);
  }
  unsigned left = middle;
  /* With whole or half positions both sides have the same distances exactly. */
  if (fabs(x) < 1 << 24 && fabs(p->center_x) < 1 << 24 && 2 * x == floor(2 * x) &&
      2 * p->center_x == floor(2 * p->center_x)) {
    while (left > from && twice - (left - 1) < to) {
      left--;
      pixels[left] = pixels[(unsigned)(twice - left)];
    }
  }
  if (left > from) {
    radial_walk(p, x, down, (int)left - 1, -1, left - from, pixels);
  }
}

void css_gradient_row(const CssGradientPaint *p, double x, double y, unsigned count,
                      uint32_t *pixels) {
  if (count && !p->gradient->kind && !p->gradient->repeating) {
    pixels[0] = css_gradient_sample(p, x, y);
    pixels[count - 1] = css_gradient_sample(p, x + count - 1, y);
    linear_run(p, x, y, 0, count - 1, pixels);
    return;
  }
  unsigned from = 0, to = count;
  if (p->gradient->kind == 1 && !p->gradient->repeating) {
    radial_reach(p, x, y, &from, &to);
  }
  uint32_t outside = p->gradient->stops[p->gradient->count - 1].color;
  /* A table takes about as long as a small glow without one. */
  int table = to > from && p->gradient->kind == 1 && !p->gradient->repeating &&
              p->gradient->space < CSS_GRADIENT_OKLAB && p->radius_x > 0 &&
              p->radius_y > 0 && isfinite(x) && isfinite(y) &&
              (ramp_matches(p) || (to - from >= 128 && ramp_make(p)));
  if (table) {
    radial_run(p, x, y, from, to, pixels);
  }
  for (unsigned i = from; !table && i < to; i++) {
    pixels[i] = css_gradient_sample(p, x + i, y);
  }
  for (unsigned i = 0; i < from; i++) {
    pixels[i] = outside;
  }
  for (unsigned i = to; i < count; i++) {
    pixels[i] = outside;
  }
}

void css_gradient_raster(const CssGradientPaint *p, int x, int y, unsigned width,
                         unsigned height, uint32_t *pixels, unsigned stride,
                         int premultiply) {
  for (unsigned row = 0; row < height; row++) {
    for (unsigned column = 0; column < width; column++) {
      uint32_t color =
          css_gradient_sample(p, (double)x + column + .5, (double)y + row + .5);
      if (premultiply) {
        unsigned alpha = color >> 24;
        color = (alpha << 24) | ((((color >> 16) & 255) * alpha + 127) / 255 << 16) |
                ((((color >> 8) & 255) * alpha + 127) / 255 << 8) |
                (((color & 255) * alpha + 127) / 255);
      }
      pixels[row * stride + column] = color;
    }
  }
}

typedef struct GradientEntry {
  struct GradientEntry *next;
  CssGradient image;
  CssNumericContext context;
  unsigned long color, parent_color;
  unsigned flags, parent_flags;
  char text[];
} GradientEntry;

typedef struct UrlEntry {
  struct UrlEntry *next;
  char url[];
} UrlEntry;

static GradientEntry *images;
static UrlEntry *urls;

static int parse_url(const char *value, char out[512]) {
  const char *cursor = value;
  CssLexeme token, end;
  do {
    css_token_next(&cursor, &token);
  } while (token.kind == CSS_TOKEN_WHITESPACE);
  if (token.kind == CSS_TOKEN_FUNCTION && !strcasecmp(token.text, "url")) {
    do {
      css_token_next(&cursor, &token);
    } while (token.kind == CSS_TOKEN_WHITESPACE);
    if (token.kind != CSS_TOKEN_STRING || token.truncated || !*token.text) {
      return 0;
    }
    do {
      css_token_next(&cursor, &end);
    } while (end.kind == CSS_TOKEN_WHITESPACE);
    if (end.kind != ')') {
      return 0;
    }
  } else if (token.kind != CSS_TOKEN_URL || token.truncated || !*token.text) {
    return 0;
  }
  do {
    css_token_next(&cursor, &end);
  } while (end.kind == CSS_TOKEN_WHITESPACE);
  if (end.kind) {
    return 0;
  }
  snprintf(out, 512, "%s", token.text);
  return 1;
}

static const char *intern_url(const char *url) {
  for (UrlEntry *entry = urls; entry; entry = entry->next) {
    if (!strcmp(entry->url, url)) {
      return entry->url;
    }
  }
  size_t length = strlen(url);
  UrlEntry *entry = malloc(sizeof *entry + length + 1);
  if (!entry) {
    return NULL;
  }
  memcpy(entry->url, url, length + 1);
  entry->next = urls;
  urls = entry;
  return entry->url;
}

void css_gradient_reset(void) {
  while (images) {
    GradientEntry *next = images->next;
    free(images);
    images = next;
  }
  while (urls) {
    UrlEntry *next = urls->next;
    free(urls);
    urls = next;
  }
}

int css_gradient_declaration(const char *property, const char *value, Style *style,
                             const Style *parent, const CssNumericContext *context,
                             int dry_run) {
  int shorthand = !strcasecmp(property, "background");
  if (!shorthand && strcasecmp(property, "background-image")) {
    return 0;
  }
  if (!strcasecmp(value, "inherit")) {
    style->background_gradient = parent ? parent->background_gradient : NULL;
    style->background_image = parent ? parent->background_image : NULL;
    if (shorthand) {
      style->bg = parent && (parent->flags & STYLE_BG) ? parent->bg : STYLE_TRANSPARENT;
      style->flags |= STYLE_BG;
    }
    return 1;
  }
  if (!strcasecmp(value, "none") || !strcasecmp(value, "initial") ||
      !strcasecmp(value, "unset") || !strcasecmp(value, "revert")) {
    style->background_gradient = NULL;
    style->background_image = NULL;
    if (shorthand) {
      style->bg = STYLE_TRANSPARENT;
      style->flags |= STYLE_BG;
    }
    return 1;
  }
  char url[512];
  if (parse_url(value, url)) {
    if (dry_run) {
      return 1;
    }
    const char *interned = intern_url(url);
    if (!interned) {
      return -1;
    }
    style->background_gradient = NULL;
    style->background_image = interned;
    if (shorthand) {
      style->bg = STYLE_TRANSPARENT;
      style->flags |= STYLE_BG;
    }
    return 1;
  }
  CssGradient image;
  if (!css_gradient_read(value, style, parent, context, &image)) {
    return shorthand ? 0 : -1;
  }
  if (dry_run) {
    return 1;
  }
  unsigned flags = style->flags & STYLE_COLOR;
  unsigned parent_flags = parent ? parent->flags & STYLE_COLOR : 0;
  unsigned long parent_color = parent ? parent->color : 0;
  GradientEntry *entry;
  for (entry = images; entry; entry = entry->next) {
    if (!strcmp(entry->text, value) && entry->color == style->color &&
        entry->parent_color == parent_color && entry->flags == flags &&
        entry->parent_flags == parent_flags && entry->context.em == context->em &&
        entry->context.rem == context->rem &&
        entry->context.viewport_width == context->viewport_width &&
        entry->context.viewport_height == context->viewport_height) {
      break;
    }
  }
  if (!entry) {
    size_t length = strlen(value);
    entry = malloc(sizeof *entry + length + 1);
    if (!entry) {
      return -1;
    }
    entry->image = image;
    entry->context = *context;
    entry->color = style->color;
    entry->parent_color = parent_color;
    entry->flags = flags;
    entry->parent_flags = parent_flags;
    memcpy(entry->text, value, length + 1);
    entry->next = images;
    images = entry;
  }
  style->background_gradient = &entry->image;
  style->background_image = NULL;
  if (shorthand) {
    style->bg = STYLE_TRANSPARENT;
    style->flags |= STYLE_BG;
  }
  return 1;
}
