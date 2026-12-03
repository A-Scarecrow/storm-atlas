export function asset(path: string): string {
  const appRoot = new URL(import.meta.env.BASE_URL, document.baseURI)
  const runtimePath = path.startsWith('textures/') ? `data/${path}` : path
  const relativePath = runtimePath.startsWith('data/') ? `../${runtimePath}` : runtimePath
  return new URL(relativePath, appRoot).href
}

export async function readJson<T>(path: string): Promise<T> {
  const response = await fetch(asset(path))
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`)
  return response.json() as Promise<T>
}
