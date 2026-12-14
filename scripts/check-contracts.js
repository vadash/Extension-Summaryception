// Repository contracts that must hold in plain node, without a test runner.
// Usage: npm run lint:contracts
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { SLIDER_LIMITS, defaultSettings } from '../src/foundation/constants.js';

const ROOT = fileURLToPath(new URL('..', import.meta.url));

/** @param {string} message */
function fail(message) {
    console.error(`FAIL ${message}`);
    process.exit(1);
}

/** @param {boolean} condition @param {string} message */
function check(condition, message) {
    if (!condition) {
        fail(message);
    }
}

/** @param {unknown} actual @param {unknown} expected @param {string} message */
function checkEqual(actual, expected, message) {
    if (actual !== expected) {
        fail(`${message}: expected ${String(expected)}, got ${String(actual)}`);
    }
}

/** @param {unknown[]} actual @param {unknown[]} expected @param {string} message */
function checkArrayEqual(actual, expected, message) {
    const actualText = JSON.stringify(actual);
    const expectedText = JSON.stringify(expected);
    if (actualText !== expectedText) {
        fail(`${message}: expected ${expectedText}, got ${actualText}`);
    }
}

/**
 * Architectural decision shape contract.
 *
 * Pins the mechanical half of the shape only: titles, allowed sections, status
 * frontmatter, retired numbers, and that every cited number resolves. Prose and
 * length are deliberately unasserted.
 */
function checkAdrShape() {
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

    /** @param {string} dir @returns {string[]} */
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
     * Every file whose citations are checked: the decisions, the scanned tree, and the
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
     * Parse one decision source into the facts the shape contract asserts.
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
     * Read the retired-number table from the decision index. A retired number has
     * no file, so this table is the only record of it and the only thing that lets
     * a live decision cite it.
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

    /** One decision per file, with its number lifted from the filename. */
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

    check(adrs.length > 0, 'docs/adr: no ADR files found');

    for (const adr of adrs) {
        check(adr.title !== null, `${adr.name}: missing "# " title`);
        if (adr.title !== null) {
            check(!/^\d{4}\s*[—:-]/.test(adr.title), `${adr.name}: title repeats the ADR number`);
        }
        for (const section of adr.sections) {
            check(
                OPTIONAL_SECTIONS.includes(section),
                `${adr.name}: unexpected section "${section}"`,
            );
        }
    }

    for (const adr of adrs) {
        if (adr.status !== null) {
            check(STATUS_PATTERN.test(adr.status), `${adr.name}: illegal status "${adr.status}"`);
            const target = /superseded by ADR-(\d{4})/.exec(adr.status)?.[1];
            if (target) {
                check(liveNumbers.has(target), `${adr.name}: superseded by non-live ADR-${target}`);
                check(target !== adr.number, `${adr.name}: superseded by itself`);
            }
        }
        check(!/^>\s*Superseded by/im.test(adr.body), `${adr.name}: prose supersession banner`);
    }

    for (const [number, entry] of retired) {
        check(!liveNumbers.has(number), `retired ${number}: a live file claims a spent number`);
        check(entry.title !== '', `retired ${number}: no title recorded`);
        check(entry.supersededBy !== null, `retired ${number}: no successor recorded`);
        if (entry.supersededBy !== null) {
            check(
                liveNumbers.has(entry.supersededBy),
                `retired ${number}: successor ADR-${entry.supersededBy} is not a live file`,
            );
        }
    }

    for (const file of collectCitationSources()) {
        const raw = readFileSync(file, 'utf8');
        for (const [, number] of raw.matchAll(CITATION_PATTERN)) {
            check(
                citableViewNumbers.has(number),
                `${relative(ROOT, file)}: cites unknown ADR-${number}`,
            );
        }
    }
}

/**
 * The pure modules: their whole point is that they run with no host context,
 * so a test of theirs needs no installed SillyTavern stub. Nothing else can
 * hold that property to account: the static boundary rules allow a foundation
 * module to import the host facade.
 */
function checkModuleBoundaries() {
    const SRC_DIR = fileURLToPath(new URL('../src', import.meta.url));
    const FOUNDATION_DIR = resolve(SRC_DIR, 'foundation');
    const CONTEXT_MODULE = resolve(FOUNDATION_DIR, 'context.js');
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

    const foundationOffenders = [];
    for (const name of readdirSync(FOUNDATION_DIR)) {
        if (!name.endsWith('.js')) {
            continue;
        }
        const file = resolve(FOUNDATION_DIR, name);
        for (const imported of importedModules(file)) {
            if (relative(SRC_DIR, imported).startsWith('core/')) {
                foundationOffenders.push(`${name} -> ${relative(SRC_DIR, imported)}`);
            }
        }
    }
    check(
        foundationOffenders.length === 0,
        `foundation imports core: ${foundationOffenders.join(', ')}`,
    );

    const hostOffenders = HOST_FREE_MODULES.filter((entry) =>
        moduleGraph(entry).has(CONTEXT_MODULE),
    );
    check(
        hostOffenders.length === 0,
        `host-free modules reach the host facade: ${hostOffenders
            .map((file) => relative(SRC_DIR, file))
            .join(', ')}`,
    );
}

/**
 * Every checkbox bound through `data-sc-setting` must have a matching
 * `'#sc_*'` selector literal in one bind owner.
 */
function checkSettingsBindCoverage() {
    const SETTINGS_HTML = join(ROOT, 'settings.html');
    const BIND_OWNER_FILES = [
        join(ROOT, 'src', 'entry', 'ui-events.js'),
        join(ROOT, 'src', 'entry', 'ui.js'),
    ];

    /**
     * Scan raw settings markup for checkbox controls bound through
     * `data-sc-setting`. Plain-regex scan, no DOM.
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

    const html = readFileSync(SETTINGS_HTML, 'utf8');
    const checkboxes = parseBoundCheckboxes(html);
    const refs = new Set();
    for (const file of BIND_OWNER_FILES) {
        for (const id of parseSelectorRefs(readFileSync(file, 'utf8'))) {
            refs.add(id);
        }
    }

    check(checkboxes.length > 0, 'settings.html: no data-sc-setting checkboxes found');
    const unbound = checkboxes.filter((id) => !refs.has(id));
    check(unbound.length === 0, `unbound data-sc-setting checkboxes: ${unbound.join(', ')}`);
}

/**
 * Numeric controls in settings.html agree with the SLIDER_LIMITS registry and
 * their rendered defaults agree with defaultSettings.
 */
function checkSettingsBounds() {
    const SETTINGS_HTML = join(ROOT, 'settings.html');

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

    const html = readFileSync(SETTINGS_HTML, 'utf8');
    const inputs = parseInputs(html);
    const selects = parseSelects(html);
    // Registry-governed controls. Range sliders carry data-sc-slider-setting.
    // Numeric steppers carry data-sc-setting.
    const boundsControls = inputs.filter(
        (el) => (el.type === 'range' || el.type === 'number') && el.key !== null,
    );
    // Numeric selects carry data-sc-type="number" and expose their range as options.
    const selectBoundsControls = selects.filter((el) => el.type === 'number' && el.key !== null);
    // Sliders and their partner text displays, wherever a default is rendered.
    const defaultValueBearers = inputs.filter(
        (el) =>
            el.key !== null &&
            el.value !== null &&
            (el.type === 'range' || el.type === 'text' || el.type === 'number'),
    );

    const presentKeys = [
        ...new Set([...boundsControls, ...selectBoundsControls].map((el) => el.key)),
    ].sort();
    checkArrayEqual(
        presentKeys,
        Object.keys(SLIDER_LIMITS).sort(),
        'settings.html bound keys vs SLIDER_LIMITS',
    );

    for (const el of boundsControls) {
        const limits = SLIDER_LIMITS[el.key];
        if (!limits) {
            fail(`settings.html #${el.id}: key "${el.key}" missing from SLIDER_LIMITS`);
        }
        checkEqual(num(el.min), limits.MIN, `#${el.id} (${el.key}) min`);
        checkEqual(num(el.max), limits.MAX, `#${el.id} (${el.key}) max`);
        checkEqual(num(el.step), limits.STEP, `#${el.id} (${el.key}) step`);
    }

    check(
        selectBoundsControls.length > 0,
        'settings.html: no numeric select bounds controls found',
    );
    for (const el of selectBoundsControls) {
        const limits = SLIDER_LIMITS[el.key];
        if (!limits) {
            fail(`settings.html #${el.id}: key "${el.key}" missing from SLIDER_LIMITS`);
        }
        if (limits.MAX === null) {
            continue;
        }
        const expected = [];
        for (let value = limits.MIN; value <= limits.MAX; value += limits.STEP) {
            expected.push(value);
        }
        checkArrayEqual(
            [...el.options].sort((a, b) => a - b),
            expected,
            `#${el.id} (${el.key}) options`,
        );
    }

    check(defaultValueBearers.length > 0, 'settings.html: no rendered defaults found');
    for (const el of defaultValueBearers) {
        if (!Object.hasOwn(defaultSettings, el.key)) {
            continue;
        }
        checkEqual(
            decodeDefault(el.value),
            defaultSettings[el.key],
            `#${el.id} default for ${el.key}`,
        );
    }
}

checkAdrShape();
checkModuleBoundaries();
checkSettingsBindCoverage();
checkSettingsBounds();

console.log('PASS contracts');
