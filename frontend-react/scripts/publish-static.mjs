import { copyFile, mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'

// Publish the React build as the default console entry. The service machine
// does not need Node: operators can git pull the prebuilt files and restart.
const source = new URL('../../console/web/react/index.html', import.meta.url)
const target = new URL('../../console/web/index.html', import.meta.url)
await mkdir(fileURLToPath(new URL('../../console/web/', import.meta.url)), {
  recursive: true,
})
await copyFile(source, target)
