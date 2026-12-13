import { beforeAll, describe, expect, it } from 'vitest';

import { DIM_OFF, DIM_ON, NEWLINE_GLYPH } from '../src/core/microfiche-normalize.js';
import {
    buildMicrofichePageTexts,
    resolveMicroficheShape,
} from '../src/core/microfiche-paginate.js';
import { buildMicroficheRawPlan, splitMicroficheTexts } from '../src/core/microfiche-policy.js';
import { hashMicroficheShape, selectSealedRegions } from '../src/core/microfiche-pages.js';
import { buildInjection } from '../src/core/memory-injection.js';
import { describeMicroficheBilling, estimateContextPreview } from '../src/core/token-budget.js';
import { makeRawChatSlice, installTestMicroficheFonts } from './test-helpers.js';

// Page strings and sealed-region selection stay independent of PNG rendering.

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

function googleShape(overrides = {}) {
    return { ...resolveMicroficheShape(GEMINI_KNOBS), ...overrides };
}

describe('microfiche region selection', () => {
    const sealed = {
        microfiche: { shape: {}, imageTexts: ['memory page'], rawTexts: [] },
        microficheRaw: { shape: {}, imageTexts: ['raw page'], rawTexts: [] },
    };

    it('always ships sealed memory and drops raw unless Old Chat Photos is on', () => {
        expect(selectSealedRegions(sealed, { microficheFrozenRawImages: false })).toEqual({
            microfiche: sealed.microfiche,
            microficheRaw: null,
        });
        expect(selectSealedRegions(sealed, { microficheFrozenRawImages: true })).toEqual({
            microfiche: sealed.microfiche,
            microficheRaw: sealed.microficheRaw,
        });
    });

    it('ships nothing before the writer seals', () => {
        expect(selectSealedRegions(null, {})).toEqual({ microfiche: null, microficheRaw: null });
    });
});

describe('microfiche frozen-raw plan', () => {
    const rawChat = makeRawChatSlice(9);
    const rawSettings = {
        ...GEMINI_KNOBS,
        memoryMode: 'microfiche',
        microficheGeometry: 'google',
        microficheKeepRaw: 0,
        microficheImageCap: 8,
        verbatimTokenBudget: 20000,
        queuedTokenBudget: 16000,
        microficheFrozenRawImages: true,
    };

    it('images the oldest raw pages with empty memory layers', () => {
        const injection = buildInjection([], rawSettings, null, { rawTexts: rawChat });
        expect(injection.microfiche).toBeNull();
        expect(injection.microficheRaw).not.toBeNull();
        expect(injection.microficheRaw.imageTexts.length).toBeGreaterThan(0);
    });

    it('leaves the memory plan unchanged when frozen raw imaging is on', () => {
        const layers = [[{ text: 'word '.repeat(500) }]];
        const withoutRaw = buildInjection(layers, rawSettings);
        const withRaw = buildInjection(layers, rawSettings, null, { rawTexts: rawChat });
        expect(withRaw.microfiche).toEqual(withoutRaw.microfiche);
        expect(withRaw.microficheRaw).not.toBeNull();
    });

    it('leaves the region off when the frozen-raw toggle is off', () => {
        const injection = buildInjection(
            [],
            { ...rawSettings, microficheFrozenRawImages: false },
            null,
            { rawTexts: rawChat },
        );
        expect(injection.microficheRaw).toBeNull();
    });

    it('images a short raw page when the cap has room', () => {
        const plan = buildMicroficheRawPlan(['short raw line'], rawSettings, {});
        expect(plan.imageTexts).toEqual(['short raw line']);
        expect(plan.rawTexts).toEqual([]);
    });

    it('bills raw image tokens from the one raw bucket', () => {
        const injection = buildInjection([], rawSettings, null, { rawTexts: rawChat });
        const images = injection.microficheRaw.imageTexts.length;
        const imageTokens = images * injection.microficheRaw.frameTokenEstimate;
        const billing = describeMicroficheBilling(injection, rawSettings);
        expect(billing.images).toBe(images);
        expect(billing.imageTokens).toBe(imageTokens);
        expect(billing.bucketAfterImages).toBe(36000 - imageTokens);
        const noImages = estimateContextPreview(rawSettings, null);
        const preview = estimateContextPreview(rawSettings, injection);
        expect(preview.rawChatMax).toBe(noImages.rawChatMax - imageTokens);
        expect(preview.mainMax).toBe(noImages.mainMax);
    });
});

describe('microfiche buildMicrofichePageTexts', () => {
    it('emits no image payloads, only page strings', () => {
        const split = splitMicroficheTexts(['alpha one', 'beta two', 'gamma three'], 1);
        const result = buildMicrofichePageTexts(split.imageTexts, googleShape());
        expect(result.imageTexts.length).toBe(1);
        expect(typeof result.imageTexts[0]).toBe('string');
        expect(JSON.stringify(result)).not.toContain('data:image');
        expect(JSON.stringify(result)).not.toContain('base64');
    });

    it('yields no pages for whitespace-only input', () => {
        expect(buildMicrofichePageTexts(['   '], googleShape())).toEqual({
            imageTexts: [],
            rawTexts: [],
        });
    });

    it('dims stopwords after pagination when the shape asks for it', () => {
        const result = buildMicrofichePageTexts(
            ['the cat sat'],
            googleShape({ stopwordDim: true }),
        );
        expect(result.imageTexts[0]).toContain(`${DIM_ON}the${DIM_OFF}`);
    });

    it('keeps narrow-script letters printable instead of folding them to ?', () => {
        const shape = googleShape({ font: '8x13', cellWidth: 11, cellHeight: 16 });
        const result = buildMicrofichePageTexts(['Вова$$засмотрелся$$на$$ее'], shape);
        expect(result.imageTexts.length).toBe(1);
        expect(result.imageTexts[0]).toBe('Вова$$засмотрелся$$на$$ее');
        expect(result.imageTexts[0]).not.toMatch(/\?{3}/);
    });

    it('folds a wide CJK glyph to ? until the CJK font follow-up', () => {
        const result = buildMicrofichePageTexts(['界'], googleShape());
        expect(result.imageTexts).toEqual(['?']);
    });

    it('folds a narrow-script letter the shape font does not cover', () => {
        const result = buildMicrofichePageTexts(['Вова'], googleShape());
        expect(result.imageTexts).toEqual(['????']);
    });
});

describe('microfiche page split', () => {
    const shape = googleShape({ frameSize: 64 });

    it('breaks a page after the last period before the capacity edge', () => {
        const result = buildMicrofichePageTexts(['aa. bbb ccc ddd eee'], shape);
        expect(result.imageTexts).toEqual(['aa. ', 'bbb ccc ddd eee']);
        expect(result.rawTexts).toEqual([]);
    });

    it('breaks a page after the newline glyph between messages', () => {
        const result = buildMicrofichePageTexts(['aaaa bbbb cccc', 'dddd eeee ffff'], shape);
        expect(result.imageTexts).toEqual([`aaaa bbbb cccc${NEWLINE_GLYPH}`, 'dddd eeee ffff']);
    });

    it('hard-cuts at capacity when no period or newline fits', () => {
        const result = buildMicrofichePageTexts(['a'.repeat(40)], shape);
        expect(result.imageTexts.map((page) => page.length)).toEqual([16, 16, 8]);
    });

    it('lets one message span pages and share a page with the next', () => {
        const result = buildMicrofichePageTexts(['x'.repeat(20), 'yy'], shape);
        expect(result.imageTexts).toEqual(['x'.repeat(16), `xxxx${NEWLINE_GLYPH}yy`]);
    });
});

describe('microfiche hashMicroficheShape', () => {
    it('covers geometry keys only', () => {
        const shape = googleShape();
        expect(hashMicroficheShape(shape)).toBe(hashMicroficheShape(googleShape()));
        expect(hashMicroficheShape(shape)).not.toBe(
            hashMicroficheShape(googleShape({ frameSize: 1568 })),
        );
        expect(hashMicroficheShape(shape)).not.toBe(
            hashMicroficheShape(googleShape({ variant: 'sent' })),
        );
        expect(hashMicroficheShape({ ...shape, frameTokenEstimate: 999 })).toBe(
            hashMicroficheShape(shape),
        );
        expect(hashMicroficheShape({ ...shape, frameTokenEstimate: 2450, imageBudget: 5 })).toBe(
            hashMicroficheShape(shape),
        );
    });
});
