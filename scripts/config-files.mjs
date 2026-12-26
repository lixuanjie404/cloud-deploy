import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const PROJECT_ROOT = path.resolve(HERE, '..')
export const DEV_VARS_FILE = path.join(PROJECT_ROOT, '.dev.vars')
export const WRANGLER_FILE = path.join(PROJECT_ROOT, 'wrangler.jsonc')

export function stripJsonc(text) {
  let out = ''
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (ch === '"') {
      out += ch
      i++
      while (i < text.length) {
        if (text[i] === '\\') {
          out += text[i] + (text[i + 1] || '')
          i += 2
          continue
        }
        out += text[i]
        i++
        if (text[i - 1] === '"') break
      }
      continue
    }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i++
      continue
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i++
      i += 2
      continue
    }
    out += ch
    i++
  }
  return out
}

export function parseDevVars(text) {
  const out = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!match) continue
    let value = match[2].trim()
    if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
      value = value.slice(1, -1)
    }
    out[match[1]] = value
  }
  return out
}

export function readDevVars(file = DEV_VARS_FILE) {
  if (!fs.existsSync(file)) return {}
  return parseDevVars(fs.readFileSync(file, 'utf8'))
}

export function readWranglerVars(file = WRANGLER_FILE) {
  const config = JSON.parse(stripJsonc(fs.readFileSync(file, 'utf8')))
  return config.vars && typeof config.vars === 'object' ? config.vars : {}
}

export function loadConfig() {
  const fileConfig = { ...readWranglerVars(), ...readDevVars() }
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && value !== '') fileConfig[key] = value
  }
  return fileConfig
}
