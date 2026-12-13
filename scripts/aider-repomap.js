// Generates Aider repo maps for src/ and tests/, plus full docs, into repomap/.
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { estimateTokenCount } from 'tokenx';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const outDir = join(root, 'repomap');
const DEFAULTS = { sourceTokens: 150_000, testTokens: 50_000 };
const MAP_FILE_LINE = /^[^\s│#].*\.(?:[cm]?[jt]sx?|html|css|json):?$/u;
const AIDER_FLAGS = [
    '--map-multiplier-no-files',
    '1',
    '--subtree-only',
    '--no-gitignore',
    '--no-add-gitignore-files',
    '--no-show-model-warnings',
    '--no-check-update',
    '--no-analytics',
    '--no-pretty',
    '--no-auto-commits',
    '--no-restore-chat-history',
    '--yes-always',
    '--no-stream',
];

/**
 * Print a fatal error and exit.
 * @param {string} message
 * @returns {never}
 */
function fail(message) {
    console.error(message);
    process.exit(1);
}

/**
 * Parse token-cap options.
 * @param {string[]} argv
 * @returns {{ sourceTokens: number, testTokens: number }}
 */
function parseArgs(argv) {
    const options = { ...DEFAULTS };
    for (let index = 0; index < argv.length; index++) {
        const flag = argv[index];
        if (flag === '--help' || flag === '-h') {
            console.log(
                'Usage: node scripts/aider-repomap.js [--source-tokens N] [--test-tokens N]',
            );
            process.exit(0);
        }
        if (flag !== '--source-tokens' && flag !== '--test-tokens') {
            fail(`Unknown option: ${flag}`);
        }
        const value = Number(argv[++index]);
        if (!Number.isInteger(value) || value <= 0) {
            fail(`${flag} needs a positive integer`);
        }
        if (flag === '--source-tokens') {
            options.sourceTokens = value;
        } else {
            options.testTokens = value;
        }
    }
    return options;
}

/**
 * Run Aider on one subtree and return its map with the startup chatter removed.
 * Force UTF-8 stdout: the map contains `⋮` and `│`, which Python cannot encode
 * to the Windows ANSI code page when Node captures a pipe.
 * @param {string} cwd
 * @param {number} tokens
 * @returns {string}
 */
function runAider(cwd, tokens) {
    const result = spawnSync(
        'aider',
        [
            '--show-repo-map',
            '--map-tokens',
            String(tokens),
            ...AIDER_FLAGS,
            '--input-history-file',
            join(outDir, '.aider.input.history'),
            '--chat-history-file',
            join(outDir, '.aider.chat.history.md'),
        ],
        {
            cwd,
            encoding: 'utf8',
            maxBuffer: 32 * 1024 * 1024,
            env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
        },
    );
    if (result.error) {
        if (result.error.code === 'ENOENT') {
            fail('aider not found; install aider-chat first');
        }
        fail(`aider failed: ${result.error.message}`);
    }
    if (result.status !== 0) {
        fail(`aider exited with ${result.status}\n${result.stderr || result.stdout}`);
    }
    const lines = result.stdout.replaceAll('\r\n', '\n').split('\n');
    const start = lines.findIndex((line) => MAP_FILE_LINE.test(line));
    if (start === -1) {
        fail('aider did not print a repo map');
    }
    return lines
        .slice(start)
        .map((line) => (MAP_FILE_LINE.test(line) ? line.replaceAll('\\', '/') : line))
        .join('\n')
        .trimEnd();
}

/**
 * Write one map with a header.
 * @param {string} file
 * @param {string} title
 * @param {string} map
 * @param {number} tokens
 * @returns {void}
 */
function writeMap(file, title, map, tokens) {
    const cap = tokens.toLocaleString('en-US');
    const header = `# ${title}\n\nAider repo map: Tree-sitter symbols ranked by Personalized PageRank. Token cap: ${cap}. Paths are relative to the repository root; full source is in the repomix packs.\n\n`;
    writeFileSync(join(outDir, file), `${header}${map}\n`);
}

/**
 * List Markdown files under a directory, sorted.
 * @param {string} dir
 * @returns {string[]}
 */
function walkMarkdown(dir) {
    const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name),
    );
    return entries.flatMap((entry) => {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
            return walkMarkdown(full);
        }
        return entry.name.endsWith('.md') ? [full] : [];
    });
}

/**
 * Write every project doc uncompressed, with no token cap.
 * @returns {void}
 */
function writeDocs() {
    const files = ['README.md', 'AGENTS.md', 'GLOSSARY.md'].map((name) => join(root, name));
    const sections = [...files, ...walkMarkdown(join(root, 'docs'))].map((file) => {
        const name = relative(root, file).split(sep).join('/');
        return `===== FILE: ${name} =====\n\n${readFileSync(file, 'utf8').trimEnd()}\n`;
    });
    const header =
        '# Summaryception documentation\n\nFull text, no token cap. Generated by `npm run repomap`.\n\n';
    writeFileSync(join(outDir, 'docs.md'), `${header}${sections.join('\n')}\n`);
}

/**
 * Report the generated file's token count and cap.
 * @param {string} file
 * @param {number | undefined} cap
 * @returns {void}
 */
function report(file, cap) {
    const text = readFileSync(join(outDir, file), 'utf8');
    const tokens = estimateTokenCount(text).toLocaleString('en-US');
    const budget = cap === undefined ? 'no cap' : `cap ${cap.toLocaleString('en-US')}`;
    console.log(`${file}: ~${tokens} tokens (${budget})`);
}

const options = parseArgs(process.argv.slice(2));
mkdirSync(outDir, { recursive: true });
writeMap(
    'source.md',
    'Summaryception source map',
    runAider(join(root, 'src'), options.sourceTokens),
    options.sourceTokens,
);
writeMap(
    'tests.md',
    'Summaryception tests map',
    runAider(join(root, 'tests'), options.testTokens),
    options.testTokens,
);
writeDocs();
for (const name of ['.aider.chat.history.md', '.aider.input.history']) {
    rmSync(join(outDir, name), { force: true });
}
report('source.md', options.sourceTokens);
report('tests.md', options.testTokens);
report('docs.md');
