#ifndef ZIRAN_CSS_FONT_H
#define ZIRAN_CSS_FONT_H
#include "color.h"
#include "numeric.h"
int css_font_families(const char *, char[BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME]);
int css_font_stack_register(
    const char *, int *, int[BUNDLE_MAX_FONTSTACKS],
    char[BUNDLE_MAX_FONTSTACKS][BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME]);
void css_font_family_apply(Style *, const char *);
/* font-variation-settings and font-feature-settings. A style keeps their number, and
 * its list of families then ends with them: "@wght=550,wdth=80" and "#smcp=1". */
int css_font_settings(const char *, const char *, Style *, const Style *);
int css_font_setting_part(const char *property);
/* The font of a computed style without its axes and features. */
unsigned char css_font_family_of(const Style *);
void css_font_setting_take(Style *, const Style *from, int part);
/* The stack of families FONT with SETTING, or FONT where there is no room for it. */
int css_font_stack_set(
    int font, int setting, int *, int[BUNDLE_MAX_FONTSTACKS],
    char[BUNDLE_MAX_FONTSTACKS][BUNDLE_MAX_FONTFAM][BUNDLE_FONTNAME]);
int css_font_declaration(const char *, const char *, Style *, const Style *,
                         const CssNumericContext *, int);
#endif
