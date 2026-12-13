// Build every packed context file in one shot. A failing pack must not stop the
// remaining packs, so the runs are sequential and the exit code is the
// aggregate result. Usage: npm run repomix
import { spawnSync } from 'node:child_process';
import process from 'node:process';

const configs = [
    'repomix-source-full.json',
    'repomix-source-hybrid.json',
    'repomix-tests-full.json',
];

let failed = false;
for (const config of configs) {
    console.log(`\n=== repomix -c ${config}`);
    const { status } = spawnSync('repomix', ['-c', config], { stdio: 'inherit', shell: true });
    if (status !== 0) {
        failed = true;
    }
}
process.exit(failed ? 1 : 0);
