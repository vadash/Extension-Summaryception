# Microfiche geometry presets follow snapcompact eval winners

Geometry offers Anthropic, Google, OpenAI, and Custom: each family preset stamps font, cell, variant, line repeat, and frame size from snapcompact's bench winners (`11on16-bw` for Anthropic, `8on22-bw` for Google/OpenAI), with stretch pinned false and sent, dim, columns, and the frame slider Custom-only. Per-knob tuning lost every bench, so one pick replaces nine knobs and Custom keeps hand-tuning. A live-model probe against GML 5.4 over the Anthropic route supersedes the bench for the Anthropic preset only: 14x20 cells read back planted needles at 7-8/8 against 5/8 at 11x16 for +58% tokens, billing ~2450 tokens per typical page, so the preset and its frame estimate follow the measurement; Google, OpenAI, and Custom keep bench values until their own probe runs.

## Considered Options

- **Keep nine first-class knobs** — rejected: every non-default combination lost the legibility benches.
