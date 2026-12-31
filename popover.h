#ifndef ZIRAN_UI_POPOVER_H
#define ZIRAN_UI_POPOVER_H
#include "dialog.h"

typedef struct {
  char *id, *restore;
  int scroll, maximum, node;
} PopoverLayer;

typedef struct {
  PopoverLayer *layers;
  unsigned next_serial;

  struct {
    char id[256], title[256];
    unsigned serial, raise;
    int width, height;
  } panels[APP_PANELS];

  char *picture_id, *picture_handle;
  size_t count, first_above_editor;
} PopoverState;

int ui_popover_sync(PopoverState *, DialogState *, Bundle *);
void ui_popover_layout(PopoverState *, DialogState *, Bundle *, int document_scroll,
                       int reveal, int editor);
int ui_popover_owns(const PopoverState *, const Bundle *, int index);
int ui_popover_hit(const PopoverState *, const Bundle *, int x, int y);
int ui_popover_scroll(PopoverState *, const Bundle *, int x, int y, int pixels);
void ui_popover_dispose(PopoverState *);
#endif
