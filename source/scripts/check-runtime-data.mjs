import { createHash } from 'node:crypto'
import { readFile, readdir } from 'node:fs/promises'

const manifestUrl = new URL('../data/data_manifest.json', import.meta.url)
const published = new URL('../../dist/', import.meta.url)
const { frontend_assets: inventory } = JSON.parse(await readFile(manifestUrl, 'utf8'))
const expected = new Set()

for (const { path, bytes, sha256 } of inventory) {
  if (!/^public\/(data|textures)\/[a-z0-9_-]+(?:[./][a-z0-9_-]+)*$/i.test(path)) {
    throw new Error('Invalid runtime manifest entry: ' + path)
  }
  const relative = path.slice('public/'.length)
  if (expected.has(relative)) throw new Error('Duplicate runtime manifest entry: ' + path)
  expected.add(relative)
  let content
  try {
    content = await readFile(new URL(relative, published))
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new Error('Missing dist/' + relative + '. Restore it from the course package before rebuilding.')
    }
    throw error
  }
  if (content.length !== bytes || createHash('sha256').update(content).digest('hex') !== sha256) {
    throw new Error('Runtime data does not match its SHA-256 record: dist/' + relative)
  }
}

async function checkPublished(folder) {
  const entries = await readdir(new URL(folder + '/', published), { withFileTypes: true })
  for (const entry of entries) {
    const relative = folder + '/' + entry.name
    if (entry.isDirectory()) await checkPublished(relative)
    else if (!entry.isFile() || !expected.has(relative)) {
      throw new Error('Unexpected or linked runtime data: dist/' + relative)
    }
  }
}
await checkPublished('data')
await checkPublished('textures')
console.log('Verified ' + expected.size + ' runtime data and texture files in ../dist.')
