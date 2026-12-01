import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export async function stageCentralWeb({
    source = fileURLToPath(new URL('../apps/web/dist/', import.meta.url)),
    destination = fileURLToPath(new URL('../apps/server/dist/public/', import.meta.url)),
} = {}) {
    await rm(destination, { recursive: true, force: true });
    await mkdir(destination, { recursive: true });
    await cp(source, destination, { recursive: true });
}

const isDirectEntry = Boolean(
    process.argv[1] &&
        (process.platform === 'win32'
            ? path.resolve(process.argv[1]).toLowerCase() ===
              path.resolve(fileURLToPath(import.meta.url)).toLowerCase()
            : path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))),
);
if (isDirectEntry) {
    let source;
    let destination;
    for (let i = 2; i < process.argv.length; i += 1) {
        if (process.argv[i] === '--source' && process.argv[i + 1]) {
            source = process.argv[++i];
        } else if (process.argv[i] === '--destination' && process.argv[i + 1]) {
            destination = process.argv[++i];
        }
    }
    await stageCentralWeb({ source, destination });
}
