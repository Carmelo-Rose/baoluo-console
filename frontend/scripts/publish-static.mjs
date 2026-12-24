import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// FastAPI keeps /static/arco for the Vue fallback. By default this script only
// refreshes console/web/arco and does not overwrite the React default entry.
// Pass --set-default to restore Vue as console/web/index.html for rollback.
const setDefault = process.argv.includes('--set-default');
const source = new URL('../../console/web/arco/index.html', import.meta.url);
const target = new URL('../../console/web/index.html', import.meta.url);
await mkdir(fileURLToPath(new URL('../../console/web/', import.meta.url)), { recursive: true });
if (setDefault) await copyFile(source, target);
await copyFile(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), new URL('../../console/web/arco/THIRD_PARTY_NOTICES.md', import.meta.url));
