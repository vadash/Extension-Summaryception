#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';

const TAIL_LINES = Number.parseInt(process.env.PRECOMMIT_ERROR_LINES || '60', 10);
const passed = [];

const npmCli = findNpmCli();

// Snapshot of the index before the hook stages anything. A failed commit
// must leave the staging area exactly as found instead of rotting into a
// stale mix of staged-old plus unstaged-new.
let stagedTree = null;
try {
    stagedTree = execFileSync('git', ['write-tree'], { encoding: 'utf8', stdio: 'pipe' }).trim();
} catch {
    stagedTree = null;
}

/** Best-effort restore of the pre-hook index; the failure is already loud. */
function restoreIndex() {
    if (!stagedTree) {
        return;
    }
    try {
        execFileSync('git', ['read-tree', stagedTree], { stdio: 'pipe' });
    } catch {
        // Best-effort only; the commit already failed loudly.
    }
}

/** Find the npm CLI entrypoint for the current Node installation. */
function findNpmCli() {
    const nodeDir = path.dirname(process.execPath);
    const candidates = [
        path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
        path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    ];
    const found = candidates.find((candidate) => fs.existsSync(candidate));
    if (!found) {
        console.error('FAIL setup');
        console.error('Unable to locate npm-cli.js for this Node installation.');
        process.exit(1);
    }
    return found;
}

/** @param {unknown} output @returns {string} */
function tailOutput(output) {
    return String(output || '')
        .trim()
        .split(/\r?\n/)
        .slice(-TAIL_LINES)
        .join('\n');
}

/**
 * @param {string} label @param {string[]} args
 * @param args
 */
function runNpm(label, args) {
    try {
        execFileSync(process.execPath, [npmCli, ...args], {
            encoding: 'utf8',
            env: process.env,
            stdio: 'pipe',
        });
        passed.push(label);
    } catch (error) {
        console.error(`FAIL ${label}`);
        const output = `${error.stdout || ''}${error.stderr || ''}`;
        console.error(tailOutput(output));
        restoreIndex();
        process.exit(error.status || 1);
    }
}

runNpm('tsc', ['exec', '--', 'tsc', '--noEmit', '--pretty', 'false']);
runNpm('contracts', ['run', 'lint:contracts']);
// Auto-format the whole repo and stage anything prettier rewrote.
// Runs before lint-staged so staged files are already formatted, and
// before tests so the committed state is canonical. Unsafe on purpose.
runNpm('format', ['exec', '--', 'prettier', '--write', '.']);
try {
    execFileSync('git', ['add', '-A'], { stdio: 'pipe' });
} catch (error) {
    console.error('FAIL git-add');
    console.error(tailOutput(`${error.stdout || ''}${error.stderr || ''}`));
    restoreIndex();
    process.exit(error.status || 1);
}
runNpm('lint-staged', ['exec', '--', 'lint-staged', '--verbose']);
runNpm('tests', ['test']);

console.log(`PASS ${passed.join(' | ')}`);
