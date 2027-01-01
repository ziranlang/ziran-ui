#include "font.h"
#include "supports.h"
#include <math.h>
#include <string.h>
#include <strings.h>
#include <stdio.h>
#include <stdlib.h>

static int equal(const char *a, const char *b) {
  return !strcasecmp(a, b);
}

static int reserved(const char *s) {
  return equal(s, "inherit") || equal(s, "initial") || equal(s, "unset") ||
         equal(s, "revert") || equal(s, "revert-layer") || equal(s, "default");
}

static int generic(const char *s) {
  static const char *const names[] = {
      "serif", "sans-serif", "monospace",     "cursive",      "fantasy",   "system-ui",
      "math",  "ui-serif",   "ui-sans-serif", "ui-monospace", "ui-rounded"};
  for (unsigned i = 0; i < sizeof names / sizeof *names; i++) {
    if (equal(s, names[i])) {
      return 1;
    }
  }
  return 0;
}

int css_font_families(const char *text, char out[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME]) {
  char result[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME] = {{0}};
  const char *p = text;
  int count = 0, parts = 0, quoted = 0, gen = 0;
  for (;;) {
    CssLexeme t;
    css_token_next(&p, &t);
    if (t.kind == CSS_TOKEN_WHITESPACE) {
      continue;
    }
    if (t.truncated) {
      return 0;
    }
    if (!t.kind || t.kind == ',') {
      if (!parts) {
        return 0;
      }
      count++;
      if (!t.kind) {
        memcpy(out, result, sizeof result);
        return count;
      }
      if (count == BUNDLE_MAX_FONTFAM) {
        return 0;
      }
      parts = quoted = gen = 0;
      continue;
    }
    if (t.kind == CSS_TOKEN_STRING) {
      if (parts || !*t.text) {
        return 0;
      }
      quoted = 1;
    } else if (t.kind == CSS_TOKEN_IDENT) {
      if (quoted || reserved(t.text) || gen) {
        return 0;
      }
      if (generic(t.text)) {
        if (parts) {
          return 0;
        }
        gen = 1;
      }
    } else {
      return 0;
    }
    size_t a = strlen(result[count]), n = strlen(t.text);
    if (a + n + (parts ? 1 : 0) >= BUNDLE_FONTNAME) {
      return 0;
    }
    if (parts) {
      result[count][a++] = ' ';
    }
    memcpy(result[count] + a, t.text, n + 1);
    parts++;
  }
}

static int register_names(
    char names[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME], int n, int *count,
    int lengths[BUNDLE_MAX_FONTSTACKS],
    char stacks[BUNDLE_MAX_FONTSTACKS][BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME]) {
  if (!n || *count < 0 || *count > BUNDLE_MAX_FONTSTACKS) {
    return 0;
  }
  int i = 1;
  for (; i < *count; i++) {
    if (lengths[i] == n && !memcmp(stacks[i], names, sizeof *stacks)) {
      return i;
    }
  }
  if (i == BUNDLE_MAX_FONTSTACKS) {
    return 0;
  }
  memcpy(stacks[i], names, sizeof *stacks);
  lengths[i] = n;
  *count = i + 1;
  return i;
}

int css_font_stack_register(
    const char *text, int *count, int lengths[BUNDLE_MAX_FONTSTACKS],
    char stacks[BUNDLE_MAX_FONTSTACKS][BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME]) {
  char names[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME];
  return register_names(names, css_font_families(text, names), count, lengths, stacks);
}

typedef struct {
  char *text[2]; /* The axes and the features, as "wght=550,wdth=80". */
} FontSetting;

static FontSetting font_settings[256];
static int font_setting_count = 1;

static const char *setting_text(const Style *style, int part) {
  const char *text = style && style->font_setting
                         ? font_settings[style->font_setting].text[part]
                         : NULL;
  return text ? text : "";
}

static int keep_setting(Style *style, int part, const char *text) {
  const char *parts[2] = {setting_text(style, 0), setting_text(style, 1)};
  parts[part] = text;
  if (!*parts[0] && !*parts[1]) {
    style->font_setting = 0;
    return 1;
  }
  int i = 1;
  while (i < font_setting_count && (strcmp(font_settings[i].text[0], parts[0]) ||
                                    strcmp(font_settings[i].text[1], parts[1]))) {
    i++;
  }
  if (i == font_setting_count) {
    FontSetting added = {{strdup(parts[0]), strdup(parts[1])}};
    if (i == sizeof font_settings / sizeof *font_settings || !added.text[0] ||
        !added.text[1]) {
      free(added.text[0]);
      free(added.text[1]);
      return 0;
    }
    font_settings[font_setting_count++] = added;
  }
  style->font_setting = (unsigned char)i;
  return 1;
}

unsigned char css_font_family_of(const Style *style) {
  return style->font_setting ? style->text_family : style->font;
}

int css_font_setting_part(const char *p) {
  return equal(p, "font-variation-settings") ? 0
         : equal(p, "font-feature-settings") ? 1
                                             : -1;
}

void css_font_setting_take(Style *style, const Style *from, int part) {
  keep_setting(style, part, setting_text(from, part));
}

int css_font_settings(const char *p, const char *v, Style *s, const Style *parent) {
  const int part = css_font_setting_part(p);
  if (part < 0) {
    return 0;
  }
  if (reserved(v)) {
    const int inherits = equal(v, "inherit") || equal(v, "unset");
    css_font_setting_take(s, inherits ? parent : NULL, part);
    return 1;
  }
  if (!css_property_grammar(p, v)) {
    return -1;
  }
  char text[(BUNDLE_FONTNAME - 1) * 4] = "";
  size_t used = 0;
  CssLexeme t;
  for (css_token_next(&v, &t); t.kind; css_token_next(&v, &t)) {
    char piece[40] = "";
    if (t.kind == CSS_TOKEN_STRING) {
      if (strlen(t.text) != 4 || strpbrk(t.text, ",=\n")) {
        return -1;
      }
      const char *rest = v;
      CssLexeme next;
      do {
        css_token_next(&rest, &next);
      } while (next.kind == CSS_TOKEN_WHITESPACE);
      char number[24] = "1";
      if (next.kind == CSS_TOKEN_NUMBER) {
        snprintf(number, sizeof number, "%ld", (long)next.number);
        if (next.number != (double)(long)next.number) {
          const long parts = lround(fabs(next.number) * 1000);
          snprintf(number, sizeof number, "%s%ld.%03ld", next.number < 0 ? "-" : "",
                   parts / 1000, parts % 1000);
        }
      } else if (next.kind == CSS_TOKEN_IDENT && equal(next.text, "off")) {
        strcpy(number, "0");
      }
      snprintf(piece, sizeof piece, "%s%s=%s", used ? "," : "", t.text, number);
    }
    const size_t length = strlen(piece);
    if (used + length >= sizeof text) {
      return -1;
    }
    memcpy(text + used, piece, length + 1);
    used += length;
  }
  return keep_setting(s, part, text) ? 1 : -1;
}

/* Adds the parts of TEXT after KIND to NAMES, as many as fit in each name. */
static int setting_names(char names[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME], int count,
                         char kind, const char *text) {
  while (*text && count < BUNDLE_MAX_FONTFAM) {
    char *name = names[count++];
    size_t used = 1;
    name[0] = kind;
    while (*text) {
      const size_t length = strcspn(text, ",");
      if (used + length + (used > 1) >= BUNDLE_FONTNAME) {
        break;
      }
      if (used > 1) {
        name[used++] = ',';
      }
      memcpy(name + used, text, length);
      used += length;
      text += length + (text[length] == ',');
    }
  }
  return count;
}

int css_font_stack_set(
    int font, int setting, int *count, int lengths[BUNDLE_MAX_FONTSTACKS],
    char stacks[BUNDLE_MAX_FONTSTACKS][BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME]) {
  char names[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME] = {{0}},
       added[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME] = {{0}};
  if (!setting) {
    return font;
  }
  int extra = setting_names(added, 0, '@', font_settings[setting].text[0]);
  extra = setting_names(added, extra, '#', font_settings[setting].text[1]);
  int n = font > 0 && font < *count ? lengths[font] : 0;
  if (n > BUNDLE_MAX_FONTFAM - extra) {
    n = BUNDLE_MAX_FONTFAM - extra;
  }
  if (n) {
    memcpy(names, stacks[font], (size_t)n * sizeof *names);
  }
  memcpy(names + n, added, (size_t)extra * sizeof *names);
  const int index = register_names(names, n + extra, count, lengths, stacks);
  return index ? index : font;
}

void css_font_family_apply(Style *style, const char *value) {
  css_font_family(style, value);
  style->monospace = equal(value, "monospace");
}

/* Whether a size such as 1.5em or 90% means a part of the parent's. */
static int follows_parent(const char *size) {
  size_t number = strspn(size, "+-.0123456789");
  const char *unit = size + number;
  return number && (equal(unit, "%") || equal(unit, "em") || equal(unit, "ex") ||
                    equal(unit, "ch"));
}

/* FIXED tells whether the size is independent of the parent's, as px and rem are. */
static int size_value(const char *text, const Style *parent,
                      const CssNumericContext *ctx, float *out, unsigned char *fixed) {
  static const char *const names[] = {"xx-small", "x-small", "small",    "medium",
                                      "large",    "x-large", "xx-large", "xxx-large"};
  static const int sizes[] = {9, 10, 13, 16, 18, 24, 32, 48};
  for (int i = 0; i < 8; i++) {
    if (equal(text, names[i])) {
      *out = sizes[i];
      *fixed = 0;
      return 1;
    }
  }
  double base =
             parent && (parent->flags & STYLE_SIZE) && parent->size ? parent->size : 16,
         n;
  unsigned char kept = parent ? parent->size_fixed : 0;
  if (equal(text, "larger")) {
    n = base * 1.2;
  } else if (equal(text, "smaller")) {
    n = base / 1.2;
  } else {
    CssNumeric v;
    CssNumericContext c = *ctx;
    c.em = base;
    if (!css_numeric_read(text, &c, &v)) {
      return 0;
    }
    n = v.value;
    if (v.unit == CSS_NUM_PERCENT) {
      n *= base / 100;
    } else if (v.unit != CSS_NUM_PX && v.unit != CSS_NUM_NUMBER) {
      return 0;
    }
    kept |= !follows_parent(text);
  }
  if (!isfinite(n) || n < 1 || n > 255) {
    return 0;
  }
  *out = (float)n;
  *fixed = kept;
  return 1;
}

int css_font_declaration(const char *p, const char *text, Style *s, const Style *parent,
                         const CssNumericContext *ctx, int dry) {
  int whole = equal(p, "font");
  if (!whole && !equal(p, "font-size")) {
    return 0;
  }
  if (reserved(text)) {
    if (!whole) {
      return 0;
    }
    if (equal(text, "default")) {
      return -1;
    }
    int inherits = equal(text, "inherit") || equal(text, "unset");
    Style from = inherits && parent ? *parent : (Style){0};
    s->size = (from.flags & STYLE_SIZE) ? from.size : 16;
    s->weight = (from.flags & STYLE_WEIGHT) ? from.weight : 40;
    s->italic = from.italic;
    s->font = css_font_family_of(&from);
    s->font_setting = from.font_setting;
    s->size_fixed = from.size_fixed;
    s->monospace = from.monospace;
    s->line_height = (from.flags & STYLE_LINE_HEIGHT) ? from.line_height : -1;
    s->line_height_relative = from.line_height_relative;
    s->flags |=
        STYLE_SIZE | STYLE_WEIGHT | STYLE_ITALIC | STYLE_FONT | STYLE_LINE_HEIGHT;
    return 1;
  }
  float size;
  unsigned char fixed;
  if (!whole) {
    if (!size_value(text, parent, ctx, &size, &fixed)) {
      return -1;
    }
    s->size = size;
    s->size_fixed = fixed;
    s->flags |= STYLE_SIZE;
    return 1;
  }
  char t[24][512];
  int n = css_value_parts(text, t, 24, 1);
  if (n < 2) {
    return -1;
  }
  Style next = *s;
  next.font_setting = 0;
  next.italic = 0;
  next.weight = 40;
  next.line_height = -1;
  next.line_height_relative = 0;
  int i = 0, weight = 0, italic = 0, normal = 0;
  for (; i < n; i++) {
    CssNumeric token_number;
    int bare = css_numeric_read(t[i], ctx, &token_number) &&
               token_number.unit == CSS_NUM_NUMBER;
    if (!bare && size_value(t[i], parent, ctx, &size, &fixed)) {
      break;
    }
    if (equal(t[i], "normal")) {
      if (++normal > 4) {
        return -1;
      }
    } else if (equal(t[i], "italic") || equal(t[i], "oblique")) {
      if (italic++) {
        return -1;
      }
      next.italic = 1;
    } else {
      CssNumeric v;
      if (weight++ || (!equal(t[i], "bold") &&
                       (!css_numeric_read(t[i], ctx, &v) || v.unit != CSS_NUM_NUMBER ||
                        v.value < 100 || v.value > 900))) {
        return -1;
      }
      next.weight = equal(t[i], "bold") ? 70 : (unsigned char)lround(v.value / 10);
    }
  }
  if (i == n) {
    return -1;
  }
  next.size = size;
  next.size_fixed = fixed;
  i++;
  if (i < n && !strcmp(t[i], "/")) {
    if (++i == n) {
      return -1;
    }
    if (!equal(t[i], "normal")) {
      CssNumeric v;
      CssNumericContext c = *ctx;
      c.em = size;
      if (!css_numeric_read(t[i], &c, &v) || v.value < 0) {
        return -1;
      }
      if (v.unit == CSS_NUM_NUMBER) {
        next.line_height = v.value;
        next.line_height_relative = 1;
      } else if (v.unit == CSS_NUM_PERCENT) {
        next.line_height = v.value / 100;
        next.line_height_relative = LINE_HEIGHT_PERCENT;
      } else if (v.unit == CSS_NUM_PX && v.value <= 32767) {
        next.line_height = v.value;
      } else {
        return -1;
      }
    }
    i++;
  }
  if (i == n) {
    return -1;
  }
  char family[4096] = "";
  for (; i < n; i++) {
    size_t a = strlen(family), b = strlen(t[i]);
    if (a + b + 2 > sizeof family) {
      return -1;
    }
    snprintf(family + a, sizeof family - a, "%s%s", a ? " " : "", t[i]);
  }
  char names[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME];
  if (!css_font_families(family, names)) {
    return -1;
  }
  if (!dry) {
    css_font_family_apply(&next, family);
  }
  next.flags |= STYLE_SIZE | STYLE_WEIGHT | STYLE_ITALIC | STYLE_LINE_HEIGHT;
  *s = next;
  return 1;
}
