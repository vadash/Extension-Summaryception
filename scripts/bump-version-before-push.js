import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const LOG_PREFIX = '[Summaryception]';
const SKIP_ENV = 'SUMMARYCEPTION_SKIP_VERSION_BUMP';
const VERSION_FILES = ['package.json', 'package-lock.json', 'manifest.json'];
const BUMP_SUBJECT_PREFIX = 'chore: bump version to';
const BUMP_INTERVAL_SECONDS = 3600;
const MAIN_REF = 'refs/heads/main';
const MAIN_BRANCH = 'main';
const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const runGit = (args, options = {}) =>
    execFileSync('git', args, {
        cwd: repoRoot,
        encoding: 'utf8',
        env: { ...process.env, ...options.env },
        stdio: options.stdio ?? 'pipe',
    });

const readJson = (fileName) => JSON.parse(readFileSync(resolve(repoRoot, fileName), 'utf8'));

const writeJson = (fileName, data) => {
    writeFileSync(resolve(repoRoot, fileName), `${JSON.stringify(data, null, 4)}\n`);
};

const getNextMinorVersion = (version) => {
    const match = /^(\d+)\.(\d+)\.\d+$/u.exec(version);

    if (!match) {
        throw new Error(`Expected MAJOR.MINOR.PATCH version, received "${version}".`);
    }

    const major = Number.parseInt(match[1], 10);
    const minor = Number.parseInt(match[2], 10) + 1;

    return `${major}.${minor}.0`;
};

/** Push ref lines from stdin (`<local ref> <local sha> <remote ref> <remote sha>`). */
const readPushRefs = async () => {
    if (process.stdin.isTTY) {
        return [];
    }
    process.stdin.setEncoding('utf8');
    let data = '';
    for await (const chunk of process.stdin) {
        data += chunk;
    }
    return data.trim().split('\n').filter(Boolean);
};

const pushesMain = (refLines) => refLines.some((line) => line.trim().split(/\s+/u)[2] === MAIN_REF);

const isOnMain = () => runGit(['rev-parse', '--abbrev-ref', 'HEAD']).trim() === MAIN_BRANCH;

/** Latest version-bump commit, if any. */
const lastBump = () => {
    const out = runGit(['log', '-1', '--format=%H %ct', `--grep=${BUMP_SUBJECT_PREFIX}`]).trim();
    if (!out) {
        return null;
    }
    const [sha, committedAt] = out.split(' ');
    return { sha, time: Number.parseInt(committedAt, 10) };
};

const isCodeFile = (fileName) =>
    !fileName.startsWith('.beads/') &&
    !/\.md$/iu.test(fileName) &&
    !VERSION_FILES.includes(fileName);

/** Non-doc, non-version changes since the last bump (or since the root when unborn). */
const codeChangedSince = (sha) => {
    const files = runGit(['diff', '--name-only', sha ? `${sha}..HEAD` : 'HEAD'])
        .trim()
        .split('\n')
        .filter(Boolean);
    return files.some(isCodeFile);
};

const updateVersions = (nextVersion) => {
    const packageJson = readJson('package.json');
    const packageLock = readJson('package-lock.json');
    const manifestJson = readJson('manifest.json');

    packageJson.version = nextVersion;
    packageLock.version = nextVersion;
    packageLock.packages[''].version = nextVersion;
    manifestJson.version = nextVersion;

    writeJson('package.json', packageJson);
    writeJson('package-lock.json', packageLock);
    writeJson('manifest.json', manifestJson);
};

const commitVersionBump = (nextVersion) => {
    runGit(['add', '--', ...VERSION_FILES], { stdio: 'inherit' });
    runGit(['commit', '--no-verify', '-m', `${BUMP_SUBJECT_PREFIX} ${nextVersion}`], {
        env: { [SKIP_ENV]: '1' },
        stdio: 'inherit',
    });
};

const skip = (reason) => {
    console.log(`${LOG_PREFIX} Version bump skipped: ${reason}.`);
};

const main = async () => {
    if (process.env[SKIP_ENV] === '1') {
        return;
    }
    const refLines = await readPushRefs();
    if (!pushesMain(refLines)) {
        skip('no push to main');
        return;
    }
    if (!isOnMain()) {
        skip('HEAD is not on main');
        return;
    }
    const bump = lastBump();
    if (bump && Date.now() / 1000 - bump.time < BUMP_INTERVAL_SECONDS) {
        skip('last bump was less than an hour ago');
        return;
    }
    if (!codeChangedSince(bump?.sha ?? null)) {
        skip('no code changes since the last bump');
        return;
    }

    const packageJson = readJson('package.json');
    const nextVersion = getNextMinorVersion(packageJson.version);

    updateVersions(nextVersion);
    commitVersionBump(nextVersion);
    console.log(`${LOG_PREFIX} Bumped version to ${nextVersion}.`);
};

await main();
