import { describe, expect, it } from 'vitest';
import {
    ConnectionError,
    tryExtractChatContent,
    providers,
    isHardNetworkError,
} from '../src/core/connection.js';
import { readFileSync } from 'node:fs';
import {
    CONNECTION_ROUTES,
    NARRATIVE_CHAIN,
    getRoutePanelIds,
    getRoutePanels,
    getRouteSettingKeys,
    getRouteTimeoutLimits,
    isProviderRouteSource,
    resolveRouteSource,
} from '../src/foundation/connection-routes.js';
import { defaultSettings } from '../src/foundation/constants.js';
import { RETRY_CONFIG, isRetryableError, parseRetryAfter } from '../src/foundation/retry.js';
import {
    classifyAttemptRetryStatus,
    getRetryStopReason,
    shouldSwitchToRepairRecall,
} from '../src/core/request-runner.js';

describe('connection-parsing', () => {
    describe('ConnectionError', () => {
        it('defaults to a non-retryable error with a null status', () => {
            const err = new ConnectionError('boom');
            expect(err).toBeInstanceOf(Error);
            expect(err.name).toBe('ConnectionError');
            expect(err.message).toBe('boom');
            expect(err.retryable).toBe(false);
            expect(err.status).toBeNull();
        });

        it('honors explicit retryable and status options', () => {
            const err = new ConnectionError('rate limited', { retryable: true, status: 429 });
            expect(err.retryable).toBe(true);
            expect(err.status).toBe(429);
        });
    });

    describe('tryExtractChatContent', () => {
        it.each([[null], [undefined], [42], ['string']])(
            'returns null for a non-object input (%s)',
            (input) => {
                expect(tryExtractChatContent(input)).toBeNull();
            },
        );

        it('returns a top-level content string directly', () => {
            expect(tryExtractChatContent({ content: 'hello' })).toBe('hello');
        });

        it('falls back to message.content', () => {
            expect(tryExtractChatContent({ message: { content: 'from message' } })).toBe(
                'from message',
            );
        });

        it('falls back to choices[0].message.content then choices[0].delta.content', () => {
            expect(
                tryExtractChatContent({ choices: [{ message: { content: 'choice message' } }] }),
            ).toBe('choice message');
            expect(
                tryExtractChatContent({ choices: [{ delta: { content: 'choice delta' } }] }),
            ).toBe('choice delta');
        });

        it('returns null when no candidate is a string', () => {
            expect(tryExtractChatContent({ content: 123 })).toBeNull();
            expect(tryExtractChatContent({ choices: 'not-an-array' })).toBeNull();
        });

        it('prefers a top-level content string over message.content', () => {
            expect(
                tryExtractChatContent({
                    content: 'top wins',
                    message: { content: 'message loses' },
                }),
            ).toBe('top wins');
        });
    });
});

describe('connection-routes', () => {
    /**
     * The route catalogue is the one declaration of the Connection Route set
     * (ADR-0026), so these tests pin the invariants every other module derives
     * its route facts from.
     */
    describe('connection route catalogue', () => {
        const routes = Object.values(CONNECTION_ROUTES);

        it('keys every route by its own id', () => {
            for (const [id, route] of Object.entries(CONNECTION_ROUTES)) {
                expect(route.id, id).toBe(id);
            }
        });

        it('anchors every route setting in defaultSettings, default source included', () => {
            for (const route of routes) {
                for (const key of getRouteSettingKeys(route)) {
                    expect(defaultSettings, `${route.id}.${key}`).toHaveProperty(key);
                }
                expect(route.defaultSource, route.id).toBe(defaultSettings[route.sourceKey]);
                expect(route.sourceOptions, route.id).toContain(route.defaultSource);
            }
        });

        it('offers exactly the registered provider sources, and only among its own options', () => {
            const providerSources = new Set(routes.flatMap((route) => route.providerSources));
            expect([...providerSources].sort()).toEqual(Object.keys(providers).sort());

            for (const route of routes) {
                for (const source of route.providerSources) {
                    expect(route.sourceOptions, `${route.id}: ${source}`).toContain(source);
                }
                for (const source of route.sourceOptions) {
                    expect(isProviderRouteSource(route, source), `${route.id}: ${source}`).toBe(
                        route.providerSources.includes(source),
                    );
                }
            }
        });

        it('declares a bounded timeout for every route', () => {
            for (const route of routes) {
                const { MIN, MAX, STEP } = getRouteTimeoutLimits(route);
                expect(Number.isFinite(MIN), route.id).toBe(true);
                expect(Number.isFinite(MAX), route.id).toBe(true);
                expect(MIN, route.id).toBeLessThan(MAX);
                expect(STEP, route.id).toBeGreaterThan(0);
            }
        });

        it('rejects a route whose timeout declares no upper bound', () => {
            expect(() =>
                getRouteTimeoutLimits({
                    id: 'layer0',
                    timeoutKey: 'summarizerResponseLength',
                }),
            ).toThrow(/no upper bound/);
        });

        it('claims each setting key for exactly one route', () => {
            const claimed = new Map();
            for (const route of routes) {
                for (const key of getRouteSettingKeys(route)) {
                    expect(claimed.has(key), `${key} claimed by ${claimed.get(key)}`).toBe(false);
                    claimed.set(key, route.id);
                }
            }
        });

        it('resolves an unset source to the route default', () => {
            expect(resolveRouteSource({}, CONNECTION_ROUTES.merge)).toBe('inherit');
            expect(resolveRouteSource({}, CONNECTION_ROUTES.fallback)).toBe('disabled');
            expect(
                resolveRouteSource({ mergeConnectionSource: 'profile' }, CONNECTION_ROUTES.merge),
            ).toBe('profile');
        });

        it('declares the narrative chain over route ids that exist', () => {
            for (const id of [
                NARRATIVE_CHAIN.primary,
                NARRATIVE_CHAIN.promotionOverride,
                NARRATIVE_CHAIN.fallback,
            ]) {
                expect(CONNECTION_ROUTES, id).toHaveProperty(id);
            }
            expect(NARRATIVE_CHAIN.primary).not.toBe(NARRATIVE_CHAIN.promotionOverride);
        });
    });

    /**
     * The catalogue is also the declaration the settings markup must satisfy: a
     * renamed id would otherwise unhook a route card without failing anywhere.
     */
    describe('connection route panel slots', () => {
        const html = readFileSync(new URL('../settings.html', import.meta.url), 'utf8');
        const slots = getRoutePanels();

        it('declares every id a panel slot owns', () => {
            for (const { route, panel } of slots) {
                for (const id of Object.values(getRoutePanelIds(panel))) {
                    if (id === null) {
                        continue;
                    }
                    expect(html, `${route.id}/${panel.prefix}: #${id}`).toContain(`id="${id}"`);
                }
            }
        });

        it('declares a response-length control for every route', () => {
            const routesWithControl = new Set();
            for (const { route, panel } of slots) {
                const { responseLengthInput } = getRoutePanelIds(panel);
                if (responseLengthInput === null) {
                    continue;
                }
                routesWithControl.add(route.id);
                expect(html, `${route.id}: #${responseLengthInput}`).toContain(
                    `id="${responseLengthInput}"`,
                );
            }
            expect([...routesWithControl].sort()).toEqual(Object.keys(CONNECTION_ROUTES).sort());
        });

        it('shows each slot once, so no control is bound twice', () => {
            const seen = new Set();
            for (const { route, panel } of slots) {
                const { source } = getRoutePanelIds(panel);
                expect(seen.has(source), `${route.id}: ${source}`).toBe(false);
                seen.add(source);
            }
        });
    });
});

describe('retry', () => {
    describe('parseRetryAfter', () => {
        it('converts a numeric retry-after header string to milliseconds', () => {
            expect(parseRetryAfter({ response: { headers: { 'retry-after': '3' } } })).toBe(3000);
        });

        it('prefers the response header over the top-level retryAfter field', () => {
            const error = {
                response: { headers: { 'retry-after': '3' } },
                retryAfter: '5',
            };
            expect(parseRetryAfter(error)).toBe(3000);
        });

        it('clamps a past HTTP-date to a non-negative wait of 0', () => {
            const result = parseRetryAfter({
                response: { headers: { 'retry-after': 'Wed, 01 Jan 2020 00:00:00 GMT' } },
            });
            expect(result).toBe(0);
        });

        it('returns null when no retry-after signal is present or it is unparseable', () => {
            expect(parseRetryAfter({})).toBeNull();
            expect(parseRetryAfter(null)).toBeNull();
            expect(parseRetryAfter({ retryAfter: 'not-a-date' })).toBeNull();
        });
    });

    describe('isRetryableError', () => {
        it('returns false for an AbortError even when its message looks retryable', () => {
            expect(isRetryableError({ name: 'AbortError', message: 'timeout' })).toBe(false);
        });

        it('honors an explicit ConnectionError.retryable boolean', () => {
            expect(isRetryableError({ name: 'ConnectionError', retryable: true })).toBe(true);
            // retryable:false wins even with a retryable-looking message.
            expect(
                isRetryableError({ name: 'ConnectionError', retryable: false, message: 'timeout' }),
            ).toBe(false);
        });

        it('classifies a fetch TypeError as retryable', () => {
            expect(isRetryableError(new TypeError('Failed to fetch'))).toBe(true);
        });

        it('classifies an HTTP status from RETRY_CONFIG.retryableStatuses as retryable on every lookup path', () => {
            // Derive the status from the module's own list; never hardcode the literal.
            const status = RETRY_CONFIG.retryableStatuses[0];
            expect(Number.isFinite(status)).toBe(true);
            expect(isRetryableError({ status })).toBe(true);
            expect(isRetryableError({ response: { status } })).toBe(true);
            expect(isRetryableError({ statusCode: status })).toBe(true);
        });

        it('matches retryable message patterns case-insensitively and rejects unrelated messages', () => {
            expect(isRetryableError({ message: 'Rate limit exceeded' })).toBe(true);
            expect(isRetryableError({ message: 'invalid API key' })).toBe(false);
        });
    });
});

describe('request-retry-policy', () => {
    describe('classifyAttemptRetryStatus', () => {
        it('reports an aborted result when the signal is aborted', () => {
            expect(classifyAttemptRetryStatus(new Error('anything'), true)).toMatchObject({
                aborted: true,
                shouldRetry: false,
                hardFailover: false,
            });
        });

        it('reports an aborted result for the "Aborted by user" message', () => {
            expect(classifyAttemptRetryStatus(new Error('Aborted by user'), false)).toMatchObject({
                aborted: true,
                shouldRetry: false,
            });
        });

        it('reports a hard failover for a hard network error', () => {
            expect(classifyAttemptRetryStatus(new Error('Failed to fetch'), false)).toMatchObject({
                shouldRetry: false,
                hardFailover: true,
            });
        });

        it('retries a retryable-status failure but refuses a client-error status', () => {
            const retryable = { status: RETRY_CONFIG.retryableStatuses[0], message: 'ignored' };
            expect(classifyAttemptRetryStatus(retryable, false)).toMatchObject({
                shouldRetry: true,
                hardFailover: false,
            });

            const clientError = { status: 400, message: 'bad request' };
            expect(classifyAttemptRetryStatus(clientError, false)).toMatchObject({
                shouldRetry: false,
                hardFailover: false,
            });
        });
    });

    describe('isHardNetworkError', () => {
        it('returns false for an error with no message', () => {
            expect(isHardNetworkError({})).toBe(false);
            expect(isHardNetworkError({ message: '' })).toBe(false);
        });

        it.each([
            'Failed to fetch',
            'ECONNREFUSED 127.0.0.1:11434',
            'net::ERR_CONNECTION_REFUSED',
            'net::ERR_NAME_NOT_RESOLVED',
            'net::ERR_INTERNET_DISCONNECTED',
        ])('matches the disconnect substring in %s case-insensitively', (message) => {
            expect(isHardNetworkError({ message })).toBe(true);
        });

        it('returns false for an unrelated message', () => {
            expect(isHardNetworkError({ message: 'invalid API key' })).toBe(false);
        });
    });

    describe('shouldSwitchToRepairRecall', () => {
        const base = {
            attemptResult: { status: 'rejected' },
            attempt: 0,
            maxRetries: 3,
        };

        it('is true when every condition holds and the attempt was a rejected output', () => {
            expect(shouldSwitchToRepairRecall(base)).toBe(true);
        });

        it.each([
            ['attempt at max retries', { attempt: 3 }],
            [
                'result not a rejected output',
                { attemptResult: { status: 'failed', retryable: true } },
            ],
        ])('is false when %s', (_label, override) => {
            expect(shouldSwitchToRepairRecall({ ...base, ...override })).toBe(false);
        });
    });

    describe('getRetryStopReason', () => {
        it('returns hard-failover when the attempt hard-failed', () => {
            expect(getRetryStopReason({ status: 'hard-failover' }, 0, 3)).toBe('hard-failover');
        });

        it('returns non-retryable when the result is not retryable', () => {
            expect(getRetryStopReason({ status: 'failed', retryable: false }, 0, 3)).toBe(
                'non-retryable',
            );
            expect(getRetryStopReason({ status: 'guard-stopped' }, 0, 3)).toBe('non-retryable');
        });

        it('returns retries-exhausted at the retry ceiling and primary-probe-failed when maxRetries is 0', () => {
            expect(getRetryStopReason({ status: 'failed', retryable: true }, 3, 3)).toBe(
                'retries-exhausted',
            );
            expect(getRetryStopReason({ status: 'rejected' }, 3, 3)).toBe('retries-exhausted');
            expect(getRetryStopReason({ status: 'failed', retryable: true }, 0, 0)).toBe(
                'primary-probe-failed',
            );
        });

        it('returns "" while retries remain', () => {
            expect(getRetryStopReason({ status: 'failed', retryable: true }, 1, 3)).toBe('');
            expect(getRetryStopReason({ status: 'rejected' }, 1, 3)).toBe('');
        });
    });
});
