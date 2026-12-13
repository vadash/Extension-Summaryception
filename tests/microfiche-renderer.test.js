import { beforeAll, describe, expect, it } from 'vitest';

import { renderMicrofichePages } from '../src/core/microfiche-pages.js';
import { resolveMicroficheShape } from '../src/core/microfiche-paginate.js';
import { installTestMicroficheFonts } from './test-helpers.js';

// Legibility parity only: this suite pins blit calls, page order, and canvas
// capture. It never compares PNG bytes, and the fake dataUrls below are
// deterministic placeholders, never reference raster output.

beforeAll(() => {
    installTestMicroficheFonts();
});

const GEMINI_KNOBS = {
    microficheFont: '8x8',
    microficheCellWidth: 8,
    microficheCellHeight: 22,
    microficheStretch: false,
    microficheVariant: 'bw',
    microficheStopwordDim: false,
    microficheColumns: 1,
    microficheLineRepeat: 1,
    microficheFrameSize: 2048,
};

function geminiShape(overrides = {}) {
    return { ...resolveMicroficheShape(GEMINI_KNOBS), ...overrides };
}

function makeFakeCanvas() {
    return {
        width: 0,
        height: 0,
        toDataURL(mime) {
            return `data:image/png;fake:${this.width}x${this.height}:${mime}`;
        },
    };
}

function makeFakeContext(calls, pageIndex) {
    const ctx = {
        fillStyle: '#000000',
        fillRect(x, y, w, h) {
            calls.push({ type: 'fillRect', x, y, w, h, fillStyle: ctx.fillStyle, page: pageIndex });
        },
    };
    return ctx;
}

/**
 * @param {{ calls: Array<{ type: string, x?: number, y?: number, w?: number, h?: number, fillStyle?: string, page?: number }> }} factory
 * @returns {Array<{ x: number, y: number, fillStyle: string, page: number }>} One-pixel glyph blits.
 */
function glyphPixels(factory) {
    return factory.calls
        .filter((call) => call.type === 'fillRect' && call.w === 1 && call.h === 1)
        .map(
            (call) =>
                /** @type {{ x: number, y: number, fillStyle: string, page: number }} */ (call),
        );
}

function makeFakeFactory() {
    const calls = [];
    const canvases = [];
    function canvasFactory(width, height) {
        const pageIndex = canvases.length;
        const canvas = makeFakeCanvas();
        canvas.width = width;
        canvas.height = height;
        const ctx = makeFakeContext(calls, pageIndex);
        canvas.toDataURL = (mime) => {
            calls.push({ type: 'toDataURL', mime, page: pageIndex });
            return `data:image/png;fake:page${pageIndex}:${canvas.width}x${canvas.height}`;
        };
        canvases.push({ canvas, ctx, width, height });
        return { canvas, ctx };
    }
    return { canvasFactory, calls, canvases };
}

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
