# Summarizer inputs fold braille, double horizontal bars, and legacy $$ to spaces, always on

Every `U+2800` BRAILLE PATTERN BLANK, every echoed `U+2550` BOX DRAWINGS DOUBLE HORIZONTAL, and every legacy `$$` is folded to one `U+0020` in user and assistant content, Snippet prose, and checkpoint writes — after ST regex scripts, always on regardless of the mask setting — because leaked mask characters poison Snippets.

## Considered Options

- **Fold only when masking is on** — rejected: with masking off, pasted `U+2800`, `U+2550`, or `$$` reaches the summarizer.
