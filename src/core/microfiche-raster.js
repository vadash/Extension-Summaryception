// Microfiche raster: bitmap fonts, glyph normalization, page-split layout
// math, and the Canvas2D draw in one readers-only module. Pure text and number
// math; the only host surface is the canvas factory the page source injects.

// Microfiche bitmap fonts: snapcompact's public-domain BDF and unscii hex
// assets parsed into per-code-point bitmasks, plus the installed parsed-font
// cache the synchronous draw and normalize paths read. Pure text in, no host
// or DOM; the module stays import-free so readers need no module cycle.

/**
 * @typedef {object} MicroficheGlyph
 * @property {number} width - Glyph width in pixels.
 * @property {number} height - Glyph height in pixels.
 * @property {number} xOffset - Left bearing from the cell origin.
 * @property {number} yOffset - Descent offset from the baseline.
 * @property {number[]} rows - One bitmask per bitmap row, MSB leftmost.
 */

/**
 * @typedef {object} MicroficheFont
 * @property {string} name - Preset label the font was parsed under.
 * @property {number} cellWidth - Natural cell advance in pixels.
 * @property {number} cellHeight - Natural cell pitch in pixels.
 * @property {number} ascent - Baseline row from the cell top.
 * @property {Map<number, MicroficheGlyph>} glyphs - Glyphs keyed by code point.
 */

/**
 * Bitmap preset labels and the vendored asset each one parses.
 * @type {Readonly<Record<string, string>>}
 */
export const MICROFICHE_FONT_FILES = Object.freeze({
    '5x8': '5x8.bdf',
    '8x8': 'unscii-8.hex',
    '6x12': '6x12.bdf',
    '8x13': '8x13.bdf',
});

/**
 * Preset labels in render order.
 * @type {Readonly<string[]>}
 */
export const MICROFICHE_FONT_NAMES = Object.freeze(Object.keys(MICROFICHE_FONT_FILES));

/**
 * Read the four integers after a BDF keyword.
 * @param {string} line - Trimmed BDF line.
 */
function readNumbers(line) {
    return line
        .split(/\s+/)
        .slice(1, 5)
        .map((part) => Number.parseInt(part, 10) || 0);
}

/**
 * Parse an X.org BDF source. The parser accepts LF, CRLF, or CR line endings
 * because the assets are checked in with `* text=auto eol=lf` and a Windows
 * checkout may hand the renderer CRLF text.
 * @param {string} name - Preset label.
 * @param {string} text - BDF source.
 * @returns {MicroficheFont} Parsed font.
 */
function parseBdfFont(name, text) {
    let cellWidth = 0;
    let cellHeight = 0;
    let ascent = 0;
    let encoding = -1;
    /** @type {[number, number, number, number]} */
    let bbx = [0, 0, 0, 0];
    /** @type {Map<number, MicroficheGlyph>} */
    const glyphs = new Map();
    const lines = text.split(/\r\n|\r|\n/);
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index].trim();
        if (line.startsWith('FONTBOUNDINGBOX')) {
            const [width, height] = readNumbers(line);
            cellWidth = width;
            cellHeight = height;
        } else if (line.startsWith('FONT_ASCENT')) {
            ascent = Number.parseInt(line.slice('FONT_ASCENT'.length), 10) || 0;
        } else if (line.startsWith('ENCODING')) {
            encoding = Number.parseInt(line.slice('ENCODING'.length), 10);
        } else if (line.startsWith('BBX')) {
            const [width, height, xOffset, yOffset] = readNumbers(line);
            bbx = [width, height, xOffset, yOffset];
        } else if (line === 'BITMAP') {
            /** @type {number[]} */
            const rows = [];
            for (index += 1; index < lines.length; index += 1) {
                const row = lines[index].trim();
                if (row.startsWith('ENDCHAR')) {
                    break;
                }
                if (row) {
                    rows.push(Number.parseInt(row, 16) & 0xff);
                }
            }
            if (Number.isInteger(encoding) && encoding >= 0) {
                glyphs.set(encoding, {
                    width: bbx[0],
                    height: bbx[1],
                    xOffset: bbx[2],
                    yOffset: bbx[3],
                    rows,
                });
            }
            encoding = -1;
        }
    }
    return { name, cellWidth, cellHeight, ascent, glyphs };
}

/**
 * Parse a unifont-style `.hex` source (`CODEPOINT:16-hex-digit bitmap`, one
 * byte per row of an 8x8 glyph). The baseline sits at row 7.
 * @param {string} name - Preset label.
 * @param {string} text - Hex source.
 * @returns {MicroficheFont} Parsed font.
 */
function parseUnifontHexFont(name, text) {
    /** @type {Map<number, MicroficheGlyph>} */
    const glyphs = new Map();
    for (const source of text.split(/\r\n|\r|\n/)) {
        const line = source.trim();
        const separator = line.indexOf(':');
        if (separator < 0) {
            continue;
        }
        const codePoint = Number.parseInt(line.slice(0, separator).trim(), 16);
        const bits = line.slice(separator + 1).trim();
        if (!Number.isInteger(codePoint) || bits.length !== 16) {
            continue;
        }
        /** @type {number[]} */
        const rows = [];
        for (let offset = 0; offset < bits.length; offset += 2) {
            rows.push(Number.parseInt(bits.slice(offset, offset + 2), 16) & 0xff);
        }
        glyphs.set(codePoint, { width: 8, height: 8, xOffset: 0, yOffset: -1, rows });
    }
    return { name, cellWidth: 8, cellHeight: 8, ascent: 7, glyphs };
}

/**
 * Parse one vendored bitmap font. The BDF files carry their own natural cell
 * box and ascent; unscii-8 is always an 8x8 cell with ascent 7.
 * @param {string} name - One of MICROFICHE_FONT_NAMES.
 * @param {string} text - BDF or unscii hex source.
 * @returns {MicroficheFont} Parsed font.
 */
export function parseMicroficheFont(name, text) {
    if (!Object.hasOwn(MICROFICHE_FONT_FILES, name)) {
        throw new Error(`Unknown microfiche font ${JSON.stringify(name)}`);
    }
    return name === '8x8' ? parseUnifontHexFont(name, text) : parseBdfFont(name, String(text));
}

/**
 * Parsed Microfiche fonts ready for the synchronous draw and normalize paths.
 * The loader installs them once at entry init.
 * @type {Map<string, MicroficheFont>}
 */
const fonts = new Map();

/**
 * Replace the parsed font set with the one the loader read.
 * @param {Record<string, MicroficheFont>} parsed - Fonts keyed by preset label.
 */
export function installMicroficheFonts(parsed) {
    fonts.clear();
    for (const [name, font] of Object.entries(parsed)) {
        fonts.set(name, font);
    }
}

/**
 * Read one parsed font by preset label.
 * @param {string} name - Preset label from the render shape.
 * @returns {MicroficheFont | null} Parsed font, or null before the loader runs.
 */
function getMicroficheFont(name) {
    return fonts.get(name) ?? null;
}

// Microfiche glyph normalization: renderer-blind text folding for the bitmap
// glyph renderer. String transforms only, no host or canvas access.
/**
 * @typedef {object} MicroficheNormalizeOptions
 * @property {'5x8' | '8x8' | '6x12' | '8x13'} [font] - Bitmap preset
 * label whose parsed glyph coverage gates narrow-script passthrough.
 */

/**
 * Zero-width ink toggles: text between them prints dim without a cell.
 * Facts shared with the reader path, so dim spans survive pagination.
 * @type {string}
 */
export const DIM_ON = '\u000e';

/**
 * Zero-width ink toggle closing a dim span.
 * @type {string}
 */
export const DIM_OFF = '\u000f';

/**
 * Printed for newline runs so line structure survives whitespace collapsing.
 * @type {string}
 */
export const NEWLINE_GLYPH = '█';

// Quotation marks, dashes, bullets, arrows, and dot leaders without a
// printable ASCII decomposition.
const CHAR_FOLD = {
    '‘': "'",
    '’': "'",
    '‚': "'",
    '‛': "'",
    '“': '"',
    '”': '"',
    '„': '"',
    '′': "'",
    '″': '"',
    '‵': "'",
    '‶': '"',
    '‹': '<',
    '›': '>',
    '‐': '-',
    '‑': '-',
    '‒': '-',
    '–': '-',
    '—': '-',
    '―': '-',
    '−': '-',
    '⁄': '/',
    '․': '.',
    '‥': '..',
    '…': '...',
    '⋯': '...',
    '•': '*',
    '‣': '*',
    '⁃': '-',
    '∙': '*',
    '●': '*',
    '■': '*',
    '▪': '*',
    '←': '<-',
    '↑': '^',
    '→': '->',
    '↓': 'v',
    '↔': '<->',
    '⇐': '<=',
    '⇒': '=>',
    '⇔': '<=>',
    '✓': 'v',
    '✔': 'v',
    '✗': 'x',
    '✘': 'x',
};

// Status pictographs that carry tool-output meaning; other pictographs drop.
const EMOJI_FOLD = {
    '✅': '[OK]',
    '☑': '[OK]',
    '✔': '[OK]',
    '❌': '[FAIL]',
    '❎': '[FAIL]',
    '✖': '[FAIL]',
    '⚠': '[WARN]',
    '🚨': '[ALERT]',
    ℹ: '[INFO]',
    '🐛': '[BUG]',
    '💥': '[CRASH]',
    '🔥': '[HOT]',
    '🔒': '[LOCK]',
    '🔓': '[UNLOCK]',
    '📁': '[DIR]',
    '📂': '[DIR]',
    '📄': '[FILE]',
    '📝': '[NOTE]',
    '🧪': '[TEST]',
    '⏳': '[WAIT]',
    '⌛': '[WAIT]',
    '🚀': '[RUN]',
};

// Escape, C1, and CSI tails leave no glyph, so one pass strips them all.
// Built from a string so no literal control byte lands in a regex class.
const ANSI_RE = new RegExp(
    `${'\\u001b'}\\[[0-9;?]*[ -/]*[@-~]|${'\\u001b'}[()][0-9A-B]|[${'\\u001b\\u009b\\u009d\\u009f'}].*?([${'\\u0007'}]|${'\\u001b'}${'\\\\'})`,
    'g',
);

// Whitespace plus format chars fold in one run; genuine line breaks become the glyph.
const COLLAPSIBLE = /[\s\p{Cf}]+/gu;
const LINE_BREAK = /[\n\r\u2028\u2029]/;
// Leading and trailing blanks or glyphs add no frame content.
const EDGE_RUNS = /^[ █]+|[ █]+$/g;
// Combining marks NFKD splits off accented letters; dropped so the base prints.
const COMBINING_MARKS = /\p{M}+/gu;
const UNRENDERABLE = /[\p{Cc}\p{Mn}\p{Me}\p{Cs}]/u;
const EMOJI_PICTOGRAPH = /\p{Extended_Pictographic}/u;

// High-frequency function words the reader reconstructs from context.
const STOPWORDS = new Set(
    (
        'the a an and or of to in on at as is are was were be been by for with that this it its from had has have not but ' +
        'he she his her they their them which also who whom when where while will would could should there then than ' +
        'into over under about after before between during each such these those some most more other only same so'
    ).split(' '),
);

// Maximal letter runs use the bitmap fonts' ASCII and Latin-1 coverage.
const ALPHA_RUN = /[a-zA-ZÀ-ÖØ-öø-ÿ]+/g;
// Splitter keeps the zero-width toggles as their own segments. Built from
// strings so no literal control byte lands in a regex class.
const DIM_MARKER_SPLIT = new RegExp(`(${'\\u000e'}|${'\\u000f'})`);
// Narrow scripts, numbers, and marks stay printable when the shape's bitmap
// font carries the glyph. Wide glyphs keep the '?' fold because their bitmap
// font coverage arrives with the CJK follow-up, and symbols without a fold
// entry fall back to '?'.
const SCRIPT_PRINTABLE = /[\p{L}\p{N}\p{M}]/u;
/**
 * @param {number} codePoint
 */
function isAsciiOrLatin1(codePoint) {
    return (codePoint >= 0x20 && codePoint < 0x7f) || (codePoint >= 0xa0 && codePoint <= 0xff);
}

/**
 * Aggressive single-code-point ASCII fold via NFKD: compatibility forms
 * decompose, marks drop, and the ASCII/Latin-1 skeleton survives. Residual
 * punctuation routes back through the fold table. Undefined means no
 * printable form remains, so the caller falls back to '?'.
 * @param {string} ch - One Unicode character.
 */
function foldToAscii(ch) {
    const decomposed = ch.normalize('NFKD').replace(COMBINING_MARKS, '');
    if (decomposed === ch) {
        return undefined;
    }
    let out = '';
    for (const part of decomposed) {
        const codePoint = part.codePointAt(0);
        if (codePoint !== undefined && isAsciiOrLatin1(codePoint)) {
            out += part;
            continue;
        }
        const fold = CHAR_FOLD[part];
        if (fold === undefined) {
            return undefined;
        }
        out += fold;
    }
    return out;
}

/**
 * @param {number} codePoint - Box-drawing code point.
 */
function foldBoxDrawing(codePoint) {
    if (codePoint === 0x2502 || codePoint === 0x2503) {
        return '|';
    }
    if (codePoint === 0x2500 || codePoint === 0x2501) {
        return '-';
    }
    return '+';
}

/**
 * Fold one non-ASCII character: emoji and punctuation tables, box drawing
 * to ASCII, NFKD decomposition, glyphs the shape's font covers, decorative
 * emoji drop, '?' last resort. Wide code points keep the '?' fold until the
 * CJK font follow-up.
 * @param {string} ch - One Unicode character.
 * @param {number} codePoint - Its code point.
 * @param {import('./microfiche-raster.js').MicroficheFont | null} font - Parsed font for the shape, if loaded.
 */
function foldNonAscii(ch, codePoint, font) {
    const emoji = EMOJI_FOLD[ch];
    if (emoji !== undefined) {
        return emoji;
    }
    const fold = CHAR_FOLD[ch];
    if (fold !== undefined) {
        return fold;
    }
    if (codePoint >= 0x2500 && codePoint <= 0x257f) {
        return foldBoxDrawing(codePoint);
    }
    if (
        font !== null &&
        !isWideCodePoint(codePoint) &&
        !EMOJI_PICTOGRAPH.test(ch) &&
        font.glyphs.has(codePoint)
    ) {
        return ch;
    }
    const folded = foldToAscii(ch);
    if (folded !== undefined) {
        return folded;
    }
    if (EMOJI_PICTOGRAPH.test(ch) || UNRENDERABLE.test(ch)) {
        return null;
    }
    return '?';
}

/**
 * Strip ANSI sequences, collapse whitespace runs, and fold unsupported
 * symbols to printable ASCII. Box drawing maps to -|+ so tables survive,
 * kept Unicode prints through, decorative emoji drops, and unknown glyphs
 * become '?'.
 * @param {string} text - Raw snippet text.
 * @param {MicroficheNormalizeOptions} [options] - Font hint for coverage.
 */
function normalizeText(text, options = {}) {
    const font = getMicroficheFont(String(options.font ?? ''));
    const stripped = String(text).replace(ANSI_RE, '');
    const collapsed = stripped
        .replace(COLLAPSIBLE, (run) =>
            LINE_BREAK.test(run) ? NEWLINE_GLYPH : /[^\p{Cf}]/u.test(run) ? ' ' : '',
        )
        .replace(EDGE_RUNS, '');
    const out = [];
    for (const ch of collapsed) {
        const codePoint = ch.codePointAt(0);
        if (codePoint === undefined) {
            continue;
        }
        if (isAsciiOrLatin1(codePoint)) {
            out.push(ch);
            continue;
        }
        if (ch === DIM_ON || ch === DIM_OFF || ch === NEWLINE_GLYPH) {
            out.push(ch);
            continue;
        }
        if (
            SCRIPT_PRINTABLE.test(ch) &&
            !isWideCodePoint(codePoint) &&
            (font === null || font.glyphs.has(codePoint))
        ) {
            out.push(ch);
            continue;
        }
        const folded = foldNonAscii(ch, codePoint, font);
        if (folded === null) {
            continue;
        }
        out.push(folded);
    }
    return out.join('').replace(/ +/g, ' ').replace(EDGE_RUNS, '');
}

/**
 * Prepare text for printing: strip ANSI sequences, collapse whitespace,
 * fold unsupported symbols, keep renderable Unicode, drop decorative emoji.
 * @param {unknown} text - Raw snippet text; non-strings become ''.
 * @param {MicroficheNormalizeOptions} [options] - Font hint for glyph coverage.
 */
export function normalize(text, options = {}) {
    if (typeof text !== 'string') {
        return '';
    }
    return normalizeText(text, options);
}

/**
 * Wrap each maximal letter run that is a stopword in DIM_ON/DIM_OFF so it
 * prints dim. Spans already inside dim pass through, which keeps nested
 * archived tool output from terminating the enclosing span early.
 * @param {string} text - Normalized page text.
 */
function dimStopwords(text) {
    const parts = String(text).split(DIM_MARKER_SPLIT);
    let dim = false;
    let out = '';
    for (const part of parts) {
        if (part === DIM_ON) {
            dim = true;
            out += part;
        } else if (part === DIM_OFF) {
            dim = false;
            out += part;
        } else if (dim) {
            out += part;
        } else {
            out += part.replace(ALPHA_RUN, (word) =>
                STOPWORDS.has(word.toLowerCase()) ? DIM_ON + word + DIM_OFF : word,
            );
        }
    }
    return out;
}

// Microfiche layout: East Asian width, the glyph-rule and grid math shared by
// pagination capacity and the Canvas2D draw, and the explicit-knob shape,
// grid capacity, and word wrap that turn text into pages. Pure string and
// number math, no DOM.
// One range table shared by pagination geometry and glyph normalization so
// both agree on which characters take two cells.
const WIDE_RANGES = [
    [0x1100, 0x115f],
    [0x2e80, 0x2eff],
    [0x2f00, 0x2fdf],
    [0x3000, 0x303e],
    [0x3041, 0x33ff],
    [0x3400, 0x4dbf],
    [0x4e00, 0x9fff],
    [0xa000, 0xa4cf],
    [0xac00, 0xd7a3],
    [0xf900, 0xfaff],
    [0xfe30, 0xfe4f],
    [0xff00, 0xff60],
    [0xffe0, 0xffe6],
    [0x20000, 0x2fffd],
    [0x30000, 0x3fffd],
];

/**
 * @param {number} codePoint
 */
function isWideCodePoint(codePoint) {
    return WIDE_RANGES.some(([low, high]) => codePoint >= low && codePoint <= high);
}

/**
 * @typedef {object} MicroficheShape
 * @property {'5x8' | '8x8' | '6x12' | '8x13'} font - Bitmap cell family.
 * @property {number} cellWidth - Target cell advance in pixels.
 * @property {number} cellHeight - Target cell pitch in pixels.
 * @property {'bw' | 'sent'} variant - Ink: plain black or sentence hues.
 * @property {boolean} stopwordDim - Print stopwords in dim ink.
 * @property {1 | 2} columns - 1 is a row-major grid, 2 is newspaper columns.
 * @property {number} lineRepeat - Redundancy prints per text line.
 * @property {number} frameSize - Frame edge in pixels.
 */

/**
 * @typedef {object} MicroficheGeometry
 * @property {number} cols - Printable cells per row (per column for docs).
 * @property {number} rows - Printable text lines per frame.
 * @property {number} capacity - Grid cells per frame.
 * @property {number} repeat - Redundancy prints per text line.
 */

// Char cells between the two newspaper columns.
export const DOC_GUTTER = 3;

/**
 * @param {string} ch - One Unicode character.
 */
export function charCells(ch) {
    if (ch === DIM_ON || ch === DIM_OFF) {
        return 0;
    }
    const codePoint = ch.codePointAt(0);
    return codePoint !== undefined && isWideCodePoint(codePoint) ? 2 : 1;
}

/**
 * Straddle pad: a wide glyph never starts on the last cell of a row.
 * @param {number} cell - Candidate cell index.
 * @param {number} units - Cells the glyph occupies.
 * @param {number} cols - Cells per row (per column for docs).
 * @param {boolean} doc - Whether newspaper columns split the grid.
 */
function nextCell(cell, units, cols, doc) {
    if (units === 2 && cols >= 2 && (doc ? cell === cols - 1 : cell % cols === cols - 1)) {
        return cell + 1;
    }
    return cell;
}

/**
 * Grid capacity for one frame: columns of cellWidth by rows of cellHeight
 * and lineRepeat. Two columns split the grid around the gutter; each half
 * wraps independently, so capacity is twice one column. Degenerate frames
 * clamp to one printable cell so capacity and draw never divide by zero.
 * @param {MicroficheShape} shape - Resolved render shape.
 * @param {number} size - Frame edge in pixels.
 * @returns {MicroficheGeometry} Printable grid for the frame.
 */
export function frameGrid(shape, size = shape.frameSize) {
    const repeat = Math.max(1, Math.floor(shape.lineRepeat));
    const gridCols = Math.max(1, Math.floor(size / shape.cellWidth));
    const rows = Math.max(1, Math.floor(size / shape.cellHeight / repeat));
    const cols =
        shape.columns === 2 ? Math.max(1, Math.floor((gridCols - DOC_GUTTER) / 2)) : gridCols;
    const capacity = shape.columns === 2 ? 2 * cols * rows : cols * rows;
    return { cols, rows, capacity, repeat };
}

/**
 * @typedef {object} MicrofichePageSplit
 * @property {string[]} imageTexts - Pages bound for image frames.
 * @property {string[]} rawTexts - Pages kept as text; pagination never slices, so this stays empty.
 */

/**
 * Read the render shape from the explicit knob keys only. Preset selectors,
 * retention caps, and keep-raw counts never reach the renderer, so custom
 * knob combinations stay preset-agnostic.
 * @param {Record<string, unknown>} settings
 * @returns {MicroficheShape} Resolved render shape.
 */
export function resolveMicroficheShape(settings) {
    const source = settings ?? {};
    return {
        font: /** @type {MicroficheShape['font']} */ (source.microficheFont),
        cellWidth: /** @type {number} */ (source.microficheCellWidth),
        cellHeight: /** @type {number} */ (source.microficheCellHeight),
        variant: /** @type {MicroficheShape['variant']} */ (source.microficheVariant),
        stopwordDim: /** @type {boolean} */ (source.microficheStopwordDim),
        columns: /** @type {MicroficheShape['columns']} */ (source.microficheColumns),
        lineRepeat: /** @type {number} */ (source.microficheLineRepeat),
        frameSize: /** @type {number} */ (source.microficheFrameSize),
    };
}

/**
 * Total grid cells a string occupies, ignoring wrap and pads.
 * @param {string} text
 */
function cellLength(text) {
    let cells = 0;
    for (const ch of text) {
        cells += charCells(ch);
    }
    return cells;
}

/**
 * Longest prefix of text fitting width cells, at least one character.
 * @param {string} text
 * @param {number} width
 */
function sliceCells(text, width) {
    let cells = 0;
    let out = '';
    let placed = false;
    for (const ch of text) {
        const size = charCells(ch);
        if (placed && cells + size > width) {
            break;
        }
        out += ch;
        cells += size;
        if (size > 0) {
            placed = true;
        }
    }
    return out;
}

/**
 * Index of the last page break before end: a sentence period or a newline
 * boundary. Page Split never aligns to messages, so a message may span pages.
 * @param {string[]} chars - Characters of the normalized text.
 * @param {number} start - First character of the current page.
 * @param {number} end - First character that overflows the page.
 */
function lastPageBreak(chars, start, end) {
    for (let index = end - 1; index >= start; index -= 1) {
        const ch = chars[index];
        if (ch === '.' || ch === NEWLINE_GLYPH) {
            return index;
        }
    }
    return -1;
}

/**
 * Split text into pages of at most capacity grid cells, inserting a one-cell
 * pad before a wide glyph that would straddle the right edge. Pages are
 * contiguous substrings, so joining them reproduces the input exactly. A page
 * ends after the last `.` or newline that fits, and hard-cuts only when the
 * page holds neither, which keeps page breaks inside messages.
 * @param {string} text - Normalized text.
 * @param {number} capacity - Grid cells per page.
 * @param {number} cols - Cells per row, for the straddle pad.
 */
function paginateCells(text, capacity, cols) {
    const chars = [...text];
    const pages = [];
    let start = 0;
    while (start < chars.length) {
        let cell = 0;
        let hasCell = false;
        let index = start;
        for (; index < chars.length; index += 1) {
            const size = charCells(chars[index] ?? '');
            if (size === 0) {
                continue;
            }
            const at = nextCell(cell, size, cols, false);
            if (hasCell && at + size > capacity) {
                break;
            }
            cell = at + size;
            hasCell = true;
        }
        let cut = index;
        if (index < chars.length) {
            const boundary = lastPageBreak(chars, start, index);
            if (boundary >= start) {
                cut = boundary + 1;
                // The space after a sentence stays on the finished page so
                // the next page starts on its first glyph.
                if (cut < index && chars[cut] === ' ') {
                    cut += 1;
                }
            }
        }
        if (hasCell) {
            pages.push(chars.slice(start, cut).join(''));
        }
        start = cut;
    }
    return pages;
}

/**
 * Split text after every newline glyph so a message boundary always ends a
 * wrapped line. Zero-width ink toggles are not line breaks; only the glyph is.
 * @param {string} text - Normalized text.
 */
function newlineChunks(text) {
    const chunks = [];
    let current = '';
    for (const ch of text) {
        current += ch;
        if (ch === NEWLINE_GLYPH) {
            chunks.push(current);
            current = '';
        }
    }
    if (current) {
        chunks.push(current);
    }
    return chunks;
}

/**
 * Greedy word wrap with no mid-word breaks; overlong words hard-split at
 * the column width. A newline glyph ends its line so page breaks can fall on
 * message boundaries. Zero-width dim toggles count toward word length here,
 * but serialized text keeps them at word boundaries, so drift stays tiny.
 * @param {string} text - Normalized text.
 * @param {number} width - Column width in cells.
 */
function wrapLines(text, width) {
    const lines = [];
    let current = '';
    let currentCells = 0;
    const flush = () => {
        if (current) {
            lines.push(current);
            current = '';
            currentCells = 0;
        }
    };
    for (const chunk of newlineChunks(text)) {
        for (const token of chunk.split(/\s+/)) {
            if (token.length === 0) {
                continue;
            }
            let word = token;
            let wordCells = cellLength(word);
            while (wordCells > width) {
                flush();
                const head = sliceCells(word, width);
                lines.push(head);
                word = word.slice(head.length);
                wordCells = cellLength(word);
            }
            if (!current) {
                current = word;
                currentCells = wordCells;
            } else if (currentCells + 1 + wordCells <= width) {
                current += ` ${word}`;
                currentCells += 1 + wordCells;
            } else {
                flush();
                current = word;
                currentCells = wordCells;
            }
        }
        flush();
    }
    return lines;
}

/**
 * Index of the last line that ends a page break, or end when none does.
 * A line ending in `.` or a newline glyph keeps the next page on a natural
 * boundary; hard-cutting at the row count remains the fallback.
 * @param {string[]} lines - Wrapped lines.
 * @param {number} start - First line of the current page.
 * @param {number} end - First line past the page's row capacity.
 */
function docPageBreak(lines, start, end) {
    for (let index = end; index > start; index -= 1) {
        const line = lines[index - 1] ?? '';
        if (line.endsWith('.') || line.endsWith(NEWLINE_GLYPH)) {
            return index;
        }
    }
    return end;
}

/**
 * Paginate normalized text for a newspaper shape: wrap once at the column
 * width, then slice lines into pages of 2 * rows. A page ends after the last
 * line that ends a sentence or a newline, so a message may span two pages
 * without forcing page alignment.
 * @param {string} normalized
 * @param {MicroficheGeometry} geo - Frame grid.
 */
function docPages(normalized, geo) {
    const lines = wrapLines(normalized, geo.cols);
    const perPage = 2 * geo.rows;
    const pages = [];
    let offset = 0;
    while (offset < lines.length) {
        const end = Math.min(lines.length, offset + perPage);
        const cut = end < lines.length ? docPageBreak(lines, offset, end) : end;
        pages.push(lines.slice(offset, cut).join('\n'));
        offset = cut;
    }
    return pages;
}

/**
 * Paginate already image-bound snippet texts: normalize each, join in
 * chronological order, paginate to frame capacity, then stopword-dim after
 * pagination so capacity math never sees the zero-width markers. Emits
 * strings only; the Canvas2D slice turns each into a { dataUrl, text } page.
 * The plan owns the image cap, so this returns every page.
 * @param {string[]} textsToImages - Snippet texts bound for image frames.
 * @param {MicroficheShape} shape - Resolved render shape.
 * @returns {MicrofichePageSplit} Page texts for images; rawTexts is empty here.
 */
export function buildMicrofichePageTexts(textsToImages, shape) {
    const source = Array.isArray(textsToImages) ? textsToImages : [];
    const joined = normalize(source.filter((text) => typeof text === 'string').join('\n'), {
        font: shape.font,
    });
    if (!joined) {
        return { imageTexts: [], rawTexts: [] };
    }
    const geo = frameGrid(shape, shape.frameSize);
    const rawPages =
        shape.columns === 2 ? docPages(joined, geo) : paginateCells(joined, geo.capacity, geo.cols);
    // A dim span cut by a page edge must reopen on the next page, or the
    // remainder of that page prints bright. Track it across pages here.
    let dimOpen = false;
    const paged = rawPages.map((page) => {
        const carried = dimOpen ? `${DIM_ON}${page}` : page;
        dimOpen = carried.lastIndexOf(DIM_ON) > carried.lastIndexOf(DIM_OFF);
        return shape.stopwordDim ? dimStopwords(carried) : carried;
    });
    return { imageTexts: paged, rawTexts: [] };
}

// Microfiche Canvas2D renderer: pure grid layout, host-free raster seeding.
// Same state machine as the native frame printer (ported ideas only): one
// layout walk feeds both the height measure and the painter, so capacity math
// and drawing cannot disagree. Row-major grid or two newspaper columns.
// Newline runs print as NEWLINE_GLYPH, the one full-ink cell normalization
// emits.

// Six dark sentence hues for the sent variant (values from the native indexed
// palette: HLS l=0.22 s=0.95, h in {0, .08, .3, .5, .62, .78}).
const SENTENCE_HUES = ['#6d0202', '#6d3502', '#186d02', '#026d6d', '#02206d', '#4b026d'];
const DIM_INK = '#808080';
const BLACK_INK = '#000000';
const REPEAT_BAND = '#fff7c2';

// Vision processors reject tiny frames, so short pages pad to this height.
const MIN_FRAME_HEIGHT = 64;

/**
 * @param {string} ch - One Unicode character.
 * @param {string | undefined} next - Following character, if any.
 * @param {boolean} doc - Whether newspaper columns also end sentences on newline.
 */
function endsSentence(ch, next, doc) {
    if (ch !== '.' && ch !== '!' && ch !== '?') {
        return false;
    }
    return next === undefined || next === ' ' || next === NEWLINE_GLYPH || (doc && next === '\n');
}

/**
 * @typedef {object} MicroficheLaidCell
 * @property {string} ch - Character to print in this cell.
 * @property {string} ink - CSS ink for the glyph.
 * @property {number} x - Pixel x origin of the cell.
 * @property {number} row - Text row band the glyph prints on.
 */

/**
 * @typedef {object} MicroficheDrawnPage
 * @property {number} width - Canvas width in pixels.
 * @property {number} height - Canvas height in pixels.
 * @property {MicroficheLaidCell[]} cells - Laid-out cells in draw order.
 */

/**
 * @typedef {object} MicroficheLayout
 * @property {MicroficheLaidCell[]} cells - Laid-out cells in draw order.
 * @property {boolean} doc - Whether newspaper columns split the grid.
 * @property {boolean} blackInk - Whether the shape prints plain black ink.
 * @property {number} cols - Printable cells per row (per column for docs).
 * @property {number} rows - Printable text lines per frame.
 * @property {number} cellWidth - Target cell advance in pixels.
 * @property {boolean} dim - Whether dim ink is active.
 * @property {number} sentence - Sentence hue index.
 * @property {number} cursor - Next cell index.
 * @property {number} line - Current doc line.
 * @property {string} [next] - Following character, if any.
 */
/**
 * Resolve the ink for one glyph before it advances the sentence count.
 * @param {MicroficheLayout} layout - Mutable layout walk.
 * @param {string} ch - Current character.
 */
function takeInk(layout, ch) {
    const ink = layout.dim
        ? DIM_INK
        : layout.blackInk
          ? BLACK_INK
          : (SENTENCE_HUES[layout.sentence % SENTENCE_HUES.length] ?? BLACK_INK);
    if (endsSentence(ch, layout.next, layout.doc)) {
        layout.sentence += 1;
    }
    return ink;
}

/**
 * Place one glyph: row-major grids pad wide glyphs off row edges and stop
 * at capacity; newspaper columns clip past the column width instead.
 * @param {MicroficheLayout} layout - Mutable layout walk.
 * @param {string} ch - Character to place.
 * @param {string} ink - CSS ink for the glyph.
 */
function placeCell(layout, ch, ink) {
    const units = charCells(ch);
    const cell = nextCell(layout.cursor, units, layout.cols, layout.doc);
    layout.cursor = cell + units;
    if (layout.doc) {
        if (layout.cursor > layout.cols) {
            return true;
        }
        const column = Math.floor(layout.line / layout.rows);
        const row = layout.line - column * layout.rows;
        layout.cells.push({
            ch,
            ink,
            x: (column * (layout.cols + DOC_GUTTER) + cell) * layout.cellWidth,
            row,
        });
        return true;
    }
    if (cell >= layout.cols * layout.rows) {
        return false;
    }
    const row = Math.floor(cell / layout.cols);
    layout.cells.push({ ch, ink, x: (cell - row * layout.cols) * layout.cellWidth, row });
    return true;
}

/**
 * Walk one page string into laid-out cells: dim toggles flip ink without a
 * cell, sent ink advances past a terminator plus space, wide glyphs pad off
 * row and column edges, and doc lines past the second column drop.
 * @param {string} pageText - Normalized page string with ink toggles.
 * @param {import('./microfiche-raster.js').MicroficheShape} shape - Render shape.
 * @param {number} cols - Printable cells per row (per column for docs).
 * @param {number} rows - Printable text lines per frame.
 */
function layoutPage(pageText, shape, cols, rows) {
    /** @type {MicroficheLayout} */
    const layout = {
        cells: [],
        doc: shape.columns === 2,
        blackInk: shape.variant !== 'sent',
        cols,
        rows,
        cellWidth: shape.cellWidth,
        dim: false,
        sentence: 0,
        cursor: 0,
        line: 0,
    };
    const chars = [...pageText];
    for (let index = 0; index < chars.length; index += 1) {
        const ch = chars[index] ?? '';
        if (ch === DIM_ON || ch === DIM_OFF) {
            layout.dim = ch === DIM_ON;
            continue;
        }
        if (layout.doc && ch === '\n') {
            layout.line += 1;
            layout.cursor = 0;
            if (layout.line >= rows * 2) {
                break;
            }
            continue;
        }
        layout.next = chars[index + 1];
        if (!placeCell(layout, ch, takeInk(layout, ch))) {
            break;
        }
    }
    const lastRow = layout.cells.length > 0 ? (layout.cells[layout.cells.length - 1]?.row ?? 0) : 0;
    const usedRows = layout.doc
        ? Math.min(rows, layout.line + 1)
        : layout.cells.length > 0
          ? Math.min(rows, lastRow + 1)
          : 1;
    return { cells: layout.cells, usedRows };
}

/**
 * Blit one glyph's bitmask rows at (`left`, `top`). One fillRect per set
 * pixel keeps the palette ink exact; rows and columns outside the canvas are
 * skipped so oversized glyphs clip without a path.
 * @param {{ ctx: { fillStyle: string, fillRect: (x: number, y: number, w: number, h: number) => void }, glyph: import('./microfiche-raster.js').MicroficheGlyph, left: number, top: number, width: number, height: number }} options - Blit target, glyph, and canvas bounds.
 */
function blitGlyph({ ctx, glyph, left, top, width, height }) {
    for (let row = 0; row < glyph.rows.length; row += 1) {
        const bits = glyph.rows[row] ?? 0;
        if (bits === 0) {
            continue;
        }
        const y = top + row;
        if (y < 0 || y >= height) {
            continue;
        }
        for (let column = 0; column < glyph.width; column += 1) {
            if ((bits & (0x80 >> column)) === 0) {
                continue;
            }
            const x = left + column;
            if (x >= 0 && x < width) {
                ctx.fillRect(x, y, 1, 1);
            }
        }
    }
}

/**
 * Draw one normalized page string on an injected canvas. The canvas factory
 * keeps this module host-free: the browser passes document-backed creation
 * while tests record calls. Glyphs blit from the parsed bitmap font at natural
 * size with the baseline at the font ascent from each cell top, so taller
 * cells pad below the baseline. Height hugs the printed rows with a 64px
 * floor.
 * @param {string} pageText - Normalized page string with ink toggles.
 * @param {import('./microfiche-raster.js').MicroficheShape} shape - Render shape.
 * @param {(width: number, height: number) => { canvas: { width: number, height: number, toDataURL: (mime?: string) => string }, ctx: { fillStyle: string, fillRect: (x: number, y: number, w: number, h: number) => void } }} canvasFactory - Injected canvas source.
 * @returns {MicroficheDrawnPage} Canvas size plus laid-out cells.
 */
export function drawMicrofichePage(pageText, shape, canvasFactory) {
    const { cols, rows, repeat } = frameGrid(shape);
    const { cells, usedRows } = layoutPage(pageText, shape, cols, rows);
    const contentHeight = usedRows * repeat * shape.cellHeight;
    const height = Math.max(MIN_FRAME_HEIGHT, contentHeight);
    const { canvas, ctx } = canvasFactory(shape.frameSize, height);
    const font = getMicroficheFont(shape.font);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, shape.frameSize, height);
    // Copies after the first sit on a pale highlight band (redundancy coding).
    if (repeat > 1) {
        ctx.fillStyle = REPEAT_BAND;
        for (let row = 0; row < usedRows; row += 1) {
            for (let copy = 1; copy < repeat; copy += 1) {
                const bandTop = (row * repeat + copy) * shape.cellHeight;
                if (bandTop < contentHeight) {
                    ctx.fillRect(0, bandTop, shape.frameSize, shape.cellHeight);
                }
            }
        }
    }
    for (const cell of cells) {
        for (let copy = 0; copy < repeat; copy += 1) {
            const cellTop = (cell.row * repeat + copy) * shape.cellHeight;
            if (cellTop >= contentHeight) {
                continue;
            }
            if (cell.ch === NEWLINE_GLYPH) {
                ctx.fillStyle = BLACK_INK;
                ctx.fillRect(cell.x, cellTop, shape.cellWidth, shape.cellHeight);
                continue;
            }
            if (font === null) {
                continue;
            }
            const glyph = font.glyphs.get(cell.ch.codePointAt(0) ?? -1);
            if (glyph === undefined || glyph.rows.length === 0) {
                continue;
            }
            ctx.fillStyle = cell.ink;
            const left = cell.x + glyph.xOffset;
            const top = cellTop + font.ascent - glyph.height - glyph.yOffset;
            blitGlyph({
                ctx,
                glyph,
                left,
                top,
                width: canvas.width,
                height: canvas.height,
            });
        }
    }
    return { width: canvas.width, height: canvas.height, cells };
}
