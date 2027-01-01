#include "../../app.h"
#include "../css/border.h"
#include "../css/gradient.h"
#include "../css/grid.h"
#include "../css/motion.h"
#include "../image_draw.h"
#include <assert.h>
#include <string.h>
#include <stdlib.h>
#include "zx/runtime.h"

/* Fatal errors from the CSS font host fail this test process. */
_Noreturn void zx_error(const char *message, ...) {
  (void)message;
  abort();
}

static void named_areas(void) {
  Style style = {0};
  css_apply_inline("grid-template-areas: 'a a .' '. . .'; grid-template-rows: 5px;"
                   "grid-template-rows: initial",
                   &style);
  unsigned rows = 0, columns = 1;
  css_grid_area_extent(style.grid_rows, &rows, &columns);
  assert(rows == 2 && columns == 3 && !style.grid_rows->count);
  short lines[2];
  assert(css_grid_area_lines(style.grid_rows, "a", 1, lines));
  assert(lines[0] == 1 && lines[1] == 3);
  char out[256] = "unchanged";
  assert(!css_grid_areas_read("'a a' 'a b'", out, sizeof out));
  assert(!strcmp(out, "unchanged"));
  css_grid_reset();
}

static void colors(void) {
  Style style = {0};
  css_apply_inline("color-scheme: light; color: light-dark(red, blue);"
                   "background-color: light-dark(red, blue); color-scheme: dark",
                   &style);
  assert(style.color == 0xff && style.bg == 0xff);
  CssGradient g;
  CssGradientPaint p;
  CssNumericContext ctx = {0};
  assert(css_gradient_read("linear-gradient(to right in oklch longer hue, red, red)",
                           &style, NULL, &ctx, &g));
  assert(css_gradient_prepare(&g, 101, 1, &p));
  uint32_t row[101];
  css_gradient_row(&p, .5, .5, 101, row);
  assert(row[50] != row[0]);
  for (int i = 0; i < 101; ++i) {
    assert(row[i] == css_gradient_sample(&p, i + .5, .5));
  }
}

/* A row across a glow equals its single pixels, inside and past the last stop. Wide
 * rows take their colors from a table. */
static void glow(void) {
  static const char *const images[] = {
      "radial-gradient(circle 17px at 50% 40px, red, blue)",
      "radial-gradient(30px 9px at 0 20px, red, 40%, transparent 80%)",
      "radial-gradient(circle 0px at 50px 40px, red, blue)",
      "radial-gradient(circle 170px at 50% 40px, #80cbc4d0, transparent)",
      "radial-gradient(190px 60px at 45% 30px, red, blue 40%, 55%, #0f08 80%)",
      "radial-gradient(circle 150px at 200px 20px, red 30px, blue 30px, lime 90px)",
      "radial-gradient(circle 300px at 50% 50% in srgb-linear, #102030, #ffe0c040)",
      "radial-gradient(circle 150px at 50% 50% in oklab, red, blue)"};
  Style style = {0};
  CssNumericContext ctx = {0};
  for (size_t n = 0; n < sizeof images / sizeof *images; n++) {
    CssGradient g;
    CssGradientPaint p;
    assert(css_gradient_read(images[n], &style, NULL, &ctx, &g));
    assert(css_gradient_prepare(&g, 401, 80, &p));
    for (int y = 0; y < 80; y++) {
      uint32_t row[401];
      css_gradient_row(&p, .5, y + .5, 401, row);
      for (int x = 0; x < 401; x++) {
        assert(row[x] == css_gradient_sample(&p, x + .5, y + .5));
      }
    }
  }
}

static void pictures(void) {
  AppImage image = {
      .w = 100, .h = 80, .object_fit = OBJECT_NONE, .object_x = 50, .object_y = 50};
  ImagePlacement p = image_placement(&image, 3, 4, 120, 40, 0);
  assert(p.sx == 13 && p.sw == 100 && p.box[1] == 20 && p.box[3] == 40);
  image.object_fit = OBJECT_SCALE_DOWN;
  p = image_placement(&image, 0, 0, 40, 20, 0);
  assert(p.box[2] == 40 && p.box[3] == 20);
  p = image_placement(&image, 0, 0, 200, 100, 0);
  assert(p.box[2] == 100 && p.box[3] == 50);
}

static void motion(void) {
  Style a = {0}, b = {0};
  css_apply_inline(
      "translate: 4px; rotate: .25turn; scale: 2; transform: translateX(50%);"
      "box-shadow: 10px 4px red; text-decoration: underline overline;"
      "text-underline-offset: 25%",
      &b);
  assert(b.individual_set ==
         (INDIVIDUAL_TRANSLATE | INDIVIDUAL_ROTATE | INDIVIDUAL_SCALE));
  assert(b.individual[0] == 4 && b.individual[2] == 90 && b.individual[4] == 2);
  assert((b.decoration & DECORATION_OVERLINE) && b.underline_offset == .25f);
  uint64_t mask =
      css_motion_properties("transform") | css_motion_properties("box-shadow");
  for (unsigned i = 0; i < CSS_MOTION_PROPERTIES; ++i) {
    if (mask & (UINT64_C(1) << i)) {
      css_motion_set(
          &a, i,
          css_motion_interpolate(i, css_motion_get(&a, i), css_motion_get(&b, i), .5));
    }
  }
  assert(a.translate_percent[0] == 25 && a.transform_set);
  assert(a.shadows.count == 1 && a.shadows.layers[0].x == 5);
  assert(a.shadows.layers[0].color == 0x80ff0000);
}

/* A tile split on both axes evaluates all four edges independently. Check
 * complete boxes and strips against it, including untouched stride padding. */
static void round_boxes(void) {
  enum { stride = 65, rows = 54 };

  uint32_t ref[rows * stride], pixels[rows * stride];
  for (int n = 0; n < 11; n++) {
    int w = n == 0 ? 13 : 60 + (n & 1), h = 51 + ((n >> 1) & 1);
    AppRect r = {.w = w, .h = h, .color = 0x804288cc};
    CssBorderPaint *b = &r.css_box;
    for (int i = 0; i < 4; i++) {
      b->radius[2 * i] = b->radius[2 * i + 1] = n == 0 ? 6.5f : 23.75f;
      if (n >= 8) {
        b->radius[2 * i] = b->radius[2 * i + 1] = n == 8 ? 25.56f : 24.12345f;
        b->background.clip[i] = n == 10 ? 2 : 0;
      }
      b->shape[i] = 1;
      b->width[i] = n == 1 ? 0 : 1.75f;
      b->style[i] = CSS_BORDER_SOLID;
      b->color[i] = 0xbbaabbcc;
    }
    if (n == 4) {
      b->color[1] = 0xff223344;
    } else if (n == 5) {
      b->radius[4] = b->radius[5] = 7;
    } else if (n == 6) {
      b->background.clip[2] = 5;
    } else if (n == 7) {
      b->style[3] = CSS_BORDER_DOTTED;
    }
    for (int premul = 0; premul <= 1; premul++) {
      for (int split = 3; split >= 0; split--) {
        memset(pixels, 0x5a, sizeof pixels);
        int dx = split & 1 ? w / 2 + 1 : w, dy = split & 2 ? h / 2 + 1 : h;
        for (int y = 0; y < h; y += dy) {
          for (int x = 0; x < w; x += dx) {
            assert(css_border_raster(&r, x, y, x ? w - x : dx, y ? h - y : dy,
                                     pixels + y * stride + x, stride, premul));
          }
        }
        if (split == 3) {
          memcpy(ref, pixels, sizeof pixels);
        } else {
          assert(!memcmp(ref, pixels, sizeof pixels));
        }
      }
    }
  }
}

int main(void) {
  round_boxes();
  named_areas();
  colors();
  glow();
  pictures();
  motion();
  return 0;
}
