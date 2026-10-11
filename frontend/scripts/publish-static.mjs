import { copyFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

// FastAPI keeps its existing / and /static endpoints. Deploy prebuilt assets,
// never require Node or an npm install on the service machine.
const source = new URL('../../console/web/arco/index.html', import.meta.url);
const target = new URL('../../console/web/index.html', import.meta.url);
await mkdir(fileURLToPath(new URL('../../console/web/', import.meta.url)), { recursive: true });
await copyFile(source, target);
await copyFile(new URL('../THIRD_PARTY_NOTICES.md', import.meta.url), new URL('../../console/web/arco/THIRD_PARTY_NOTICES.md', import.meta.url));
