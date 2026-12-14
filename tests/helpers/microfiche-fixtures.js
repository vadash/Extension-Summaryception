import { resolveMicroficheShape } from '../../src/core/microfiche-layout.js';

/** Preset knobs shared by the microfiche layout, policy, and page suites. */
export const GEMINI_KNOBS = {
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

/**
 * Resolve the shared Google-family shape with optional point overrides.
 * @param {Record<string, unknown>} [overrides]
 */
export function geminiShape(overrides = {}) {
    return { ...resolveMicroficheShape(GEMINI_KNOBS), ...overrides };
}

/**
 * Canvas factory that records every blit and toDataURL call per page.
 * @returns {{
 *     canvasFactory: (width: number, height: number) => { canvas: object, ctx: object },
 *     calls: Array<Record<string, unknown>>,
 *     canvases: Array<{ canvas: object, ctx: object, width: number, height: number }>,
 * }}
 */
export function makeFakeFactory() {
    const calls = [];
    const canvases = [];

    function canvasFactory(width, height) {
        const pageIndex = canvases.length;
        const ctx = {
            fillStyle: '#000000',
            fillRect(x, y, w, h) {
                calls.push({
                    type: 'fillRect',
                    x,
                    y,
                    w,
                    h,
                    fillStyle: ctx.fillStyle,
                    page: pageIndex,
                });
            },
        };
        const canvas = {
            width,
            height,
            toDataURL(mime) {
                calls.push({ type: 'toDataURL', mime, page: pageIndex });
                return `data:image/png;fake:page${pageIndex}:${width}x${height}`;
            },
        };
        canvases.push({ canvas, ctx, width, height });
        return { canvas, ctx };
    }

    return { canvasFactory, calls, canvases };
}

/**
 * @param {{ calls: Array<{ type: string, x?: number, y?: number, w?: number, h?: number, fillStyle?: string, page?: number }> }} factory
 * @returns {Array<{ x: number, y: number, fillStyle: string, page: number }>} One-pixel glyph blits.
 */
export function glyphPixels(factory) {
    return factory.calls
        .filter((call) => call.type === 'fillRect' && call.w === 1 && call.h === 1)
        .map(
            (call) =>
                /** @type {{ x: number, y: number, fillStyle: string, page: number }} */ (call),
        );
}
