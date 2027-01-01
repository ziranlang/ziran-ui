/* The lines of a text that is set as on Android, by -zx-paragraph. text.c includes
 * this.
 */

static int most(int a, int b) {
  return a > b ? a : b;
}

/* How far a font reaches from the baseline, in pixels of the display. */
typedef struct {
  int ascent, descent, top, bottom;
} FontReach;

#ifdef __ANDROID__
static FontReach font_reach(TextFont font) {
  const PlatformLine line =
      platform_font_line(font.font, font.size, font.weight, font.italic);
  return (FontReach){line.ascent, line.descent, line.top, line.bottom};
}

static float display_density(void) {
  return platform_density();
}

/* How far above the baseline the platform begins to draw a text in FONT. */
static float drawn_ascent(TextFont font) {
  return (float)font_reach(font).ascent / platform_density();
}

static void letter_heights(TextFont font, float *capital, float *small) {
  platform_letter_heights(font.font, font.size, font.weight, font.italic, capital,
                          small);
}
#else
static void letter_heights(TextFont font, float *capital, float *small) {
  (void)font;
  *capital = *small = 0;
}

/* Elsewhere a text gets the room that Android's own font wants around its letters. */
static FontReach font_reach(TextFont font) {
  const PlatformFontMetrics m =
      platform_font_metrics(font.font, font.size, font.weight, font.italic);
  const float size = font.size;
  return (FontReach){m.ascent, m.descent,
                     (int)(ceilf(1.0561f * size) - roundf(.9277f * size)),
                     (int)(ceilf(.271f * size) - roundf(.2441f * size))};
}

static float display_density(void) {
  return 1;
}

static float drawn_ascent(TextFont font) {
  return (float)platform_font_metrics(font.font, font.size, font.weight, font.italic)
      .baseline;
}
#endif

/* How high COUNT lines of FONT are when nothing breaks them, in whole units. ROOM is
 * for what the font wants around them. */
static int paragraph_height(const Style *style, TextFont font, int count, int room) {
  const float density = display_density();
  const FontReach reach = font_reach(font);
  float line = (float)(reach.ascent + reach.descent);
  if ((style->flags & STYLE_LINE_HEIGHT) && style->line_height >= 0) {
    line = ceilf(style->line_height * (style->line_height_relative ? font.size : 1) *
                     density -
                 .001f);
    room = 0;
  }
  const int more =
      room && !(style->paragraph & PARAGRAPH_BARE) ? reach.top + reach.bottom : 0;
  return (int)lroundf((line * (float)count + (float)more) / density);
}

/* How many lines STYLE shows of a text, or 0 for all. */
static size_t shown_lines(const Style *style) {
  return style->clamp_kind == CLAMP_OLD && !(style->old_box && style->old_vertical)
             ? 0
             : style->line_clamp;
}

/* How a paragraph is set that shows MOST lines, or all for 0. */
static TextParagraph paragraph_way(const Style *style, TextFont font, size_t most) {
  if (!style->paragraph) {
    return (TextParagraph){0};
  }
  const int high = (style->flags & STYLE_LINE_HEIGHT) && style->line_height > 0;
  return (TextParagraph){
      high ? style->line_height * (style->line_height_relative ? font.size : 1) : 0,
      (int)most};
}

/* How far the texts and boxes of a line reach. */
static FontReach line_reach(TextFont font, const InlineRuns *runs,
                            const TextLayout *layout, const TextLine *line) {
  if (!runs->count || line->start >= line->end) {
    return font_reach(font);
  }
  FontReach reach = {0};
  const size_t end = text_layout_run(layout, line->end - 1);
  for (size_t i = text_layout_run(layout, line->start); i <= end; i++) {
    FontReach own = {0};
    if (runs->meta[i].object) {
      own.ascent = (int)roundf((float)runs->meta[i].height * display_density());
    } else {
      own = font_reach(runs->items[i].font);
    }
    const int top = most(reach.ascent + reach.top, own.ascent + own.top);
    const int bottom = most(reach.descent + reach.bottom, own.descent + own.bottom);
    reach.ascent = most(reach.ascent, own.ascent);
    reach.descent = most(reach.descent, own.descent);
    reach.top = top - reach.ascent;
    reach.bottom = bottom - reach.descent;
  }
  return reach;
}

/* Line ROW of a paragraph as Android's StaticLayout makes it, with a lineHeight as
 * React Native's CustomLineHeightSpan spreads it. DOWN is where the line begins and
 * then where it ends, in pixels of the display. LAST tells of the last line. */
static LayoutLine paragraph_line(const Style *style, TextFont font,
                                 const InlineRuns *runs, const TextLayout *layout,
                                 size_t row, int last, int *down) {
  const TextLine *line = &layout->lines[row];
  const float density = display_density();
  FontReach reach = {line->ascent, line->descent, line->top, line->bottom};
  if (!line->told) {
    const float wanted = paragraph_way(style, font, 0).line_height;
    reach = line_reach(font, runs, layout, line);
    if (wanted > 0) {
      const float spare =
          ceilf(wanted * density - .001f) - (float)(reach.ascent + reach.descent);
      reach = (FontReach){.ascent = reach.ascent + (int)ceilf(spare / 2),
                          .descent = reach.descent + (int)floorf(spare / 2)};
    } else if (style->paragraph & PARAGRAPH_BARE) {
      reach.top = reach.bottom = 0;
    }
  }
  const int from = *down;
  const int base = from + reach.ascent + (row ? 0 : reach.top);
  *down = base + reach.descent + (last ? reach.bottom : 0);
  const int begin = (int)lroundf((float)from / density);
  return (LayoutLine){.height = (int)lroundf((float)*down / density) - begin,
                      .base = (int)lroundf((float)base / density) - begin,
                      .exact = (float)base / density - (float)begin,
                      .density = density};
}

/* Android centers a line by an even number of pixels. */
static int line_offset(const Style *style, int side, int rtl, int space, int width) {
  if (!style->paragraph || side != 1 || width >= space) {
    return app_editor_align_offset(side, rtl, space, width);
  }
  const float density = display_density();
  const int room = (int)lroundf((float)space * density),
            text = (int)((float)width * density) & ~1;
  return (int)lroundf((float)((room - text) / 2) / density);
}

/* The last of the rows that the line ROW would be without a break, or the one after
 * MOST rows. Android fills the last line that shows with what follows. */
static size_t joined_row(const TextLayout *layout, size_t row, size_t most) {
  while (most-- && row + 1 < layout->count &&
         layout->lines[row].next == layout->lines[row].end) {
    row++;
  }
  return row;
}

static size_t point_before(const char *text, size_t at) {
  do {
    at--;
  } while (at && ((unsigned char)text[at] & 0xc0) == 0x80);
  return at;
}

static size_t point_after(const char *text, size_t at) {
  do {
    at++;
  } while (((unsigned char)text[at] & 0xc0) == 0x80);
  return at;
}

/* The part of a line from START to END that an ellipsis replaces, so that the rest is
 * at most WIDTH wide, as in StaticLayout.calculateEllipsis of Android. */
typedef struct {
  size_t from, to;
} TextGap;

static TextGap ellipsis_gap(const Style *style, TextLayout *layout, size_t start,
                            size_t end, int width) {
  const int head = (style->paragraph & PARAGRAPH_HEAD) != 0,
            middle = (style->paragraph & PARAGRAPH_MIDDLE) != 0;
  TextGap gap = {start, end};
  if (head || middle) {
    const int room = middle ? width / 2 : width;
    while (gap.to > start) {
      const size_t at = point_before(layout->text, gap.to);
      if (text_layout_width(layout, at, end) > room) {
        break;
      }
      gap.to = at;
    }
    width -= gap.to < end ? text_layout_width(layout, gap.to, end) : 0;
  }
  while (!head && gap.from < gap.to) {
    const size_t at = point_after(layout->text, gap.from);
    if (text_layout_width(layout, start, at) > width) {
      break;
    }
    gap.from = at;
  }
  return gap;
}

/* Whether a mark stands for the end of ROW, which then is the last one that shows, or
 * for another part of it. END receives the end of the text that the row would hold. As
 * in Android only a single line loses its head or its middle. */
static int row_cut(const Style *style, TextLayout *layout, size_t row, TextFont font,
                   int width, size_t *end, TextGap *gap) {
  const TextLine *line = &layout->lines[row];
  if (line->told) {
    *end = line->end;
    *gap = (TextGap){line->cut, line->rest};
    return line->cut < line->rest;
  }
  const size_t most = shown_lines(style);
  if (row + 1 != most || most >= layout->count || style->clamp_kind == CLAMP_BARE ||
      (most > 1 && (style->paragraph & (PARAGRAPH_HEAD | PARAGRAPH_MIDDLE)))) {
    return 0;
  }
  *end = layout->lines[joined_row(layout, row, 1)].end;
  *gap = ellipsis_gap(style, layout, line->start, *end,
                      width - text_font_width(font, "\u2026"));
  return 1;
}

/* The text from START to END with a mark and then nothing visible in place of GAP, as
 * long as before. */
static char *ellipsized_text(const char *text, size_t start, size_t end, TextGap gap,
                             size_t *length) {
  static const char mark[] = "\u2026", filler[] = "\ufeff";
  /* Each byte of the gap makes at most one unit of three bytes. */
  char *out = malloc(end - start + (gap.to - gap.from) * (sizeof filler - 1) + 8);
  if (!out) {
    abort();
  }
  size_t at = gap.from - start;
  memcpy(out, text + start, at);
  int first = 1;
  for (size_t i = gap.from; i < gap.to; i++) {
    const unsigned char c = (unsigned char)text[i];
    for (int units = ((c & 0xc0) != 0x80) + (c >= 0xf0); units; units--) {
      memcpy(out + at, first ? mark : filler, sizeof filler - 1);
      at += sizeof filler - 1;
      first = 0;
    }
  }
  memcpy(out + at, text + gap.to, end - gap.to);
  *length = at + end - gap.to;
  return out;
}
