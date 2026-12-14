import { readFileSync } from 'node:fs';

import { beforeAll, describe, expect, it } from 'vitest';

import { DIM_OFF, DIM_ON, normalize } from '../src/core/microfiche-normalize.js';
import { DOC_GUTTER, charCells, frameGrid, nextCell } from '../src/core/microfiche-layout.js';
import { buildMicrofichePageTexts } from '../src/core/microfiche-layout.js';
import {
    MICROFICHE_FONT_FILES,
    MICROFICHE_FONT_NAMES,
    parseMicroficheFont,
} from '../src/core/microfiche-fonts.js';
import { renderMicrofichePages } from '../src/core/microfiche-pages.js';
import { drawMicrofichePage } from '../src/core/microfiche-render.js';
import { installTestMicroficheFonts } from './test-helpers.js';
import { geminiShape, glyphPixels, makeFakeFactory } from './helpers/microfiche-fixtures.js';

// Font bits, the frame table, and the draw walk agree cell-for-cell. Appearance
// assertions pin the visible blit structure only; PNG bytes are never compared.

beforeAll(() => {
    installTestMicroficheFonts();
});

const FONT_DIR = new URL('../fonts/', import.meta.url);
const parsed = new Map();

function loadFont(name) {
    if (!parsed.has(name)) {
        const source = readFileSync(new URL(MICROFICHE_FONT_FILES[name], FONT_DIR), 'utf8');
        parsed.set(name, parseMicroficheFont(name, source));
    }
    return parsed.get(name);
}

describe('parseMicroficheFont', () => {
    it('loads every bundled font with usable Latin glyphs', () => {
        for (const name of MICROFICHE_FONT_NAMES) {
            const font = loadFont(name);
            expect(font.cellWidth).toBeGreaterThan(0);
            expect(font.cellHeight).toBeGreaterThan(0);
            expect(font.glyphs.get(65).rows.some((row) => row !== 0)).toBe(true);
        }
    });

    it('parses BDF metrics and glyph bits from CRLF source', () => {
        const bdf = [
            'STARTFONT 2.1',
            'FONTBOUNDINGBOX 5 8 0 -1',
            'FONT_ASCENT 7',
            'STARTCHAR A',
            'ENCODING 65',
            'BBX 5 8 0 -1',
            'BITMAP',
            '00',
            '60',
            '90',
            '90',
            'F0',
            '90',
            '90',
            '00',
            'ENDCHAR',
            'ENDFONT',
        ].join('\r\n');
        const font = parseMicroficheFont('5x8', bdf);
        expect(font).toMatchObject({ cellWidth: 5, cellHeight: 8, ascent: 7 });
        expect(font.glyphs.get(0x41)).toEqual({
            width: 5,
            height: 8,
            xOffset: 0,
            yOffset: -1,
            rows: [0x00, 0x60, 0x90, 0x90, 0xf0, 0x90, 0x90, 0x00],
        });
    });

    it('parses HEX code points and bitmap rows from CRLF source', () => {
        const font = parseMicroficheFont('8x8', '00041:183C66667E666600\r\n');
        expect(font).toMatchObject({ cellWidth: 8, cellHeight: 8, ascent: 7 });
        expect(font.glyphs.get(0x41)).toEqual({
            width: 8,
            height: 8,
            xOffset: 0,
            yOffset: -1,
            rows: [0x18, 0x3c, 0x66, 0x66, 0x7e, 0x66, 0x66, 0x00],
        });
    });
});

function stripDimMarkers(text) {
    return String(text).split(DIM_ON).join('').split(DIM_OFF).join('');
}

const EDGE_CORPUS = [
    'abcDEFghiJKLmnoPQR',
    'abcdefg界hijklmno界',
    '界界界abc界界',
    `pre${DIM_ON}dim span inside${DIM_OFF}post`,
    'first line\n\nsecond line\r\nthird line',
    '0123456789 9876543210',
    '尾末界wide象形字 more ascii',
    `x${DIM_ON}y${DIM_OFF}z and ${DIM_ON}late dim${DIM_OFF}`,
].join('\n');

const CONTIGUOUS_CORPUS = `abc界def${DIM_ON}dim${DIM_OFF}ghi${'界'.repeat(3)}jklmno0123456789`;

describe('microfiche text geometry', () => {
    it('computes the one-column frame grid', () => {
        expect(frameGrid(geminiShape(), 2048)).toEqual({
            cols: 256,
            rows: 93,
            capacity: 23808,
            repeat: 1,
        });
    });

    it('splits two columns around the shared gutter', () => {
        expect(frameGrid(geminiShape({ columns: 2 }), 2048)).toEqual({
            cols: 126,
            rows: 93,
            capacity: 23436,
            repeat: 1,
        });
    });

    it('divides rows by the floored line repeat', () => {
        expect(frameGrid(geminiShape({ lineRepeat: 2 }), 2048)).toEqual({
            cols: 256,
            rows: 46,
            capacity: 11776,
            repeat: 2,
        });
    });

    it('clamps a degenerate frame to a one-cell grid', () => {
        expect(frameGrid(geminiShape(), 0)).toEqual({
            cols: 1,
            rows: 1,
            capacity: 1,
            repeat: 1,
        });
        expect(frameGrid(geminiShape({ columns: 2 }), 0)).toEqual({
            cols: 1,
            rows: 1,
            capacity: 2,
            repeat: 1,
        });
    });

    it('counts narrow, wide, and zero-width characters', () => {
        expect(charCells('a')).toBe(1);
        expect(charCells('界')).toBe(2);
        expect(charCells(DIM_ON)).toBe(0);
        expect(charCells(DIM_OFF)).toBe(0);
    });

    it('pads a wide glyph off a row edge in grids and newspaper columns', () => {
        expect(nextCell(4, 2, 6, false)).toBe(4);
        expect(nextCell(5, 2, 6, false)).toBe(6);
        expect(nextCell(5, 1, 6, false)).toBe(5);
        expect(nextCell(5, 2, 1, false)).toBe(5);
        expect(nextCell(4, 2, 6, true)).toBe(4);
        expect(nextCell(5, 2, 6, true)).toBe(6);
    });
});

function assertCapacityMatchesDraw(shape, corpus) {
    const normalized = normalize(corpus, { font: shape.font });
    const result = buildMicrofichePageTexts([corpus], shape);
    expect(result.imageTexts.length).toBeGreaterThan(0);

    const geo = frameGrid(shape);
    const columnOffset = (geo.cols + DOC_GUTTER) * shape.cellWidth;
    const lastColumn = shape.columns === 2 ? 1 : 0;

    for (const pageText of result.imageTexts) {
        const glyphText = stripDimMarkers(pageText).split('\n').join('');
        const factory = makeFakeFactory();
        const drawn = drawMicrofichePage(pageText, shape, factory.canvasFactory);

        expect(drawn.cells.map((cell) => cell.ch).join('')).toBe(glyphText);
        const expectedCells = [...glyphText].reduce((sum, ch) => sum + charCells(ch), 0);
        expect(drawn.cells.length).toBe(expectedCells);

        for (const cell of drawn.cells) {
            const units = charCells(cell.ch);
            const column = Math.floor(cell.x / columnOffset);
            const col = Math.round((cell.x - column * columnOffset) / shape.cellWidth);
            expect(column).toBeGreaterThanOrEqual(0);
            expect(column).toBeLessThanOrEqual(lastColumn);
            expect(col).toBeGreaterThanOrEqual(0);
            expect(col + units).toBeLessThanOrEqual(geo.cols);
            expect(cell.row).toBeGreaterThanOrEqual(0);
            expect(cell.row).toBeLessThan(geo.rows);
        }
    }

    return { normalized, result, geo };
}

describe('microfiche capacity and draw parity', () => {
    it('agrees cell-for-cell in a one-column grid', () => {
        const shape = geminiShape({ frameSize: 64 });
        assertCapacityMatchesDraw(shape, EDGE_CORPUS);
    });

    it('agrees cell-for-cell in two newspaper columns', () => {
        const shape = geminiShape({ columns: 2, frameSize: 64 });
        const { geo } = assertCapacityMatchesDraw(shape, EDGE_CORPUS);
        const secondColumnX = (geo.cols + DOC_GUTTER) * shape.cellWidth;
        const result = buildMicrofichePageTexts([EDGE_CORPUS], shape);
        const xs = [];
        for (const pageText of result.imageTexts) {
            const factory = makeFakeFactory();
            const drawn = drawMicrofichePage(pageText, shape, factory.canvasFactory);
            for (const cell of drawn.cells) {
                if (cell.x >= secondColumnX) {
                    xs.push(cell.x);
                }
            }
        }
        expect(xs.length).toBeGreaterThan(0);
        expect(Math.min(...xs)).toBe(secondColumnX);
    });

    it('reproduces the normalized input when pages join', () => {
        for (const columns of [1, 2]) {
            const shape = geminiShape({ columns, frameSize: 64 });
            const { normalized, result } = assertCapacityMatchesDraw(shape, CONTIGUOUS_CORPUS);
            expect(stripDimMarkers(result.imageTexts.join('').split('\n').join(''))).toBe(
                stripDimMarkers(normalized),
            );
        }
    });
});

describe('microfiche draw appearance', () => {
    it('draws through the injected factory with a hugging height and a 64px floor', () => {
        const shortFactory = makeFakeFactory();
        const short = drawMicrofichePage('Hi', geminiShape(), shortFactory.canvasFactory);
        expect(short.width).toBe(2048);
        expect(short.height).toBe(64);
        expect(shortFactory.canvases[0].width).toBe(2048);
        expect(shortFactory.canvases[0].height).toBe(64);
        expect(typeof document).toBe('undefined');

        const tallFactory = makeFakeFactory();
        const tallText = `A${'.'.repeat(600)}`;
        const tall = drawMicrofichePage(tallText, geminiShape(), tallFactory.canvasFactory);
        expect(tall.height).toBeGreaterThan(64);
    });

    it('blits natural-size glyph bits at the font ascent from the cell top', () => {
        // 5x8 'a' BITMAP rows 00 00 00 70 90 90 70 00, ascent 7, height 8,
        // yOffset -1, so the glyph top lands on the cell top and row 3 prints
        // at y 3 in black ink.
        const shape = geminiShape({
            font: '5x8',
            cellWidth: 5,
            cellHeight: 8,
            frameSize: 64,
        });
        const factory = makeFakeFactory();
        const drawn = drawMicrofichePage('a', shape, factory.canvasFactory);
        expect(drawn.cells.map((cell) => cell.ch)).toEqual(['a']);
        const pixels = glyphPixels(factory);
        expect(pixels.map(({ x, y }) => ({ x, y }))).toEqual([
            { x: 1, y: 3 },
            { x: 2, y: 3 },
            { x: 3, y: 3 },
            { x: 0, y: 4 },
            { x: 3, y: 4 },
            { x: 0, y: 5 },
            { x: 3, y: 5 },
            { x: 1, y: 6 },
            { x: 2, y: 6 },
            { x: 3, y: 6 },
        ]);
        expect(new Set(pixels.map((pixel) => pixel.fillStyle))).toEqual(new Set(['#000000']));
    });

    it('keeps natural size and pads below the baseline on a taller cell', () => {
        const shape = geminiShape({ font: '8x13', cellWidth: 11, cellHeight: 16, frameSize: 64 });
        const factory = makeFakeFactory();
        drawMicrofichePage('A', shape, factory.canvasFactory);
        const pixels = glyphPixels(factory);
        expect(new Set(pixels.map((pixel) => pixel.y))).toEqual(
            new Set([2, 3, 4, 5, 6, 7, 8, 9, 10]),
        );
        expect(Math.max(...pixels.map((pixel) => pixel.x))).toBe(6);
        expect(pixels.every((pixel) => pixel.x <= 7)).toBe(true);
    });

    it('blits the worked-example Cyrillic page from 8x13 bits', () => {
        const shape = geminiShape({ font: '8x13', cellWidth: 11, cellHeight: 16, frameSize: 1568 });
        const source = 'Вова$$засмотрелся$$на$$ее';
        const result = buildMicrofichePageTexts([source], shape);
        expect(result.imageTexts).toEqual([source]);

        const factory = makeFakeFactory();
        const drawn = drawMicrofichePage(result.imageTexts[0], shape, factory.canvasFactory);
        expect(drawn.cells.map((cell) => cell.ch).join('')).toBe(source);
        const pixels = glyphPixels(factory);
        expect(pixels.length).toBeGreaterThan(0);
        const maxX = Math.max(...pixels.map((pixel) => pixel.x));
        expect(maxX).toBeLessThan(shape.frameSize);
        expect(factory.calls.some((call) => call.type === 'fillText')).toBe(false);
    });

    it('paints a full-block cell as one solid cell rect', () => {
        const shape = geminiShape({ frameSize: 64, cellWidth: 8, cellHeight: 22 });
        const factory = makeFakeFactory();
        drawMicrofichePage('█', shape, factory.canvasFactory);
        expect(
            factory.calls.filter(
                (call) => call.type === 'fillRect' && call.fillStyle === '#000000',
            ),
        ).toEqual([{ type: 'fillRect', x: 0, y: 0, w: 8, h: 22, fillStyle: '#000000', page: 0 }]);
    });

    it('skips a cell whose code point has no glyph in the shape font', () => {
        const shape = geminiShape({ font: '8x13', cellWidth: 11, cellHeight: 16, frameSize: 64 });
        const factory = makeFakeFactory();
        const drawn = drawMicrofichePage('界', shape, factory.canvasFactory);
        expect(drawn.cells.map((cell) => cell.ch)).toEqual(['界']);
        expect(glyphPixels(factory)).toEqual([]);
    });

    it('places every glyph at its grid x and row y', () => {
        const shape = geminiShape({ frameSize: 64 });
        const factory = makeFakeFactory();
        drawMicrofichePage('abcdefghij', shape, factory.canvasFactory);
        const pixels = glyphPixels(factory);
        const firstRow = new Set(
            pixels.filter((pixel) => pixel.y < 22).map((pixel) => Math.floor(pixel.x / 8)),
        );
        const secondRow = new Set(
            pixels.filter((pixel) => pixel.y >= 22).map((pixel) => Math.floor(pixel.x / 8)),
        );
        expect(firstRow).toEqual(new Set([0, 1, 2, 3, 4, 5, 6, 7]));
        expect(secondRow).toEqual(new Set([0, 1]));
    });

    it('cycles sentence hues only for the sent variant', () => {
        const text = 'Hello world. Again here.';
        const bwFactory = makeFakeFactory();
        drawMicrofichePage(text, geminiShape({ variant: 'bw' }), bwFactory.canvasFactory);
        const bwInks = new Set(glyphPixels(bwFactory).map((call) => call.fillStyle));
        expect(bwInks.size).toBe(1);

        const sentFactory = makeFakeFactory();
        drawMicrofichePage(text, geminiShape({ variant: 'sent' }), sentFactory.canvasFactory);
        const sentInks = new Set(glyphPixels(sentFactory).map((call) => call.fillStyle));
        expect(sentInks.size).toBeGreaterThan(1);
    });

    it('prints dim spans in dim ink', () => {
        // Cells: t 0, h 8, e 16, space 24, c 32, a 40, t 48.
        const factory = makeFakeFactory();
        drawMicrofichePage(`${DIM_ON}the${DIM_OFF} cat`, geminiShape(), factory.canvasFactory);
        const pixels = glyphPixels(factory);
        const dim = pixels.filter((pixel) => pixel.fillStyle === '#808080');
        expect(dim.length).toBeGreaterThan(0);
        expect(dim.every((pixel) => pixel.x < 24)).toBe(true);
        const bright = pixels.filter((pixel) => pixel.fillStyle !== '#808080');
        expect(bright.length).toBeGreaterThan(0);
        expect(bright.every((pixel) => pixel.x >= 32)).toBe(true);
    });

    it('paints a highlight band only when lines repeat', () => {
        const onceFactory = makeFakeFactory();
        drawMicrofichePage('Hello', geminiShape({ lineRepeat: 1 }), onceFactory.canvasFactory);
        expect(
            onceFactory.calls.some(
                (call) => call.type === 'fillRect' && call.fillStyle === '#fff7c2',
            ),
        ).toBe(false);

        const repeatFactory = makeFakeFactory();
        const repeatShape = geminiShape({ lineRepeat: 2, frameSize: 64 });
        drawMicrofichePage('Hello', repeatShape, repeatFactory.canvasFactory);
        const bands = repeatFactory.calls.filter(
            (call) => call.type === 'fillRect' && call.fillStyle === '#fff7c2',
        );
        expect(bands).toEqual([
            { type: 'fillRect', x: 0, y: 22, w: 64, h: 22, fillStyle: '#fff7c2', page: 0 },
        ]);
    });

    it('offsets the second newspaper column past the gutter', () => {
        const shape = geminiShape({ columns: 2, frameSize: 64 });
        const geo = frameGrid(shape);
        const secondColumnX = (geo.cols + DOC_GUTTER) * shape.cellWidth;
        const lines = [];
        for (let index = 0; index < geo.rows + 2; index += 1) {
            lines.push(`w${index}`);
        }
        const factory = makeFakeFactory();
        drawMicrofichePage(lines.join('\n'), shape, factory.canvasFactory);
        expect(glyphPixels(factory).some((call) => call.x >= secondColumnX)).toBe(true);
    });
});

describe('microfiche renderMicrofichePages', () => {
    it('keeps input order and calls toDataURL on the injected canvas', () => {
        const factory = makeFakeFactory();
        const pages = renderMicrofichePages(
            ['AAA first', 'BBB second'],
            geminiShape(),
            factory.canvasFactory,
        );
        expect(pages.map((page) => page.text)).toEqual(['AAA first', 'BBB second']);
        expect(factory.canvases.length).toBe(2);
        const dataCalls = factory.calls.filter((call) => call.type === 'toDataURL');
        expect(dataCalls.map((call) => call.mime)).toEqual(['image/png', 'image/png']);
        expect(dataCalls.map((call) => call.page)).toEqual([0, 1]);
        const glyphCalls = glyphPixels(factory);
        const firstPageLast = glyphCalls.map((call) => call.page).lastIndexOf(0);
        const secondPageFirst = glyphCalls.map((call) => call.page).indexOf(1);
        expect(firstPageLast).toBeGreaterThan(-1);
        expect(firstPageLast).toBeLessThan(secondPageFirst);
        for (const page of pages) {
            expect(typeof page.dataUrl).toBe('string');
        }
    });

    it.each([
        ['5x8', 'bw', false, 1, 1, 1568],
        ['5x8', 'sent', true, 2, 2, 2048],
        ['8x8', 'bw', true, 1, 2, 2048],
        ['8x8', 'sent', false, 2, 1, 1568],
        ['6x12', 'bw', false, 2, 2, 1568],
        ['6x12', 'sent', true, 1, 1, 2048],
        ['8x13', 'bw', true, 2, 1, 2048],
        ['8x13', 'sent', false, 1, 2, 1568],
    ])(
        'draws %s/%s dim=%s columns=%s repeat=%s frame=%s in order',
        (font, variant, stopwordDim, columns, lineRepeat, frameSize) => {
            const texts = ['A one two three', 'B four five six'];
            const factory = makeFakeFactory();
            const pages = renderMicrofichePages(
                texts,
                geminiShape({ font, variant, stopwordDim, columns, lineRepeat, frameSize }),
                factory.canvasFactory,
            );
            expect(pages.map((page) => page.text)).toEqual(texts);
            expect(factory.canvases.map(({ width }) => width)).toEqual([frameSize, frameSize]);
            for (const { height } of factory.canvases) {
                expect(height).toBeGreaterThan(0);
                expect(height).toBeLessThanOrEqual(frameSize);
            }
            expect(glyphPixels(factory).some((pixel) => pixel.page === 0)).toBe(true);
            expect(glyphPixels(factory).some((pixel) => pixel.page === 1)).toBe(true);
        },
    );
});
