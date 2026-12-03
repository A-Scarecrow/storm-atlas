export function asset(path: string): string {
  return new URL(import.meta.env.BASE_URL + path, document.baseURI).href
}

export async function readJson<T>(path: string): Promise<T> {
  const response = await fetch(asset(path))
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${path}`)
  return response.json() as Promise<T>
}
