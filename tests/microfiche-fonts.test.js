import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
    MICROFICHE_FONT_FILES,
    MICROFICHE_FONT_NAMES,
    parseMicroficheFont,
    supportedChars,
} from '../src/core/microfiche-fonts.js';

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
            expect(supportedChars(font, 'A simple line.')).toBe('A simple line.');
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

describe('microfiche font coverage', () => {
    it('keeps Cyrillic text covered by 6x12 and 8x13', () => {
        const cyrillic = 'Вова$$засмотрелся$$на$$ее';
        expect(supportedChars(loadFont('6x12'), cyrillic)).toBe(cyrillic);
        expect(supportedChars(loadFont('8x13'), cyrillic)).toBe(cyrillic);
    });

    it('reports CJK uncovered and drops it from the supported subset', () => {
        expect(supportedChars(loadFont('8x13'), 'Вова界')).toBe('Вова');
        expect(supportedChars(loadFont('6x12'), '界')).toBe('');
    });

    it('does not claim Cyrillic for the 5x8 and 8x8 fonts', () => {
        expect(supportedChars(loadFont('5x8'), 'Вова')).toBe('');
        expect(supportedChars(loadFont('8x8'), 'Вова')).toBe('');
    });

    it('keeps renderer control codes and Latin-1 coverage', () => {
        const text = '\n\u000e\u000f█é';
        expect(supportedChars(loadFont('8x8'), text)).toBe(text);
        expect(supportedChars(loadFont('5x8'), 'é界')).toBe('é');
    });
});
