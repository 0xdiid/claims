import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { safeStorage } from 'electron'
import type { Secrets } from './config.js'

// Keys are encrypted with the OS keychain's key and never sent back to the page.
const file = (dir: string) => join(dir, 'secrets.json')

export async function readSecrets(dir: string): Promise<Secrets> {
  let raw: Record<string, string>
  try {
    raw = JSON.parse(readFileSync(file(dir), 'utf8'))
  } catch {
    return {}
  }
  const entries = await Promise.all(
    Object.entries(raw).map(async ([k, v]) => [k, (await safeStorage.decryptStringAsync(Buffer.from(v, 'base64'))).result] as const),
  )
  return Object.fromEntries(entries)
}

export async function writeSecrets(dir: string, patch: Secrets) {
  if (!(await safeStorage.isAsyncEncryptionAvailable())) throw new Error('The OS keychain is not available, so keys cannot be saved; set them as environment variables')
  const next = { ...(await readSecrets(dir)), ...patch }
  const entries = await Promise.all(
    Object.entries(next)
      .filter((e): e is [string, string] => Boolean(e[1]))
      .map(async ([k, v]) => [k, (await safeStorage.encryptStringAsync(v)).toString('base64')] as const),
  )
  mkdirSync(dir, { recursive: true })
  writeFileSync(file(dir), JSON.stringify(Object.fromEntries(entries), null, 2) + '\n')
  chmodSync(file(dir), 0o600)
}
