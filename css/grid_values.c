#include "grid_values.h"
#include <string.h>
#include <strings.h>

static int split(const char *text, char parts[4][512], unsigned capacity) {
  const char *cursor = text, *begin = text;
  int depth = 0;
  unsigned count = 0;
  for (;;) {
    CssLexeme token;
    css_token_next(&cursor, &token);
    if (token.truncated || token.kind == CSS_TOKEN_BAD_STRING) {
      return 0;
    }
    if (token.kind == CSS_TOKEN_FUNCTION || token.kind == '(') {
      depth++;
    } else if (token.kind == ')') {
      if (!depth) {
        return 0;
      }
      depth--;
    }
    if (!token.kind ||
        (!depth && (token.kind == CSS_TOKEN_DELIM && token.text[0] == '/'))) {
      if (depth || count == capacity || token.start - begin >= 512) {
        return 0;
      }
      size_t n = token.start - begin;
      memcpy(parts[count], begin, n);
      parts[count++][n] = 0;
      begin = cursor;
      if (!token.kind) {
        break;
      }
    }
    if (depth > 32) {
      return 0;
    }
  }
  return count;
}

/* A grid line given as a name: one identifier other than auto and span. */
static int line_name(const char *text, char *out) {
  const char *cursor = text;
  CssLexeme token, end;
  do {
    css_token_next(&cursor, &token);
  } while (token.kind == CSS_TOKEN_WHITESPACE);
  do {
    css_token_next(&cursor, &end);
  } while (end.kind == CSS_TOKEN_WHITESPACE);
  if (token.kind != CSS_TOKEN_IDENT || token.truncated || end.kind ||
      !strcasecmp(token.text, "auto") || !strcasecmp(token.text, "span")) {
    return 0;
  }
  strcpy(out, token.text);
  return 1;
}

/* A named line of the container's template areas: "name" or "name-start" at a start
 * position, "name" or "name-end" at an end position. Unknown names are auto. */
static short named_line(const Style *parent, const char *name, int axis, int end) {
  short lines[2];
  const CssGridTracks *rows = parent ? parent->grid_rows : NULL;
  if (css_grid_area_lines(rows, name, axis, lines)) {
    return lines[end];
  }
  size_t n = strlen(name);
  const char *suffix = end ? "-end" : "-start";
  size_t k = strlen(suffix);
  char base[512];
  if (n > k && !strcmp(name + n - k, suffix)) {
    memcpy(base, name, n - k);
    base[n - k] = 0;
    if (css_grid_area_lines(rows, base, axis, lines)) {
      return lines[end];
    }
  }
  return 0;
}

static int alignment(const char *text, unsigned char *out) {
  const char *cursor = text;
  CssLexeme token, end;
  do {
    css_token_next(&cursor, &token);
  } while (token.kind == CSS_TOKEN_WHITESPACE);
  if (token.kind != CSS_TOKEN_IDENT) {
    return 0;
  }
  do {
    css_token_next(&cursor, &end);
  } while (end.kind == CSS_TOKEN_WHITESPACE);
  if (end.kind) {
    return 0;
  }
  static const char *names[] = {"auto", "start", "center", "end", "stretch"};
  for (unsigned i = 0; i < 5; i++) {
    if (!strcasecmp(token.text, names[i])) {
      *out = i;
      return 1;
    }
  }
  if (!strcasecmp(token.text, "flex-start")) {
    *out = 1;
    return 1;
  }
  if (!strcasecmp(token.text, "flex-end")) {
    *out = 3;
    return 1;
  }
  if (!strcasecmp(token.text, "normal")) {
    *out = 4;
    return 1;
  }
  return 0;
}

static unsigned gap_values(const char *text, const CssNumericContext *context,
                           short out[2]) {
  const char *cursor = text, *begin = NULL;
  int depth = 0;
  unsigned count = 0;
  for (;;) {
    CssLexeme token;
    css_token_next(&cursor, &token);
    if (token.truncated || token.kind == CSS_TOKEN_BAD_STRING) {
      return 0;
    }
    if (!depth && (!token.kind || token.kind == CSS_TOKEN_WHITESPACE)) {
      if (begin) {
        if (count == 2 || token.start - begin >= 512) {
          return 0;
        }
        char value[512];
        size_t length = token.start - begin;
        memcpy(value, begin, length);
        value[length] = 0;
        CssNumeric numeric;
        if (!strcasecmp(value, "normal")) {
          numeric = (CssNumeric){0, CSS_NUM_PX};
        } else if (!css_numeric_read(value, context, &numeric) ||
                   (numeric.unit != CSS_NUM_PX &&
                    !(numeric.unit == CSS_NUM_NUMBER && numeric.value == 0))) {
          return 0;
        }
        if (numeric.value < 0 || numeric.value > 32767) {
          return 0;
        }
        out[count++] = numeric.value + .5;
        begin = NULL;
      }
      if (!token.kind) {
        return count;
      }
      continue;
    }
    if (!begin) {
      begin = token.start;
    }
    if (!token.kind) {
      return 0;
    }
    if (token.kind == CSS_TOKEN_FUNCTION || token.kind == '(') {
      depth++;
    } else if (token.kind == ')') {
      if (!depth) {
        return 0;
      }
      depth--;
    }
    if (depth > 32) {
      return 0;
    }
  }
}

int css_grid_declaration(const char *property, const char *value, Style *style,
                         const Style *parent, const CssNumericContext *context,
                         int dry_run) {
  if (!strcasecmp(property, "display") && !strcasecmp(value, "grid")) {
    style->display = STYLE_DISPLAY_GRID;
    style->inline_box = 0;
    style->flags |= STYLE_DISPLAY;
    return 1;
  }
  if (!strcasecmp(property, "align-self")) {
    unsigned char align;
    if (!strcasecmp(value, "inherit")) {
      style->align_self = parent ? parent->align_self : 0;
    } else if (!strcasecmp(value, "initial") || !strcasecmp(value, "unset") ||
               !strcasecmp(value, "revert")) {
      style->align_self = 0;
    } else if (!strcasecmp(value, "baseline") || !strcasecmp(value, "first baseline")) {
      style->align_self = ALIGN_BASELINE;
    } else {
      if (!alignment(value, &align)) {
        return -1;
      }
      style->align_self = align == 1   ? 4
                          : align == 2 ? ALIGN_CENTER
                          : align == 3 ? ALIGN_END
                          : align == 4 ? ALIGN_STRETCH
                                       : 0;
    }
    return 1;
  }
  int gap = !strcasecmp(property, "gap"), row_gap = !strcasecmp(property, "row-gap"),
      column_gap = !strcasecmp(property, "column-gap"),
      order = !strcasecmp(property, "order");
  if (gap || row_gap || column_gap || order) {
    if (!strcasecmp(value, "inherit") || !strcasecmp(value, "initial") ||
        !strcasecmp(value, "unset") || !strcasecmp(value, "revert")) {
      Style initial = {0};
      const Style *from = !strcasecmp(value, "inherit") && parent ? parent : &initial;
      if (order) {
        style->order = from->order;
      } else {
        if (gap || row_gap) {
          style->row_gap = from->row_gap;
        }
        if (gap || column_gap) {
          style->column_gap = from->column_gap;
        }
        style->gap = gap || row_gap ? style->row_gap : style->column_gap;
        style->flags |= STYLE_GAP;
      }
      return 1;
    }
    if (order) {
      const char *cursor = value;
      CssLexeme number, end;
      do {
        css_token_next(&cursor, &number);
      } while (number.kind == CSS_TOKEN_WHITESPACE);
      do {
        css_token_next(&cursor, &end);
      } while (end.kind == CSS_TOKEN_WHITESPACE);
      if (number.kind != CSS_TOKEN_NUMBER || !number.integer || end.kind ||
          number.number < -32768 || number.number > 32767) {
        return -1;
      }
      style->order = number.number;
      return 1;
    }
    short lengths[2];
    unsigned count = gap_values(value, context, lengths);
    if (!count || count > (gap ? 2u : 1u)) {
      return -1;
    }
    int first = lengths[0], second = lengths[count - 1];
    if (gap || row_gap) {
      style->row_gap = first;
    }
    if (gap || column_gap) {
      style->column_gap = second;
    }
    style->gap = first;
    style->flags |= STYLE_GAP;
    return 1;
  }
  int columns = !strcasecmp(property, "grid-template-columns");
  int rows = !strcasecmp(property, "grid-template-rows");
  int auto_columns = !strcasecmp(property, "grid-auto-columns");
  int auto_rows = !strcasecmp(property, "grid-auto-rows");
  int template = !strcasecmp(property, "grid-template"),
      grid = !strcasecmp(property, "grid");
  int flow = !strcasecmp(property, "grid-auto-flow");
  int column = !strcasecmp(property, "grid-column"),
      row = !strcasecmp(property, "grid-row");
  int area = !strcasecmp(property, "grid-area");
  int areas = !strcasecmp(property, "grid-template-areas");
  int cs = !strcasecmp(property, "grid-column-start"),
      ce = !strcasecmp(property, "grid-column-end");
  int rs = !strcasecmp(property, "grid-row-start"),
      re = !strcasecmp(property, "grid-row-end");
  int items = !strcasecmp(property, "justify-items"),
      self = !strcasecmp(property, "justify-self");
  int place_items = !strcasecmp(property, "place-items"),
      place_self = !strcasecmp(property, "place-self");
  if (!(columns || rows || auto_columns || auto_rows || template || grid || flow ||
        column || row || area || cs || ce || rs || re || items || self || place_items ||
        place_self || areas)) {
    return 0;
  }
  Style result = *style, initial = {0};
  int inherit = !strcasecmp(value, "inherit");
  if (inherit || !strcasecmp(value, "initial") || !strcasecmp(value, "unset") ||
      !strcasecmp(value, "revert")) {
    const Style *from = inherit && parent ? parent : &initial;
    if (columns || template || grid) {
      result.grid_columns = from->grid_columns;
    }
    if (template || grid) {
      result.grid_rows = from->grid_rows;
    } else if ((areas || rows) && !dry_run) {
      /* Row sizes and named areas cascade independently, even for CSS-wide values. */
      const CssGridTracks *sizes = rows ? from->grid_rows : style->grid_rows;
      const CssGridTracks *names = areas ? from->grid_rows : style->grid_rows;
      result.grid_rows = css_grid_with_areas(sizes, names ? names->areas : NULL, context);
      if (!result.grid_rows) {
        return -1;
      }
    }
    if (auto_columns || grid) {
      result.grid_auto_columns = from->grid_auto_columns;
    }
    if (auto_rows || grid) {
      result.grid_auto_rows = from->grid_auto_rows;
    }
    if (flow || grid) {
      result.grid_flow = from->grid_flow;
    }
    if (column || area || cs) {
      result.grid_column[0] = from->grid_column[0];
    }
    if (column || area || ce) {
      result.grid_column[1] = from->grid_column[1];
    }
    if (row || area || rs) {
      result.grid_row[0] = from->grid_row[0];
    }
    if (row || area || re) {
      result.grid_row[1] = from->grid_row[1];
    }
    if (items || place_items) {
      result.justify_items = from->justify_items;
    }
    if (self || place_self) {
      result.justify_self = from->justify_self;
    }
    if (place_items) {
      result.align = from->align;
      result.flags = (result.flags & ~STYLE_ALIGN) | (from->flags & STYLE_ALIGN);
    }
    if (place_self) {
      result.align_self = from->align_self;
    }
  } else if (place_items || place_self) {
    const char *cursor = value;
    char names[2][512];
    unsigned count = 0;
    for (;;) {
      CssLexeme token;
      css_token_next(&cursor, &token);
      if (token.kind == CSS_TOKEN_WHITESPACE) {
        continue;
      }
      if (!token.kind) {
        break;
      }
      if (token.kind != CSS_TOKEN_IDENT || token.truncated || count == 2) {
        return -1;
      }
      strcpy(names[count++], token.text);
    }
    unsigned char a, j;
    if (!count || !alignment(names[0], &a) || !alignment(names[count - 1], &j) ||
        (place_items && (!a || !j))) {
      return -1;
    }
    unsigned char vertical = a == 1   ? 4
                             : a == 4 ? ALIGN_STRETCH
                             : a == 2 ? ALIGN_CENTER
                             : a == 3 ? ALIGN_END
                                      : 0;
    if (place_items) {
      result.align = vertical == 4 ? ALIGN_START : vertical;
      result.flags |= STYLE_ALIGN;
      result.justify_items = j;
    } else {
      result.align_self = vertical;
      result.justify_self = j;
    }
  } else if (areas) {
    char normal[256] = "";
    if (strcasecmp(value, "none") && !css_grid_areas_read(value, normal, sizeof normal)) {
      return -1;
    }
    if (dry_run) {
      return 1;
    }
    const CssGridTracks *tracks = css_grid_with_areas(result.grid_rows, normal, context);
    if (!tracks) {
      return -1;
    }
    result.grid_rows = tracks;
  } else if (columns || rows || auto_columns || auto_rows || template || grid) {
    char values[4][512];
    int count = split(value, values, 2);
    CssGridTracks empty;
    if ((template || grid) && count == 1 && css_grid_read(value, context, &empty) &&
        !empty.count) {
      strcpy(values[0], "none");
      strcpy(values[1], "none");
      count = 2;
    }
    if (count != (template || grid ? 2 : 1)) {
      return -1;
    }
    CssGridTracks parsed[2];
    const CssGridTracks *tracks[2] = {0};
    for (int i = 0; i < count; i++) {
      if (!css_grid_read(values[i], context, &parsed[i])) {
        return -1;
      }
      if (auto_columns || auto_rows) {
        const char *cursor = values[i];
        CssLexeme token;
        do {
          css_token_next(&cursor, &token);
          if (token.kind == CSS_TOKEN_FUNCTION && !strcasecmp(token.text, "repeat")) {
            return -1;
          }
        } while (token.kind);
        if (!parsed[i].count) {
          return -1;
        }
      }
    }
    if (dry_run) {
      return 1;
    }
    for (int i = 0; i < count; i++) {
      tracks[i] = css_grid_intern(values[i], context);
      if (!tracks[i]) {
        return -1;
      }
    }
    if (template || grid) {
      result.grid_rows = tracks[0];
      result.grid_columns = tracks[1];
    } else if (columns) {
      result.grid_columns = tracks[0];
    } else if (rows) {
      /* The template areas stay when only the row sizes change. */
      result.grid_rows =
          style->grid_rows && style->grid_rows->areas[0]
              ? css_grid_with_areas(tracks[0], style->grid_rows->areas, context)
              : tracks[0];
      if (!result.grid_rows) {
        return -1;
      }
    } else if (auto_columns) {
      result.grid_auto_columns = tracks[0];
    } else {
      result.grid_auto_rows = tracks[0];
    }
    if (grid) {
      result.grid_auto_rows = result.grid_auto_columns = NULL;
      result.grid_flow = 0;
    }
  } else if (flow) {
    const char *cursor = value;
    CssLexeme token;
    int axis = 0, dense = 0;
    result.grid_flow = 0;
    for (;;) {
      css_token_next(&cursor, &token);
      if (token.kind == CSS_TOKEN_WHITESPACE) {
        continue;
      }
      if (!token.kind) {
        break;
      }
      if (token.kind != CSS_TOKEN_IDENT) {
        return -1;
      }
      if (!strcasecmp(token.text, "dense")) {
        if (dense) {
          return -1;
        }
        dense = 1;
        result.grid_flow |= 2;
      } else if (!strcasecmp(token.text, "row") || !strcasecmp(token.text, "column")) {
        if (axis) {
          return -1;
        }
        axis = 1;
        if (!strcasecmp(token.text, "column")) {
          result.grid_flow |= 1;
        }
      } else {
        return -1;
      }
    }
    if (!axis && !dense) {
      return -1;
    }
  } else if (items || self) {
    unsigned char align;
    if (!alignment(value, &align) || (items && !align)) {
      return -1;
    }
    if (items) {
      result.justify_items = align;
    } else {
      result.justify_self = align;
    }
  } else {
    char values[4][512];
    int count = split(value, values, area ? 4 : column || row ? 2 : 1);
    if (count < 1) {
      return -1;
    }
    short lines[4] = {0};
    char names[4][512] = {{0}};
    for (int i = 0; i < count; i++) {
      if (!css_grid_line(values[i], &lines[i]) && !line_name(values[i], names[i])) {
        return -1;
      }
    }
    if (dry_run) {
      return 1;
    }
    /* An omitted end, or column of grid-area, repeats a name given before it. */
    if (area) {
      if (count < 2 && names[0][0]) {
        strcpy(names[1], names[0]);
      }
      if (count < 3 && names[0][0]) {
        strcpy(names[2], names[0]);
      }
      if (count < 4 && names[1][0]) {
        strcpy(names[3], names[1]);
      }
    } else if ((column || row) && count < 2 && names[0][0]) {
      strcpy(names[1], names[0]);
    }
    for (int i = 0; i < 4; i++) {
      if (!names[i][0]) {
        continue;
      }
      /* Positions: grid-area row start, column start, row end, column end;
       * grid-row and grid-column start, end; the longhands one line. */
      int axis = area ? i % 2 : (column || cs || ce) ? 1 : 0;
      int end = area ? i >= 2 : (column || row) ? i == 1 : (ce || re);
      lines[i] = named_line(parent, names[i], axis, end);
    }
    if (area) {
      result.grid_row[0] = lines[0];
      result.grid_column[0] = lines[1];
      result.grid_row[1] = lines[2];
      result.grid_column[1] = lines[3];
    } else if (column || row) {
      short *to = column ? result.grid_column : result.grid_row;
      to[0] = lines[0];
      to[1] = lines[1];
    } else if (cs || ce) {
      result.grid_column[ce ? 1 : 0] = lines[0];
    } else {
      result.grid_row[re ? 1 : 0] = lines[0];
    }
  }
  *style = result;
  return 1;
}
