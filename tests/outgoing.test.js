import { describe, expect, it, vi } from 'vitest';
import {
    GUARD_MASK_COT_MODES,
    MASK_USER_ROLE_MODES,
    EXTENSION_PROMPT_POSITIONS,
    EXTENSION_PROMPT_ROLES,
    defaultSettings,
} from '../src/foundation/constants.js';
import { rewriteOutgoingPrompt, transformMessageContent } from '../src/core/outgoing-rewrite.js';
import {
    isGuardMaskEnabled,
    isGuardMaskModelSupported,
    maskGuardText,
    unmaskGuardText,
} from '../src/core/guard-mask.js';
import {
    buildOutgoingContext,
    captureOutgoingSnapshot,
    deriveOutgoingDivergence,
} from '../src/entry/outgoing-context.js';
import { onGenerateAfterData } from '../src/entry/events.js';
import { formatMicroficheMarker } from '../src/core/microfiche-transport.js';
import { renderInjectionTemplate } from '../src/core/memory-injection.js';
import { installSummaryContext, makeMemoryInjectionWriter } from './test-helpers.js';

describe('outgoing-rewrite', () => {
    const B = '\u2800';

    function baseContext(overrides = {}) {
        return {
            enabled: true,
            stripChineseIdeographs: false,
            maskUserRoleAsAssistant: false,
            maskUserRoleMode: MASK_USER_ROLE_MODES.MARKER_FIRST,
            guardMaskMemory: false,
            guardMaskCotMode: GUARD_MASK_COT_MODES.AUTO,
            guardMaskCotCount: 2,
            guardEnabled: true,
            chatTailAnchor: null,
            slot: { state: 'absent', message: null, expectedText: null, expectedParts: null },
            ...overrides,
        };
    }

    function placedStringSlot(message) {
        return { state: 'placed', message, expectedText: message.content, expectedParts: null };
    }

    function placedMultipartSlot(message) {
        const expectedParts = message.content.map((part) =>
            part && typeof part === 'object' && typeof part.text === 'string' ? part.text : null,
        );
        return { state: 'placed', message, expectedText: null, expectedParts };
    }

    describe('outgoing rewrite guard branch', () => {
        it('masks horizontal whitespace runs in user and assistant content, leaves system alone', () => {
            const messages = [
                { role: 'system', content: 'hello  world' },
                { role: 'user', content: 'hello  world' },
                { role: 'assistant', content: 'a\tb' },
            ];
            const result = rewriteOutgoingPrompt(messages, baseContext());

            expect(messages[0].content).toBe('hello  world');
            expect(messages[1].content).toBe(`hello${B}world`);
            expect(messages[2].content).toBe(`a${B}b`);
            expect(result).toMatchObject({ rewrittenCount: 0, guardBranch: 'mask' });
        });

        it('unmask branch folds braille, double horizontal bars, and legacy dollars without exemptions or skip', () => {
            const slotMessage = { role: 'user', content: `MEMORY${B}slot` };
            const messages = [
                { role: 'user', content: 'last chat' },
                slotMessage,
                { role: 'user', content: `preset${B}reasoning` },
                { role: 'assistant', content: 'a$$b═c' },
            ];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({
                    guardEnabled: false,
                    chatTailAnchor: 'last chat',
                    guardMaskCotMode: GUARD_MASK_COT_MODES.ON,
                    guardMaskCotCount: 3,
                    slot: placedStringSlot(slotMessage),
                }),
            );

            expect(result.guardBranch).toBe('unmask');
            expect(messages[1].content).toBe('MEMORY slot');
            expect(messages[2].content).toBe('preset reasoning');
            expect(messages[3].content).toBe('a b c');
        });

        it('disabled extension mutates nothing', () => {
            const messages = [{ role: 'user', content: 'hello  world' }];
            const before = JSON.stringify(messages);
            const result = rewriteOutgoingPrompt(messages, baseContext({ enabled: false }));

            expect(JSON.stringify(messages)).toBe(before);
            expect(result).toMatchObject({ rewrittenCount: 0, guardBranch: 'none' });
        });
    });

    describe('outgoing rewrite role mask', () => {
        it('marker-first inserts a user compatibility marker and rewrites users', () => {
            const messages = [
                { role: 'user', content: 'a' },
                { role: 'assistant', content: 'b' },
                { role: 'user', content: 'c' },
            ];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({
                    maskUserRoleAsAssistant: true,
                    maskUserRoleMode: MASK_USER_ROLE_MODES.MARKER_FIRST,
                    guardEnabled: false,
                }),
            );

            expect(result.rewrittenCount).toBe(2);
            expect(messages).toHaveLength(4);
            expect(messages[0].role).toBe('user');
            expect(messages[0].content).toMatch(/compatibility marker/);
            expect(messages[1].role).toBe('assistant');
            expect(messages[3].role).toBe('assistant');
        });

        it('keep-last-user preserves the final user message', () => {
            const messages = [
                { role: 'user', content: 'a' },
                { role: 'user', content: 'c' },
            ];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({
                    maskUserRoleAsAssistant: true,
                    maskUserRoleMode: MASK_USER_ROLE_MODES.KEEP_LAST_USER,
                    guardEnabled: false,
                }),
            );

            expect(result.rewrittenCount).toBe(1);
            expect(messages.find((m) => m.content === 'c').role).toBe('user');
            expect(messages.find((m) => m.content === 'a').role).toBe('assistant');
        });
    });

    describe('outgoing rewrite preset CoT', () => {
        it('exempts trailing user presets after the frozen anchor and masks chat', () => {
            const messages = [
                { role: 'system', content: 'preset system' },
                { role: 'user', content: 'I open the door.' },
                { role: 'user', content: 'Think step by step.' },
                { role: 'user', content: 'Second reasoning.' },
                { role: 'user', content: 'Third reasoning block.' },
            ];
            rewriteOutgoingPrompt(
                messages,
                baseContext({ chatTailAnchor: 'I open the door.', guardMaskCotMode: 'auto' }),
            );

            expect(messages[2].content).toBe('Think step by step.');
            expect(messages[3].content).toBe('Second reasoning.');
            expect(messages[4].content).toBe(`Third${B}reasoning${B}block.`);
            expect(messages[1].content).toBe(`I${B}open${B}the${B}door.`);
        });

        it('anchor miss masks every trailing preset', () => {
            const messages = [
                { role: 'user', content: 'Earlier chat line.' },
                { role: 'user', content: 'Think step by step.' },
            ];
            rewriteOutgoingPrompt(
                messages,
                baseContext({
                    chatTailAnchor: 'missing anchor',
                    guardMaskCotMode: GUARD_MASK_COT_MODES.ON,
                    guardMaskCotCount: 3,
                }),
            );

            expect(messages[1].content).toBe(`Think${B}step${B}by${B}step.`);
        });
    });

    describe('outgoing rewrite memory slot', () => {
        it('leaves the placed string slot alone and masks identical text outside it', () => {
            const slotMessage = {
                role: 'user',
                content: 'MEMORY <preserved>exact bytes</preserved>',
            };
            const twin = { role: 'user', content: 'MEMORY <preserved>exact bytes</preserved>' };
            const messages = [{ role: 'user', content: 'hello  world' }, slotMessage, twin];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({ slot: placedStringSlot(slotMessage) }),
            );

            expect(messages[0].content).toBe(`hello${B}world`);
            expect(messages[1].content).toBe('MEMORY <preserved>exact bytes</preserved>');
            expect(twin.content).toBe(`MEMORY${B}<preserved>exact${B}bytes</preserved>`);
            expect(result).toMatchObject({ slotStatus: 'skipped', staleReason: null });
        });

        it('leaves the placed multipart slot alone and keeps image parts opaque', () => {
            const slotMessage = {
                role: 'user',
                content: [
                    { type: 'text', text: 'MEMORY  body' },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
                ],
            };
            const twin = {
                role: 'user',
                content: [
                    { type: 'text', text: 'MEMORY  body' },
                    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
                ],
            };
            const messages = [slotMessage, twin];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({ slot: placedMultipartSlot(slotMessage) }),
            );

            expect(slotMessage.content).toEqual([
                { type: 'text', text: 'MEMORY  body' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ]);
            expect(twin.content[0].text).toBe(`MEMORY${B}body`);
            expect(twin.content[1]).toEqual({
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,AAAA' },
            });
            expect(result.slotStatus).toBe('skipped');
        });

        it('masks the slot normally when guardMaskMemory is on', () => {
            const slotMessage = { role: 'user', content: 'MEMORY  body' };
            const messages = [slotMessage];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({ guardMaskMemory: true, slot: placedStringSlot(slotMessage) }),
            );

            expect(slotMessage.content).toBe(`MEMORY${B}body`);
            expect(result).toMatchObject({ slotStatus: 'masked', staleReason: null });
        });

        it('over-masks a stale slot and reports stale identity', () => {
            const slotMessage = { role: 'user', content: 'MEMORY original' };
            const context = baseContext({ slot: placedStringSlot(slotMessage) });
            slotMessage.content = 'MEMORY changed after capture';
            const messages = [{ role: 'user', content: 'hello  world' }, slotMessage];
            const result = rewriteOutgoingPrompt(messages, context);

            expect(slotMessage.content).toBe(`MEMORY${B}changed${B}after${B}capture`);
            expect(result.slotStatus).toBe('stale');
            expect(result.staleReason).not.toBeNull();
        });

        it('never skips by string equality when the reference is absent', () => {
            const ghost = { role: 'user', content: 'MEMORY  body' };
            const messages = [{ role: 'user', content: 'MEMORY  body' }];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({
                    slot: {
                        state: 'placed',
                        message: ghost,
                        expectedText: ghost.content,
                        expectedParts: null,
                    },
                }),
            );

            expect(messages[0].content).toBe(`MEMORY${B}body`);
            expect(result.slotStatus).toBe('stale');
            expect(result.staleReason).not.toBeNull();
        });

        it('reports unresolved slot identity without skipping', () => {
            const messages = [{ role: 'user', content: 'hello  world' }];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({
                    slot: {
                        state: 'unresolved',
                        message: null,
                        expectedText: null,
                        expectedParts: null,
                    },
                }),
            );

            expect(messages[0].content).toBe(`hello${B}world`);
            expect(result.slotStatus).toBe('unresolved');
            expect(result.staleReason).not.toBeNull();
        });
    });

    describe('outgoing rewrite order', () => {
        it('scrubs only pre-existing assistant content before the role rewrite', () => {
            const messages = [
                { role: 'assistant', content: 'те史НЕ' },
                { role: 'user', content: 'те史НЕ' },
            ];
            const result = rewriteOutgoingPrompt(
                messages,
                baseContext({
                    stripChineseIdeographs: true,
                    maskUserRoleAsAssistant: true,
                    maskUserRoleMode: MASK_USER_ROLE_MODES.REWRITE_ALL,
                    guardEnabled: false,
                }),
            );

            expect(result.rewrittenCount).toBe(1);
            expect(messages[0].content).toBe('те НЕ');
            expect(messages[1].content).toBe('те史НЕ');
            expect(messages[1].role).toBe('assistant');
        });
    });
});

describe('guard-mask', () => {
    const B = '\u2800';

    /** Guard settings with the model gate a test names. */
    function guardSettings(overrides = {}) {
        const { modelName, ...rest } = overrides;
        const mocks = globalThis.summaryceptionFoundationMocks?.context;
        mocks?.getActiveModelName?.mockReturnValue(modelName ?? 'gemini-2.5-pro');
        return {
            enabled: true,
            guardMask: true,
            ...rest,
        };
    }

    describe('guard mask model gate', () => {
        it('masks whitespace on an argon model name', () => {
            guardSettings({ modelName: 'Argon-Gemini-1' });

            expect(isGuardMaskEnabled({ guardMask: true })).toBe(true);
            expect(maskGuardText('hello world')).toBe(`hello${B}world`);
        });

        it('masks on an opus model name', () => {
            guardSettings({ modelName: 'claude-opus-4-6' });

            expect(isGuardMaskEnabled({ guardMask: true })).toBe(true);
        });

        it('reads the gate case-insensitively for opus', () => {
            guardSettings({ modelName: 'CLAUDE-OPUS-4-6' });

            expect(isGuardMaskEnabled({ guardMask: true })).toBe(true);
            expect(isGuardMaskEnabled({ guardMask: false })).toBe(false);
        });

        it('stays disabled behind a non-matching model', () => {
            guardSettings({ modelName: 'gpt-4o-mini' });

            expect(isGuardMaskEnabled({ guardMask: true })).toBe(false);
        });

        it.each([
            ['argon', 'Argon-9B'],
            ['opus', 'claude-opus-4-6'],
            ['sonnet', 'Claude-Sonnet-4'],
            ['haiku', 'claude-3-5-haiku-latest'],
            ['gemini', 'gemini-2.5-pro'],
            ['claude', 'claude'],
            ['carbon', 'carbon-1'],
        ])('supports the %s family by substring', (_, modelName) => {
            guardSettings({ modelName });

            expect(isGuardMaskModelSupported(modelName)).toBe(true);
            expect(isGuardMaskEnabled({ guardMask: true })).toBe(true);
        });

        it('matches every family regardless of case and position', () => {
            expect(isGuardMaskModelSupported('MY-ARGON-V2')).toBe(true);
            expect(isGuardMaskModelSupported('x-OPUS-y')).toBe(true);
            expect(isGuardMaskModelSupported('vendor/SoNnEt-4')).toBe(true);
            expect(isGuardMaskModelSupported('HAIKU')).toBe(true);
            expect(isGuardMaskModelSupported('google-GEMINI-flash')).toBe(true);
            expect(isGuardMaskModelSupported('standalone CLAUDE')).toBe(true);
            expect(isGuardMaskModelSupported('carbonTuned')).toBe(true);
        });

        it('rejects empty and unrelated model names', () => {
            expect(isGuardMaskModelSupported('')).toBe(false);
            expect(isGuardMaskModelSupported('   ')).toBe(false);
            expect(isGuardMaskModelSupported(undefined)).toBe(false);
            expect(isGuardMaskModelSupported(null)).toBe(false);
            expect(isGuardMaskModelSupported('gpt-4o')).toBe(false);
            expect(isGuardMaskModelSupported('llama-3-70b')).toBe(false);
        });

        it('keeps the unmask fallback when the model is unreadable', () => {
            guardSettings({ modelName: '' });

            expect(isGuardMaskEnabled({ guardMask: true })).toBe(false);
            expect(maskGuardText('hello  world')).toBe(`hello${B}world`);
            expect(unmaskGuardText(`hello${B}world$$again`)).toBe('hello world again');

            for (const unreadable of [undefined, null]) {
                const mocks = globalThis.summaryceptionFoundationMocks?.context;
                mocks?.getActiveModelName?.mockReturnValue(unreadable);

                expect(isGuardMaskEnabled({ guardMask: true })).toBe(false);
            }
        });
    });

    describe('guard mask codec', () => {
        it('encodes a horizontal whitespace run as one braille blank', () => {
            expect(maskGuardText('hello  world')).toBe(`hello${B}world`);
            expect(maskGuardText('a\t\tb')).toBe(`a${B}b`);
        });

        it('keeps newlines and encodes the runs around them', () => {
            expect(maskGuardText('a \n b')).toBe(`a${B}\n${B}b`);
            expect(maskGuardText('a\r\nb')).toBe('a\r\nb');
            expect(
                maskGuardText(`a${String.fromCharCode(0x2028)}b${String.fromCharCode(0x2029)}c`),
            ).toBe(`a${String.fromCharCode(0x2028)}b${String.fromCharCode(0x2029)}c`);
        });

        it('substitutes whitespace only and leaves letters untouched', () => {
            expect(maskGuardText('plain text')).toBe(`plain${B}text`);
            expect(maskGuardText('abc')).toBe('abc');
        });

        it('is idempotent, so an existing braille blank stays as-is', () => {
            const once = maskGuardText('hello  world');

            expect(maskGuardText(once)).toBe(once);
            expect(maskGuardText(`a${B}b`)).toBe(`a${B}b`);
        });

        it('folds both the braille blank and legacy $$ to one space each', () => {
            expect(unmaskGuardText(`a${B}b`)).toBe('a b');
            expect(unmaskGuardText('a$$b')).toBe('a b');
            expect(unmaskGuardText(`a${B}b$$c`)).toBe('a b c');
        });

        it('folds braille blanks, double horizontal bars, and legacy dollars to spaces', () => {
            expect(unmaskGuardText(`The${B}garlic═hits═the═pan$$now`)).toBe(
                'The garlic hits the pan now',
            );

            const content = [{ type: 'text', text: `The${B}garlic═hits═the═pan$$now` }];
            transformMessageContent({ content }, unmaskGuardText);
            expect(content[0].text).toBe('The garlic hits the pan now');
        });

        it('masks and unmasks text parts while leaving image parts opaque', () => {
            const content = [
                { type: 'text', text: 'hello  world' },
                { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
            ];

            transformMessageContent({ content }, maskGuardText);

            expect(content[0].text).toBe(`hello${B}world`);
            expect(content[1]).toEqual({
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,AAAA' },
            });

            transformMessageContent({ content }, unmaskGuardText);

            expect(content[0].text).toBe('hello world');
            expect(content[1]).toEqual({
                type: 'image_url',
                image_url: { url: 'data:image/png;base64,AAAA' },
            });
        });
    });
});

describe('outgoing-context', () => {
    const B = '\u2800';

    function makeSettings(overrides = {}) {
        return {
            ...defaultSettings,
            enabled: true,
            stripChineseIdeographs: false,
            maskUserRoleAsAssistant: false,
            maskUserRoleMode: MASK_USER_ROLE_MODES.MARKER_FIRST,
            guardMask: true,
            guardMaskMemory: false,
            guardMaskCotMode: GUARD_MASK_COT_MODES.AUTO,
            guardMaskCotCount: 2,
            ...overrides,
        };
    }

    function makeSlotFacts(text, role = EXTENSION_PROMPT_ROLES.SYSTEM) {
        const options = {
            position: EXTENSION_PROMPT_POSITIONS.IN_CHAT,
            depth: 0,
            scan: false,
            role,
        };
        return {
            text,
            options,
            hasSlot: text !== '',
            lastInjectionKey: JSON.stringify({ text, options }),
        };
    }

    function makeWriter(slotFacts, resolvePage = undefined) {
        return {
            getSlotFacts: () => ({ ...slotFacts, options: { ...slotFacts.options } }),
            resolveMicrofichePage: resolvePage,
        };
    }

    describe('outgoing context unique string slot', () => {
        it('resolves a placed reference and skips only that message', () => {
            const slotText = 'MEMORY <preserved>exact bytes</preserved>';
            const slotMessage = { role: 'system', content: slotText };
            const other = { role: 'user', content: 'hello  world' };
            const messages = [other, slotMessage];
            const writer = makeWriter(makeSlotFacts(slotText));
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'argon-test',
            });

            expect(context.slot.state).toBe('placed');
            expect(context.slot.message).toBe(slotMessage);
            expect(context.slot.expectedText).toBe(slotText);

            const result = rewriteOutgoingPrompt(messages, context);
            expect(other.content).toBe(`hello${B}world`);
            expect(slotMessage.content).toBe(slotText);
            expect(result.slotStatus).toBe('skipped');
        });
    });

    describe('outgoing context multipart slot', () => {
        it('derives expected parts through the transport expansion seam', () => {
            const marker = formatMicroficheMarker(0);
            const slotText = `MEMORY head\n${marker}\nMEMORY tail`;
            const page = { dataUrl: 'data:image/png;base64,PAGE0', text: 'PAGE ZERO TEXT' };
            const resolvePage = () => page;
            const writer = makeWriter(makeSlotFacts(slotText), resolvePage);
            const slotMessage = {
                role: 'system',
                content: [
                    { type: 'text', text: 'MEMORY head\n' },
                    { type: 'image_url', image_url: { url: page.dataUrl } },
                    { type: 'text', text: '\nMEMORY tail' },
                ],
            };
            const other = { role: 'user', content: 'hello  world' };
            const messages = [slotMessage, other];
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'opus-test',
                resolvePage,
            });

            expect(context.slot.state).toBe('placed');
            expect(context.slot.message).toBe(slotMessage);
            expect(Array.isArray(context.slot.expectedParts)).toBe(true);

            const result = rewriteOutgoingPrompt(messages, context);
            expect(slotMessage.content[0].text).toBe('MEMORY head\n');
            expect(other.content).toBe(`hello${B}world`);
            expect(result.slotStatus).toBe('skipped');
        });
    });

    describe('outgoing context preserved and repeated placeholders', () => {
        it('keeps one logical slot for Preserved Message bytes', () => {
            const slotText =
                '<summaryception_memory>\nMEMORY <preserved>exact bytes</preserved>\n</summaryception_memory>';
            const slotMessage = { role: 'system', content: slotText };
            const messages = [{ role: 'user', content: 'hi  there' }, slotMessage];
            const writer = makeWriter(makeSlotFacts(slotText));
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'gemini-test',
            });

            expect(context.slot.state).toBe('placed');
            expect(context.slot.message).toBe(slotMessage);
            const result = rewriteOutgoingPrompt(messages, context);
            expect(messages[0].content).toBe(`hi${B}there`);
            expect(slotMessage.content).toBe(slotText);
            expect(result.slotStatus).toBe('skipped');
        });

        it('treats repeated template placeholders as one slot message', () => {
            const rendered = renderInjectionTemplate(
                { memoryText: 'MEM', snippetText: 'SNIP' },
                { injectionTemplate: '{{summary}}||{{summary}}' },
            );
            expect(rendered).toBe('MEM||SNIP');
            const slotMessage = { role: 'system', content: rendered };
            const messages = [slotMessage];
            const writer = makeWriter(makeSlotFacts(rendered));
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings({ injectionTemplate: '{{summary}}||{{summary}}' }),
                chat: [],
                modelName: 'argon-x',
            });

            expect(context.slot.state).toBe('placed');
            expect(context.slot.message).toBe(slotMessage);
        });
    });

    describe('outgoing context absence and ambiguity', () => {
        it('reports absent for Macro-only placement', () => {
            const options = {
                position: EXTENSION_PROMPT_POSITIONS.NONE,
                depth: 0,
                scan: false,
                role: EXTENSION_PROMPT_ROLES.SYSTEM,
            };
            const writer = makeWriter({ text: '', options, hasSlot: false, lastInjectionKey: '' });
            const messages = [{ role: 'user', content: 'hello  world' }];
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'argon-x',
            });

            expect(context.slot.state).toBe('absent');
        });

        it('reports absent for empty slot text', () => {
            const writer = makeWriter(makeSlotFacts(''));
            const messages = [{ role: 'user', content: 'hello  world' }];
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'argon-x',
            });

            expect(context.slot.state).toBe('absent');
        });

        it('reports unresolved when identical text appears twice', () => {
            const slotText = 'MEMORY duplicate';
            const first = { role: 'user', content: slotText };
            const second = { role: 'user', content: slotText };
            const messages = [first, second];
            const writer = makeWriter(makeSlotFacts(slotText, EXTENSION_PROMPT_ROLES.USER));
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'argon-x',
            });

            expect(context.slot.state).toBe('unresolved');
            const result = rewriteOutgoingPrompt(messages, context);
            expect(first.content).toBe(`MEMORY${B}duplicate`);
            expect(second.content).toBe(`MEMORY${B}duplicate`);
            expect(result.slotStatus).toBe('unresolved');
        });

        it('reports unresolved when no message matches', () => {
            const writer = makeWriter(makeSlotFacts('MEMORY missing'));
            const messages = [{ role: 'user', content: 'hello  world' }];
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'argon-x',
            });

            expect(context.slot.state).toBe('unresolved');
        });
    });

    describe('outgoing context model and chat facts', () => {
        it('resolves the guard verdict from the model name', () => {
            const slotText = 'MEMORY body';
            const messages = [{ role: 'system', content: slotText }];
            const writer = makeWriter(makeSlotFacts(slotText));

            const enabled = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings({ guardMask: true }),
                chat: [],
                modelName: 'Argon-9B',
            });
            expect(enabled.guardEnabled).toBe(true);

            const disabled = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings({ guardMask: true }),
                chat: [],
                modelName: 'plain-model',
            });
            expect(disabled.guardEnabled).toBe(false);
        });

        it('keeps the verdict off when the host model read is empty regardless of chat length', () => {
            installSummaryContext({
                chat: [{ mes: 'one' }, { mes: 'two' }, { mes: 'three' }],
                settings: makeSettings({ guardMask: true }),
                getChatCompletionModel: () => '',
            });
            const writer = makeWriter(makeSlotFacts('MEMORY body'));

            const context = buildOutgoingContext([{ role: 'user', content: 'hello  world' }], {
                writer,
                settings: makeSettings({ guardMask: true }),
                chat: [{ mes: 'one' }, { mes: 'two' }, { mes: 'three' }],
            });

            expect(context.guardEnabled).toBe(false);
        });

        it('agrees with the runtime gate on the same host model read', () => {
            installSummaryContext({
                chat: [{ mes: 'hello' }],
                settings: makeSettings({ guardMask: true }),
                getChatCompletionModel: () => 'Claude-Sonnet-4',
            });
            const writer = makeWriter(makeSlotFacts('MEMORY body'));
            const settings = makeSettings({ guardMask: true });

            const context = buildOutgoingContext([{ role: 'user', content: 'hello  world' }], {
                writer,
                settings,
                chat: [],
            });

            expect(isGuardMaskEnabled(settings)).toBe(true);
            expect(context.guardEnabled).toBe(true);
        });

        it('disables masking for an unsupported model', () => {
            const messages = [{ role: 'user', content: `a${B}b$$c` }];

            const context = buildOutgoingContext(messages, {
                writer: makeWriter(makeSlotFacts('MEMORY body')),
                settings: makeSettings({ guardMask: true }),
                chat: [],
                modelName: 'gpt-4o',
            });

            expect(context.guardEnabled).toBe(false);
        });

        it('keeps the verdict off while the guard toggle is off', () => {
            const writer = makeWriter(makeSlotFacts('MEMORY body'));
            const messages = [{ role: 'user', content: 'hello  world' }];

            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings({ guardMask: false }),
                chat: [],
                modelName: 'Claude-Sonnet-4',
            });

            expect(context.guardEnabled).toBe(false);
        });

        it('projects role masking independently of the enabled guard', () => {
            const writer = makeWriter(makeSlotFacts('MEMORY body'));
            const messages = [{ role: 'user', content: 'hello  world' }];

            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings({
                    guardMask: true,
                    maskUserRoleAsAssistant: true,
                    maskUserRoleMode: MASK_USER_ROLE_MODES.REWRITE_ALL,
                }),
                chat: [],
                modelName: 'claude-sonnet-4',
            });
            expect(context).toMatchObject({
                guardEnabled: true,
                maskUserRoleAsAssistant: true,
                maskUserRoleMode: MASK_USER_ROLE_MODES.REWRITE_ALL,
            });
        });

        it('captures the chat-tail anchor for Preset CoT exemptions', () => {
            const messages = [
                { role: 'user', content: 'I open the door.' },
                { role: 'user', content: 'Think step by step.' },
                { role: 'user', content: 'Second reasoning.' },
            ];
            const writer = makeWriter(makeSlotFacts(''));
            const context = buildOutgoingContext(messages, {
                writer,
                settings: makeSettings(),
                chat: [{ mes: 'I open the door.' }],
                modelName: 'argon-x',
            });

            expect(context.chatTailAnchor).toBe('I open the door.');
            rewriteOutgoingPrompt(messages, context);
            expect(messages[1].content).toBe('Think step by step.');
            expect(messages[2].content).toBe('Second reasoning.');
        });
    });

    describe('outgoing live event integration', () => {
        it('rewrites live generation once and skips the placed slot', () => {
            installSummaryContext({
                chat: [{ mes: 'hello' }],
                settings: makeSettings({ guardMask: true }),
                getChatCompletionModel: () => 'argon-live',
            });
            const slotText = 'MEMORY live';
            const slotMessage = { role: 'system', content: slotText };
            const other = { role: 'user', content: 'hello  world' };
            const writer = makeMemoryInjectionWriter();
            vi.spyOn(writer, 'getSlotFacts').mockReturnValue({
                text: slotText,
                options: {
                    position: EXTENSION_PROMPT_POSITIONS.IN_CHAT,
                    depth: 0,
                    scan: false,
                    role: EXTENSION_PROMPT_ROLES.SYSTEM,
                },
                hasSlot: true,
                lastInjectionKey: 'live-key',
            });
            const generateData = { prompt: [other, slotMessage] };

            onGenerateAfterData(generateData, false, { writer });

            expect(other.content).toBe(`hello${B}world`);
            expect(slotMessage.content).toBe(slotText);
        });

        it('leaves dry runs and disabled extensions untouched', () => {
            installSummaryContext({
                chat: [],
                settings: makeSettings(),
            });
            const writer = makeMemoryInjectionWriter();
            const dryPayload = { prompt: [{ role: 'user', content: 'dry  run' }] };
            onGenerateAfterData(dryPayload, true, { writer });
            expect(dryPayload.prompt[0].content).toBe('dry  run');

            const disabledPayload = { prompt: [{ role: 'user', content: 'off  here' }] };
            onGenerateAfterData(disabledPayload, false, {
                writer,
                settings: makeSettings({ enabled: false }),
                modelName: 'argon-x',
            });
            expect(disabledPayload.prompt[0].content).toBe('off  here');
        });
    });
    describe('outgoing capture divergence', () => {
        it('returns no divergence when nothing changed', () => {
            const writer = makeWriter(makeSlotFacts('MEMORY body'));
            const options = { writer, settings: makeSettings(), chat: [], modelName: 'argon-x' };
            const captured = captureOutgoingSnapshot(options);
            const current = captureOutgoingSnapshot(options);

            expect(deriveOutgoingDivergence(captured, current)).toEqual([]);
        });

        it('flags model, chat, settings, and slot changes separately', () => {
            const base = {
                writer: makeWriter(makeSlotFacts('MEMORY one')),
                settings: makeSettings(),
                chat: [{ mes: 'hello' }],
                modelName: 'argon-a',
            };
            const captured = captureOutgoingSnapshot(base);

            expect(
                deriveOutgoingDivergence(
                    captured,
                    captureOutgoingSnapshot({ ...base, modelName: 'opus-b' }),
                ),
            ).toEqual([{ kind: 'model-changed' }]);
            expect(
                deriveOutgoingDivergence(
                    captured,
                    captureOutgoingSnapshot({ ...base, chat: [{ mes: 'moved on' }] }),
                ),
            ).toEqual([{ kind: 'chat-tail-changed' }]);
            expect(
                deriveOutgoingDivergence(
                    captured,
                    captureOutgoingSnapshot({
                        ...base,
                        settings: makeSettings({ guardMaskMemory: true }),
                    }),
                ),
            ).toEqual([{ kind: 'settings-changed' }]);
            expect(
                deriveOutgoingDivergence(
                    captured,
                    captureOutgoingSnapshot({
                        ...base,
                        writer: makeWriter(makeSlotFacts('MEMORY two')),
                    }),
                ),
            ).toEqual([{ kind: 'slot-changed' }]);
        });

        it('reports capture-unavailable when the baseline is null or malformed', () => {
            const writer = makeWriter(makeSlotFacts('MEMORY body'));
            const current = captureOutgoingSnapshot({
                writer,
                settings: makeSettings(),
                chat: [],
                modelName: 'argon-x',
            });

            expect(deriveOutgoingDivergence(null, current)).toEqual([
                { kind: 'capture-unavailable' },
            ]);
            expect(deriveOutgoingDivergence({ modelName: 'argon-x' }, current)).toEqual([
                { kind: 'capture-unavailable' },
            ]);
            expect(deriveOutgoingDivergence(current, null)).toEqual([
                { kind: 'capture-unavailable' },
            ]);
        });
    });
});
