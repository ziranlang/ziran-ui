#include "../css/grid.h"
#include "../text_input.h"
#include <assert.h>
#include <string.h>

static void grid_placement(void) {
  /* Two wide items leave a hole at the end of the first row. */
  CssGridItem items[3] = {{.column = {0, CSS_GRID_SPAN + 2}},
                          {.column = {0, CSS_GRID_SPAN + 2}}};
  unsigned columns = 3, rows = 1;
  assert(css_grid_place(items, 3, &columns, &rows, 0));
  assert(columns == 3 && rows == 2);
  assert(items[0].x == 0 && items[0].y == 0 && items[0].width == 2);
  assert(items[1].x == 0 && items[1].y == 1 && items[1].width == 2);
  assert(items[2].x == 2 && items[2].y == 1);

  /* Dense placement backfills the hole. */
  rows = 1;
  assert(css_grid_place(items, 3, &columns, &rows, 2));
  assert(items[2].x == 2 && items[2].y == 0);
}

static void grid_sizing(void) {
  CssGridTracks grid = {.count = 3,
                        .tracks = {{.min = {60, CSS_GRID_PX}, .max = {60, CSS_GRID_PX}},
                                   {.min = {90, CSS_GRID_PX}, .max = {1, CSS_GRID_FR}},
                                   {.max = {2, CSS_GRID_FR}}}};
  double widths[3];
  assert(css_grid_resolve(&grid, 380, 10, NULL, NULL, widths, 3));
  assert(widths[0] == 60 && widths[1] == 100 && widths[2] == 200);
  /* At the narrower width the middle track hits its minimum. */
  assert(css_grid_resolve(&grid, 230, 10, NULL, NULL, widths, 3));
  assert(widths[0] == 60 && widths[1] == 90 && widths[2] == 60);
}

static void edit_selection(void) {
  TextInput input = {0};
  text_input_sync(&input, "abc");
  text_input_place(&input, 1, 2);
  /* The emoji uses the last two UTF-16 units but four UTF-8 bytes. */
  text_input_replace(&input, "🌱x", 4);
  assert(strcmp(input.value, "a🌱c") == 0);
  assert(input.cursor == 5 && input.anchor == 5);
  text_input_undo(&input, 0);
  assert(strcmp(input.value, "abc") == 0);
  assert(input.cursor == 1 && input.anchor == 2);
  text_input_undo(&input, 1);
  assert(strcmp(input.value, "a🌱c") == 0);
  text_input_delete(&input, -1, 0);
  assert(strcmp(input.value, "ac") == 0);
  assert(input.cursor == 1 && input.anchor == 1);
  text_input_dispose(&input);
}

int main(void) {
  grid_placement();
  grid_sizing();
  edit_selection();
  return 0;
}
