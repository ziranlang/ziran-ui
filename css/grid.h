#ifndef ZIRAN_CSS_GRID_H
#define ZIRAN_CSS_GRID_H
#include "numeric.h"

enum { CSS_GRID_TRACKS = 64, CSS_GRID_SPAN = 128 };

typedef struct {
  short column[2], row[2];
  unsigned x, y, width, height;
} CssGridItem;

int css_grid_line(const char *, short *);
int css_grid_place(CssGridItem *, unsigned, unsigned *, unsigned *, unsigned);

typedef enum {
  CSS_GRID_PX,
  CSS_GRID_PERCENT,
  CSS_GRID_FR,
  CSS_GRID_AUTO,
  CSS_GRID_MIN_CONTENT,
  CSS_GRID_MAX_CONTENT
} CssGridUnit;

typedef struct {
  double value;
  CssGridUnit unit;
} CssGridBreadth;

typedef struct {
  CssGridBreadth min, max;
  unsigned char fit;
} CssGridTrack;

typedef struct CssGridTracks {
  struct CssGridTracks *next;
  unsigned count;
  CssGridTrack tracks[CSS_GRID_TRACKS];
  CssNumericContext context;
  char text[512];
  /* grid-template-areas of the container, kept with its row tracks: rows joined by
   * '/', cells by one space, "." for a cell outside every area. Empty for none. */
  char areas[256];
} CssGridTracks;

/* The parser leaves output unchanged when the bounded grammar is invalid. */
int css_grid_read(const char *, const CssNumericContext *, CssGridTracks *);
const CssGridTracks *css_grid_intern(const char *, const CssNumericContext *);
void css_grid_reset(void);
/* The same tracks with other template areas (NULL tracks: none). NULL areas or ""
 * drops them. */
const CssGridTracks *css_grid_with_areas(const CssGridTracks *, const char *,
                                         const CssNumericContext *);
/* Normalizes the strings of grid-template-areas into the form above; 0 if invalid. */
int css_grid_areas_read(const char *, char *, size_t);
/* Include empty cells when computing explicit grid dimensions. */
void css_grid_area_extent(const CssGridTracks *, unsigned *rows, unsigned *columns);
/* Lines of a named area along rows (axis 0) or columns (axis 1): the start line and the
 * line after its last track, both from 1. Zero when no area has that name. */
int css_grid_area_lines(const CssGridTracks *, const char *, int, short[2]);
/* A negative available size means the axis has indefinite space. */
int css_grid_resolve(const CssGridTracks *, double, double, const double *,
                     const double *, double *, unsigned);
#endif
