import { beforeAll, describe, expect, it } from 'vitest';

import { DIM_OFF, DIM_ON, NEWLINE_GLYPH } from '../src/core/microfiche-normalize.js';
import { buildMicrofichePageTexts } from '../src/core/microfiche-layout.js';
import {
    buildMicrofichePlan,
    buildMicroficheRawPlan,
    resolveMicroficheEffectiveCap,
    splitMicroficheTexts,
} from '../src/core/microfiche-policy.js';
import { hashMicroficheShape, selectSealedRegions } from '../src/core/microfiche-pages.js';
import { buildInjection } from '../src/core/memory-injection.js';
import { estimateTextTokens } from '../src/core/token-count.js';
import { describeMicroficheBilling, estimateContextPreview } from '../src/core/token-budget.js';
import { installTestMicroficheFonts, makeRawChatSlice } from './test-helpers.js';
import { GEMINI_KNOBS, geminiShape } from './helpers/microfiche-fixtures.js';

// Page strings, split policy, and sealed-region selection stay independent of
// PNG rendering.

beforeAll(() => {
    installTestMicroficheFonts();
});

const TINY = { ...GEMINI_KNOBS, microficheFrameSize: 64 };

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
        const result = buildMicrofichePageTexts(split.imageTexts, geminiShape());
        expect(result.imageTexts.length).toBe(1);
        expect(typeof result.imageTexts[0]).toBe('string');
        expect(JSON.stringify(result)).not.toContain('data:image');
        expect(JSON.stringify(result)).not.toContain('base64');
    });

    it('yields no pages for whitespace-only input', () => {
        expect(buildMicrofichePageTexts(['   '], geminiShape())).toEqual({
            imageTexts: [],
            rawTexts: [],
        });
    });

    it('dims stopwords after pagination when the shape asks for it', () => {
        const result = buildMicrofichePageTexts(
            ['the cat sat'],
            geminiShape({ stopwordDim: true }),
        );
        expect(result.imageTexts[0]).toContain(`${DIM_ON}the${DIM_OFF}`);
    });

    it('keeps narrow-script letters printable instead of folding them to ?', () => {
        const shape = geminiShape({ font: '8x13', cellWidth: 11, cellHeight: 16 });
        const result = buildMicrofichePageTexts(['Вова$$засмотрелся$$на$$ее'], shape);
        expect(result.imageTexts.length).toBe(1);
        expect(result.imageTexts[0]).toBe('Вова$$засмотрелся$$на$$ее');
        expect(result.imageTexts[0]).not.toMatch(/\?{3}/);
    });

    it('folds a wide CJK glyph to ? until the CJK font follow-up', () => {
        const result = buildMicrofichePageTexts(['界'], geminiShape());
        expect(result.imageTexts).toEqual(['?']);
    });

    it('folds a narrow-script letter the shape font does not cover', () => {
        const result = buildMicrofichePageTexts(['Вова'], geminiShape());
        expect(result.imageTexts).toEqual(['????']);
    });
});

describe('microfiche page split', () => {
    const shape = geminiShape({ frameSize: 64 });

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
        const shape = geminiShape();
        expect(hashMicroficheShape(shape)).toBe(hashMicroficheShape(geminiShape()));
        expect(hashMicroficheShape(shape)).not.toBe(
            hashMicroficheShape(geminiShape({ frameSize: 1568 })),
        );
        expect(hashMicroficheShape(shape)).not.toBe(
            hashMicroficheShape(geminiShape({ variant: 'sent' })),
        );
        expect(hashMicroficheShape({ ...shape, frameTokenEstimate: 999 })).toBe(
            hashMicroficheShape(shape),
        );
        expect(hashMicroficheShape({ ...shape, frameTokenEstimate: 2450, imageBudget: 5 })).toBe(
            hashMicroficheShape(shape),
        );
    });
});

describe('microfiche splitMicroficheTexts', () => {
    it('sends the oldest to images and keeps the newest K raw', () => {
        expect(splitMicroficheTexts(['a', 'b', 'c', 'd'], 2)).toEqual({
            imageTexts: ['a', 'b'],
            rawTexts: ['c', 'd'],
        });
    });

    it('sends everything to images when keepRaw is 0', () => {
        expect(splitMicroficheTexts(['a', 'b'], 0)).toEqual({
            imageTexts: ['a', 'b'],
            rawTexts: [],
        });
    });

    it('keeps everything raw when keepRaw covers the input', () => {
        expect(splitMicroficheTexts(['a', 'b'], 2)).toEqual({
            imageTexts: [],
            rawTexts: ['a', 'b'],
        });
        expect(splitMicroficheTexts(['a', 'b'], 9)).toEqual({
            imageTexts: [],
            rawTexts: ['a', 'b'],
        });
    });

    it('handles empty input', () => {
        expect(splitMicroficheTexts([], 2)).toEqual({ imageTexts: [], rawTexts: [] });
    });
});

const SNIPPETS = [
    'aaa bbb ccc ddd eee',
    'fff ggg hhh iii jjj',
    'kkk lll mmm nnn ooo',
    'ppp qqq rrr sss ttt',
    'uuu vvv www xxx yyy',
    'zza bbb ccc ddd eee',
    'fff ggg hhh iii jjj',
    'kkk lll mmm nnn ooo',
];

describe('microfiche resolveMicroficheEffectiveCap', () => {
    it('takes the smallest finite non-negative budget', () => {
        expect(resolveMicroficheEffectiveCap(8, 3, 200)).toBe(3);
        expect(resolveMicroficheEffectiveCap(80, undefined, 5)).toBe(5);
        expect(resolveMicroficheEffectiveCap(8, 10, undefined)).toBe(8);
    });

    it('floors to an integer at or above zero', () => {
        expect(resolveMicroficheEffectiveCap(2.9, undefined, undefined)).toBe(2);
        expect(resolveMicroficheEffectiveCap(-4, 8, 200)).toBe(0);
        expect(resolveMicroficheEffectiveCap('bogus', -1, Number.NaN)).toBe(0);
    });

    it('ignores absent budgets and keeps the slider cap', () => {
        expect(resolveMicroficheEffectiveCap(8, undefined, undefined)).toBe(8);
        expect(resolveMicroficheEffectiveCap(8, null, null)).toBe(8);
    });
});

describe('microfiche buildMicrofichePlan', () => {
    it('reconciles the slider cap when host and preset budgets are unbounded', () => {
        const settings = {
            ...TINY,
            microficheGeometry: 'google',
            microficheKeepRaw: 0,
            microficheImageCap: 8,
        };
        const plan = buildMicrofichePlan(SNIPPETS, settings, {});
        expect(plan.effectiveCap).toBe(8);
        expect(plan.imageTexts.length).toBe(8);
    });

    it('takes the min of slider, host, and preset budgets', () => {
        const settings = {
            ...TINY,
            microficheGeometry: 'google',
            microficheKeepRaw: 0,
            microficheImageCap: 8,
        };
        const hosted = buildMicrofichePlan(SNIPPETS, settings, { imageBudget: 3 });
        expect(hosted.effectiveCap).toBe(3);
        expect(hosted.imageTexts.length).toBe(3);

        const anthropic = buildMicrofichePlan(SNIPPETS, {
            ...settings,
            microficheGeometry: 'anthropic',
            microficheImageCap: 80,
        });
        expect(anthropic.effectiveCap).toBe(5);
        expect(anthropic.imageTexts.length).toBe(5);
    });

    it('reads no preset budget for custom geometry', () => {
        const settings = {
            ...TINY,
            microficheGeometry: 'custom',
            microficheKeepRaw: 0,
            microficheImageCap: 2,
        };
        const plan = buildMicrofichePlan(SNIPPETS, settings, { imageBudget: 80 });
        expect(plan.effectiveCap).toBe(2);
        expect(plan.imageTexts.length).toBe(2);
    });

    it('sends every page to raw text when the host budget is zero', () => {
        const settings = {
            ...TINY,
            microficheGeometry: 'google',
            microficheKeepRaw: 0,
            microficheImageCap: 8,
        };
        const plan = buildMicrofichePlan(SNIPPETS, settings, { imageBudget: 0 });
        expect(plan.effectiveCap).toBe(0);
        expect(plan.imageTexts).toEqual([]);
        expect(plan.rawTexts.length).toBeGreaterThan(0);
    });

    it('carries the resolved shape and the preset frame token estimate', () => {
        const cases = [
            ['google', 1120],
            ['openai', 994],
            ['anthropic', 2450],
            ['custom', 0],
        ];
        for (const [geometry, frameTokenEstimate] of cases) {
            const plan = buildMicrofichePlan(SNIPPETS, {
                ...TINY,
                microficheGeometry: geometry,
                microficheKeepRaw: 0,
                microficheImageCap: 8,
            });
            expect(plan.shape).toMatchObject({ font: '8x8', frameSize: 64 });
            expect(plan.frameTokenEstimate).toBe(frameTokenEstimate);
        }
    });
});

describe('microfiche page imaging and bucket debit', () => {
    const settings = {
        ...TINY,
        microficheGeometry: 'custom',
        microficheKeepRaw: 0,
        microficheImageCap: 8,
    };

    it('images a partial trailing page when the cap has room', () => {
        const plan = buildMicrofichePlan([`${'a'.repeat(16)}${'b'.repeat(4)}`], settings, {});
        expect(plan.imageTexts).toEqual(['a'.repeat(16), 'b'.repeat(4)]);
        expect(plan.rawTexts).toEqual([]);
    });

    it('images every page, including a sentence-broken trailing page', () => {
        const text = `a.${'b'.repeat(14)}${'c'.repeat(6)}`;
        const plan = buildMicrofichePlan([text], settings, {});
        expect(plan.imageTexts).toEqual(['a.', `${'b'.repeat(14)}cc`, 'cccc']);
        expect(plan.rawTexts).toEqual([]);
    });

    it('images every memory snippet regardless of the keep-raw setting', () => {
        const texts = Array.from({ length: 8 }, (_value, index) => `msg${index} ${'x'.repeat(16)}`);
        const plan = buildMicrofichePlan(
            texts,
            { ...settings, microficheKeepRaw: 4, microficheImageCap: 80 },
            {},
        );
        const pages = buildMicrofichePageTexts(texts, plan.shape).imageTexts;
        expect(pages.length).toBeGreaterThan(8);
        expect(plan.imageTexts).toEqual(pages);
        expect(plan.rawTexts).toEqual([]);
    });

    it('bills images against the raw bucket and keeps overflow as text', () => {
        const bucketSettings = {
            ...TINY,
            microficheGeometry: 'google',
            microficheKeepRaw: 0,
            microficheImageCap: 8,
            verbatimTokenBudget: 1125,
            queuedTokenBudget: 1125,
        };
        const plan = buildMicrofichePlan(['a'.repeat(96)], bucketSettings, {});
        expect(plan.imageTexts.length).toBe(1);
        expect(plan.rawTexts.length).toBe(5);
    });
});

describe('microfiche frozen-raw bucket billing', () => {
    const rawSettings = {
        ...GEMINI_KNOBS,
        microficheGeometry: 'google',
        microficheKeepRaw: 0,
        microficheFrozenRawImages: true,
        verbatimTokenBudget: 20000,
        queuedTokenBudget: 16000,
    };

    function billedRawTokens(plan) {
        const frameTokens = plan.imageTexts.length * plan.frameTokenEstimate;
        const tailTokens = plan.rawTexts.reduce((sum, text) => sum + estimateTextTokens(text), 0);
        return frameTokens + tailTokens;
    }

    it('bills the raw shipped tail inside the shared bucket', () => {
        const plan = buildMicroficheRawPlan(
            ['word '.repeat(28800)],
            { ...rawSettings, microficheFrameSize: 256, microficheImageCap: 8 },
            {},
        );
        const bucket = rawSettings.verbatimTokenBudget + rawSettings.queuedTokenBudget;
        expect(billedRawTokens(plan)).toBeLessThanOrEqual(bucket);
    });

    it('reports over-cap when pages wait on a zero bucket cap', () => {
        const plan = buildMicroficheRawPlan(
            ['x'.repeat(18000)],
            {
                ...rawSettings,
                microficheImageCap: 8,
                verbatimTokenBudget: 0,
                queuedTokenBudget: 0,
            },
            {},
        );
        expect(plan.effectiveCap).toBe(0);
        expect(plan.imageTexts).toEqual([]);
        expect(plan.overCap).toBe(true);
    });

    it('reports over-cap when the image cap leaves a page as text', () => {
        const plan = buildMicroficheRawPlan(
            [`a.${'b'.repeat(14)}${'c'.repeat(4)}`],
            { ...rawSettings, microficheFrameSize: 64, microficheImageCap: 2 },
            {},
        );
        expect(plan.imageTexts).toHaveLength(2);
        expect(plan.rawTexts).toHaveLength(1);
        expect(plan.overCap).toBe(true);
        expect(plan.overflowPages).toBe(1);
    });

    it('caps images by the bucket when a frame costs less than its page text', () => {
        const plan = buildMicroficheRawPlan(
            makeRawChatSlice(9),
            {
                ...rawSettings,
                microficheImageCap: 8,
                verbatimTokenBudget: 5000,
                queuedTokenBudget: 5000,
            },
            {},
        );
        const pages = buildMicrofichePageTexts(makeRawChatSlice(9), plan.shape).imageTexts;
        expect(pages.length).toBeGreaterThan(8);
        expect(plan.effectiveCap).toBe(8);
        expect(plan.imageTexts).toEqual(pages.slice(0, 8));
        expect(plan.rawTexts).toEqual(pages.slice(8));
        expect(plan.overCap).toBe(true);
    });
});

describe('microfiche raw keep-text tail', () => {
    const rawSettings = {
        ...GEMINI_KNOBS,
        microficheGeometry: 'google',
        microficheKeepRaw: 0,
        microficheFrozenRawImages: true,
        verbatimTokenBudget: 20000,
        queuedTokenBudget: 16000,
    };

    it('keeps the newest raw messages whole and slides the tail as chat grows', () => {
        const slice = makeRawChatSlice(4);
        const settings = {
            ...rawSettings,
            microficheKeepRaw: 2,
            microficheFrameSize: 512,
            microficheImageCap: 8,
        };
        const before = buildMicroficheRawPlan(slice, settings, {});
        expect(before.rawTexts.slice(-2)).toEqual(slice.slice(-2));
        expect(before.rawTexts.slice(0, -2).length).toBeGreaterThan(0);

        const grown = [...slice, `Message 4 ${'lorem ipsum dolor sit amet '.repeat(600)}`];
        const after = buildMicroficheRawPlan(grown, settings, {});
        expect(after.rawTexts.slice(-2)).toEqual(grown.slice(-2));
        expect(after.rawTexts.slice(-2)).not.toEqual(before.rawTexts.slice(-2));
    });

    it('images every emitted raw page when the keep count is zero', () => {
        const slice = makeRawChatSlice(2);
        const settings = { ...rawSettings, microficheKeepRaw: 0, microficheImageCap: 80 };
        const plan = buildMicroficheRawPlan(slice, settings, {});
        const pages = buildMicrofichePageTexts(slice, plan.shape).imageTexts;
        expect(pages.length).toBeGreaterThan(0);
        expect(plan.imageTexts).toEqual(pages);
        expect(plan.rawTexts).toEqual([]);
        expect(plan.overCap).toBe(false);
    });

    it('orders overspill pages before the kept tail', () => {
        const slice = makeRawChatSlice(3);
        const plan = buildMicroficheRawPlan(
            slice,
            { ...rawSettings, microficheKeepRaw: 1, microficheImageCap: 1 },
            {},
        );
        const pages = buildMicrofichePageTexts(slice.slice(0, 2), plan.shape).imageTexts;
        expect(pages.length).toBeGreaterThan(1);
        expect(plan.imageTexts).toEqual(pages.slice(0, 1));
        expect(plan.rawTexts).toEqual([...pages.slice(1), slice[2]]);
        expect(plan.overCap).toBe(true);
    });

    it('works with no memory snippets and still applies the Keep Raw tail', () => {
        const slice = makeRawChatSlice(4);
        const plan = buildMicroficheRawPlan(
            slice,
            { ...rawSettings, microficheKeepRaw: 2, microficheImageCap: 8 },
            {},
            null,
        );
        expect(plan.imageTexts.length).toBeGreaterThan(0);
        expect(plan.rawTexts.slice(-2)).toEqual(slice.slice(-2));
    });

    it('counts the kept tail in the bucket so tail spend can demote every frame', () => {
        const slice = makeRawChatSlice(4);
        const plan = buildMicroficheRawPlan(
            slice,
            {
                ...rawSettings,
                microficheKeepRaw: 2,
                microficheFrameSize: 256,
                microficheImageCap: 8,
                verbatimTokenBudget: 5000,
                queuedTokenBudget: 4000,
            },
            {},
        );
        const pages = buildMicrofichePageTexts(slice.slice(0, 2), plan.shape).imageTexts;
        expect(pages.length).toBeGreaterThan(8);
        expect(plan.imageTexts).toEqual([]);
        expect(plan.rawTexts).toEqual([...pages, slice[2], slice[3]]);
        expect(plan.overCap).toBe(true);
    });
});

describe('microfiche preserved text barriers', () => {
    it('keeps literal preserved text between image segments', () => {
        const preserved = '[2-2] <preserved>Assistant: exact body</preserved>';
        const plan = buildMicrofichePlan(
            [
                { text: 'a'.repeat(16) },
                { text: preserved, literal: true },
                { text: 'b'.repeat(16) },
            ],
            {
                ...TINY,
                microficheGeometry: 'custom',
                microficheImageCap: 8,
            },
        );

        expect(plan.imageTexts).toEqual(['a'.repeat(16), 'b'.repeat(16)]);
        expect(plan.segments).toEqual([
            { kind: 'image' },
            { kind: 'text', text: preserved, preserved: true },
            { kind: 'image' },
        ]);
    });

    it('keeps overflow snippet text after its preceding preserved position', () => {
        const preserved = '[1-1] <preserved>User: exact</preserved>';
        const plan = buildMicrofichePlan(
            [
                { text: 'a'.repeat(16) },
                { text: preserved, literal: true },
                { text: 'b'.repeat(16) },
            ],
            {
                ...TINY,
                microficheGeometry: 'custom',
                microficheImageCap: 1,
            },
        );

        expect(plan.segments).toEqual([
            { kind: 'image' },
            { kind: 'text', text: preserved, preserved: true },
            { kind: 'text', text: 'b'.repeat(16) },
        ]);
    });

    it('does not charge preserved text to the raw image bucket', () => {
        const settings = {
            ...TINY,
            microficheGeometry: 'google',
            microficheImageCap: 8,
            verbatimTokenBudget: 1125,
            queuedTokenBudget: 1125,
        };
        const snippet = { text: 'a'.repeat(96) };
        const plain = buildMicrofichePlan([snippet], settings);
        const withPreserved = buildMicrofichePlan(
            [snippet, { text: `<preserved>${'exact '.repeat(5000)}</preserved>`, literal: true }],
            settings,
        );

        expect(withPreserved.imageTexts).toEqual(plain.imageTexts);
        expect(withPreserved.rawTexts).toEqual(plain.rawTexts);
    });
});
