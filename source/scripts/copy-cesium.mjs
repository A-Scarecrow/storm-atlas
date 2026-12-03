import { cp, mkdir } from 'node:fs/promises'

const source = new URL('../node_modules/cesium/Build/Cesium/', import.meta.url)
const output = new URL('../../dist/cesium/', import.meta.url)
await mkdir(output, { recursive: true })
await Promise.all(['Assets', 'ThirdParty', 'Widgets', 'Workers'].map(
  (folder) => cp(new URL(folder, source), new URL(folder, output), { recursive: true }),
))

