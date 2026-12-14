import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SLIDER_LIMITS, defaultSettings } from '../src/foundation/constants.js';

describe('adr-shape', () => {
    /**
     * ADR shape contract (ADR-0025).
     *
     * Pins the mechanical half of the shape only: titles, allowed sections, status
     * frontmatter, retired numbers, and that every cited number resolves. Prose and
     * length are deliberately unasserted.
     */
    const ROOT = fileURLToPath(new URL('..', import.meta.url));
    const ADR_DIR = join(ROOT, 'docs', 'adr');
    const README_PATH = join(ADR_DIR, 'README.md');
    const SCANNED_DIRS = ['src', 'tests', 'docs'];
    const SCANNED_FILES = ['AGENTS.md', 'GLOSSARY.md'];
    const SCANNED_EXTENSIONS = ['.js', '.md'];
    const IGNORED_DIRS = new Set(['node_modules', '.git', 'dist', 'report', 'coverage']);
    const OPTIONAL_SECTIONS = ['Decision', 'Considered Options', 'Consequences'];
    const STATUS_PATTERN = /^(proposed|accepted|deprecated|superseded by ADR-\d{4})$/;
    const CITATION_PATTERN = /\bADR-(\d{4})\b/g;
    const RETIRED_ROW_PATTERN = /^\|\s*(\d{4})\s*\|([^|]*)\|([^|]*)\|/gm;

    function collectFiles(dir) {
        const found = [];
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (!IGNORED_DIRS.has(entry.name)) {
                    found.push(...collectFiles(join(dir, entry.name)));
                    continue;
                }
            } else if (SCANNED_EXTENSIONS.includes(entry.name.slice(entry.name.lastIndexOf('.')))) {
                found.push(join(dir, entry.name));
            }
        }
        return found;
    }

    /**
     * Every file whose citations are checked: the ADRs, the scanned tree, and the
     * two root documents.
     * @returns {string[]}
     */
    function collectCitationSources() {
        const sources = [...collectFiles(ADR_DIR)];
        for (const dir of SCANNED_DIRS) {
            sources.push(...collectFiles(join(ROOT, dir)));
        }
        for (const file of SCANNED_FILES) {
            sources.push(join(ROOT, file));
        }
        return [...new Set(sources)];
    }

    /**
     * Parse one ADR source into the facts the shape contract asserts.
     * @param {string} raw - Raw markdown
     * @returns {{status: string|null, title: string|null, sections: string[], body: string}}
     */
    function parseAdr(raw) {
        const lines = raw.split(/\r?\n/);
        let cursor = 0;
        const status = readStatus(lines);
        if (status !== null) {
            // Skip the frontmatter block: its opening and closing fences plus its keys.
            cursor = lines.indexOf('---', 1) + 1;
        }
        const rest = lines.slice(cursor);
        return {
            status,
            title: (rest.find((line) => line.startsWith('# ')) ?? '').replace(/^#\s+/, '') || null,
            sections: rest
                .filter((line) => line.startsWith('## '))
                .map((line) => line.replace(/^##\s+/, '').trim()),
            body: rest.join('\n'),
        };
    }

    /**
     * Read the `status:` key from a leading YAML frontmatter block.
     * @param {string[]} lines - Raw source lines
     * @returns {string|null}
     */
    function readStatus(lines) {
        if (lines[0]?.trim() !== '---') {
            return null;
        }
        const end = lines.indexOf('---', 1);
        if (end === -1) {
            return null;
        }
        const match = /^status:\s*(.+)$/m.exec(lines.slice(1, end).join('\n'));
        return match ? match[1].trim() : null;
    }

    /**
     * Read the retired-number table from the ADR README. A retired number has
     * no file, so this table is the only record of it and the only thing that lets
     * a live ADR cite it.
     * @returns {Map<string, {title: string, supersededBy: string|null}>}
     */
    function readRetired() {
        const retired = new Map();
        if (!existsSync(README_PATH)) {
            return retired;
        }
        for (const match of readFileSync(README_PATH, 'utf8').matchAll(RETIRED_ROW_PATTERN)) {
            retired.set(match[1], {
                title: match[2].trim(),
                supersededBy: /\d{4}/.exec(match[3])?.[0] ?? null,
            });
        }
        return retired;
    }

    /** One ADR per file, with its number lifted from the filename. */
    const adrs = readdirSync(ADR_DIR)
        .filter((name) => /^\d{4}-.+\.md$/.test(name))
        .sort()
        .map((name) => ({
            name,
            number: name.slice(0, 4),
            path: join(ADR_DIR, name),
            ...parseAdr(readFileSync(join(ADR_DIR, name), 'utf8')),
        }));

    /** Retired numbers, whose files are gone. */
    const retired = readRetired();

    /** Live numbers, plus the retired ones a successor is allowed to cite. */
    const liveNumbers = new Set(adrs.map((adr) => adr.number));
    const citableViewNumbers = new Set([...liveNumbers, ...retired.keys()]);

    describe('ADR shape', () => {
        it('covers the ADR directory', () => {
            expect(adrs.length).toBeGreaterThan(0);
        });

        it('gives every ADR a title that states the decision, without repeating its number', () => {
            for (const adr of adrs) {
                expect(adr.title, `${adr.name}: missing "# " title`).not.toBeNull();
                expect(adr.title, `${adr.name}: title repeats the ADR number`).not.toMatch(
                    /^\d{4}\s*[—:-]/,
                );
            }
        });

        it('uses only the three optional sections', () => {
            for (const adr of adrs) {
                for (const section of adr.sections) {
                    expect(
                        OPTIONAL_SECTIONS,
                        `${adr.name}: unexpected section "${section}"`,
                    ).toContain(section);
                }
            }
        });

        it('records supersession as status frontmatter that resolves to a live ADR', () => {
            for (const adr of adrs) {
                if (adr.status === null) {
                    continue;
                }
                expect(adr.status, `${adr.name}: illegal status "${adr.status}"`).toMatch(
                    STATUS_PATTERN,
                );
                const target = /superseded by ADR-(\d{4})/.exec(adr.status)?.[1];
                if (target) {
                    expect(
                        liveNumbers,
                        `${adr.name}: superseded by non-live ADR-${target}`,
                    ).toContain(target);
                    expect(target, `${adr.name}: superseded by itself`).not.toBe(adr.number);
                }
            }
        });

        it('states no supersession as a prose banner', () => {
            for (const adr of adrs) {
                expect(adr.body, `${adr.name}: prose supersession banner`).not.toMatch(
                    /^>\s*Superseded by/im,
                );
            }
        });

        it('keeps every retired number spent and its successor live', () => {
            for (const [number, entry] of retired) {
                expect(
                    liveNumbers,
                    `retired ${number}: a live file claims a spent number`,
                ).not.toContain(number);
                expect(entry.title, `retired ${number}: no title recorded`).not.toBe('');
                expect(
                    entry.supersededBy,
                    `retired ${number}: no successor recorded`,
                ).not.toBeNull();
                expect(
                    liveNumbers,
                    `retired ${number}: successor ADR-${entry.supersededBy} is not a live file`,
                ).toContain(entry.supersededBy);
            }
        });

        it('resolves every cited ADR number', () => {
            for (const file of collectCitationSources()) {
                const raw = readFileSync(file, 'utf8');
                for (const [, number] of raw.matchAll(CITATION_PATTERN)) {
                    expect(
                        citableViewNumbers,
                        `${relative(ROOT, file)}: cites unknown ADR-${number}`,
                    ).toContain(number);
                }
            }
        });
    });
});

describe('module-boundaries', () => {
    const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url));
    const FOUNDATION_DIR = resolve(SRC_DIR, 'foundation');
    const CONTEXT_MODULE = resolve(FOUNDATION_DIR, 'context.js');

    /**
     * The pure modules: their whole point is that they run with no host context,
     * so a test of theirs needs no installed SillyTavern stub. This file holds
     * that property to account, since nothing else can: the static boundary rules
     * allow a foundation module to import the host facade.
     */
    const HOST_FREE_MODULES = [
        resolve(FOUNDATION_DIR, 'utils.js'),
        resolve(FOUNDATION_DIR, 'settings-normalizer.js'),
        resolve(SRC_DIR, 'core/snippet-provenance.js'),
    ];

    /**
     * Every relative module specifier a file imports, resolved to a path.
     * @param {string} file
     * @returns {string[]}
     */
    function importedModules(file) {
        const source = readFileSync(file, 'utf8');
        const specifiers = source.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g);
        return [...specifiers].map((match) => resolve(dirname(file), match[1]));
    }

    /**
     * The transitive module graph reachable from one entry point.
     * @param {string} entry
     * @returns {Set<string>}
     */
    function moduleGraph(entry) {
        const reachable = new Set();
        const pending = [entry];
        while (pending.length > 0) {
            const file = /** @type {string} */ (pending.pop());
            if (reachable.has(file)) {
                continue;
            }
            reachable.add(file);
            pending.push(...importedModules(file));
        }
        return reachable;
    }

    describe('module boundaries', () => {
        it('never lets a foundation module import core', () => {
            const offenders = [];
            for (const name of readdirSync(FOUNDATION_DIR)) {
                if (!name.endsWith('.js')) {
                    continue;
                }
                const file = resolve(FOUNDATION_DIR, name);
                for (const imported of importedModules(file)) {
                    if (relative(SRC_DIR, imported).startsWith('core/')) {
                        offenders.push(`${name} -> ${relative(SRC_DIR, imported)}`);
                    }
                }
            }
            expect(offenders).toEqual([]);
        });

        it('keeps every host-free module free of the host facade, transitively', () => {
            const offenders = HOST_FREE_MODULES.filter((entry) =>
                moduleGraph(entry).has(CONTEXT_MODULE),
            );
            expect(offenders.map((file) => relative(SRC_DIR, file))).toEqual([]);
        });
    });
});

describe('settings-bind-coverage', () => {
    const SETTINGS_HTML_URL = new URL('../settings.html', import.meta.url);
    const BIND_OWNER_URLS = [
        new URL('../src/entry/ui-events.js', import.meta.url),
        new URL('../src/entry/ui.js', import.meta.url),
    ];

    /**
     * Scan raw settings markup for checkbox controls bound through
     * `data-sc-setting`. Plain-regex scan, no DOM (see settings-bounds.test.js).
     * @param {string} html - Raw settings template source
     * @returns {string[]} Sorted bound checkbox ids
     */
    function parseBoundCheckboxes(html) {
        const ids = new Set();
        for (const tag of html.match(/<input\b[^>]*>/g) ?? []) {
            if (/<input\b[^>]*type="checkbox"[^>]*data-sc-setting="[^"]*"[^>]*>/.test(tag)) {
                const id = tag.match(/(?<![\w-])id="([^"]*)"/)?.[1];
                if (id) {
                    ids.add(id);
                }
            }
        }
        return [...ids].sort();
    }

    /**
     * Collect every `'#sc_*'` selector literal a bind owner references.
     * @param {string} source - Bind owner source
     * @returns {Set<string>} Referenced ids without the `#`
     */
    function parseSelectorRefs(source) {
        const refs = new Set();
        for (const match of source.matchAll(/'#(sc_[a-z0-9_]+)'/g)) {
            refs.add(match[1]);
        }
        return refs;
    }

    describe('settings checkbox bind coverage', () => {
        const html = readFileSync(SETTINGS_HTML_URL, 'utf8');
        const checkboxes = parseBoundCheckboxes(html);
        const refs = new Set();
        for (const url of BIND_OWNER_URLS) {
            for (const id of parseSelectorRefs(readFileSync(url, 'utf8'))) {
                refs.add(id);
            }
        }

        it('binds every data-sc-setting checkbox through one owner', () => {
            expect(checkboxes.length).toBeGreaterThan(0);
            expect(checkboxes.filter((id) => !refs.has(id))).toEqual([]);
        });
    });
});

describe('settings-bounds', () => {
    const SETTINGS_HTML_URL = new URL('../settings.html', import.meta.url);

    /**
     * Scan the raw source with a plain regex because the bounds checks must run
     * in plain node, with no DOM.
     * @param {string} html - Raw settings template source
     * @returns {Array<{id: string|null, type: string|null, key: string|null, min: string|null, max: string|null, step: string|null, value: string|null}>}
     */
    function parseInputs(html) {
        const inputs = [];
        for (const tag of html.match(/<input\b[^>]*>/g) ?? []) {
            const attr = (name) =>
                tag.match(new RegExp(`(?<![\\w-])${name}="([^"]*)"`))?.[1] ?? null;
            inputs.push({
                id: attr('id'),
                type: attr('type'),
                key: attr('data-sc-slider-setting') ?? attr('data-sc-setting'),
                min: attr('min'),
                max: attr('max'),
                step: attr('step'),
                value: attr('value'),
            });
        }
        return inputs;
    }

    /**
     * Scan select blocks with the same plain-regex approach: numeric selects carry
     * data-sc-type="number" and expose their bound as option values.
     * @param {string} html - Raw settings template source
     * @returns {Array<{id: string|null, type: string|null, key: string|null, options: Array<number>}>}
     */
    function parseSelects(html) {
        const selects = [];
        for (const block of html.match(/<select\b[^>]*>[\s\S]*?<\/select>/g) ?? []) {
            const open = block.match(/<select\b[^>]*>/)?.[0] ?? '';
            const attr = (name) =>
                open.match(new RegExp(`(?<![\\w-])${name}="([^"]*)"`))?.[1] ?? null;
            selects.push({
                id: attr('id'),
                type: attr('data-sc-type'),
                key: attr('data-sc-slider-setting') ?? attr('data-sc-setting'),
                options: [...block.matchAll(/<option\b[^>]*value="([^"]*)"[^>]*>/g)].map((match) =>
                    Number(match[1]),
                ),
            });
        }
        return selects;
    }

    /** @param {string|null} raw - Attribute value; absent attributes stay null */
    const num = (raw) => (raw === null ? null : Number(raw));

    /**
     * @param {string} raw - value attribute text
     * @returns {number}
     */
    function decodeDefault(raw) {
        const kMatch = /^(\d+)k$/i.exec(raw.trim());
        return kMatch ? Number(kMatch[1]) * 1000 : Number(raw);
    }

    describe('settings.html bounds agreement', () => {
        const html = readFileSync(SETTINGS_HTML_URL, 'utf8');
        const inputs = parseInputs(html);
        const selects = parseSelects(html);
        // Registry-governed controls. Range sliders carry data-sc-slider-setting.
        // Numeric steppers carry data-sc-setting.
        const boundsControls = inputs.filter(
            (el) => (el.type === 'range' || el.type === 'number') && el.key !== null,
        );
        // Numeric selects carry data-sc-type="number" and expose their range as options.
        const selectBoundsControls = selects.filter(
            (el) => el.type === 'number' && el.key !== null,
        );
        // Sliders and their partner text displays, wherever a default is rendered.
        const defaultValueBearers = inputs.filter(
            (el) =>
                el.key !== null &&
                el.value !== null &&
                (el.type === 'range' || el.type === 'text' || el.type === 'number'),
        );

        it('covers exactly the slider keys present in settings.html, both directions', () => {
            expect(
                [
                    ...new Set([...boundsControls, ...selectBoundsControls].map((el) => el.key)),
                ].sort(),
            ).toEqual(Object.keys(SLIDER_LIMITS).sort());
        });

        it('matches every min/max/step attribute to the registry bounds', () => {
            for (const el of boundsControls) {
                const limits = SLIDER_LIMITS[el.key];
                expect(
                    limits,
                    `settings.html #${el.id}: key "${el.key}" missing from SLIDER_LIMITS`,
                ).toBeDefined();
                expect(num(el.min), `#${el.id} (${el.key}) min`).toBe(limits.MIN);
                expect(num(el.max), `#${el.id} (${el.key}) max`).toBe(limits.MAX);
                expect(num(el.step), `#${el.id} (${el.key}) step`).toBe(limits.STEP);
            }
        });

        it('matches every numeric select option list to the registry stepped range', () => {
            expect(selectBoundsControls.length).toBeGreaterThan(0);
            for (const el of selectBoundsControls) {
                const limits = SLIDER_LIMITS[el.key];
                expect(
                    limits,
                    `settings.html #${el.id}: key "${el.key}" missing from SLIDER_LIMITS`,
                ).toBeDefined();
                if (limits.MAX === null) {
                    continue;
                }
                const expected = [];
                for (let value = limits.MIN; value <= limits.MAX; value += limits.STEP) {
                    expected.push(value);
                }
                expect(
                    [...el.options].sort((a, b) => a - b),
                    `#${el.id} (${el.key}) options`,
                ).toEqual(expected);
            }
        });

        it('matches every rendered default value to defaultSettings', () => {
            expect(defaultValueBearers.length).toBeGreaterThan(0);
            for (const el of defaultValueBearers) {
                if (!Object.hasOwn(defaultSettings, el.key)) {
                    continue;
                }
                expect(decodeDefault(el.value), `#${el.id} default for ${el.key}`).toBe(
                    defaultSettings[el.key],
                );
            }
        });
    });
});
