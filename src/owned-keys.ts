// Writes the owner of a pin line into its key (`version` under `name: foo`
// becomes a key that says `foo`), so that every merge stage can compare lines
// one by one without knowing what surrounds them.

const PIN_KEYS = new Set(['version', 'tag', 'rev', 'ref'])
// Their values carry a ref or tag that is not part of the name.
const REFERENCE_KEYS = new Set(['uses', 'image'])
// Keys whose value names their mapping, in priority order.
const IDENTITY_KEYS = ['uses', 'repository', 'repo', 'image', 'package', 'name']
// Keys that say nothing about what their children belong to.
const TRANSPARENT_KEYS = new Set(['with', 'image'])

const OWNER_RE = /__owner_((?:[0-9a-f]{2})+)/
// The groups are the indentation, the key, and the value without a CR.
const KEY_RE =
  /^(\s*(?:- )?)("[^"]+"|'[^']+'|[\w./@-]+)\s*(?::(?=\s|$)|=)\s*([^\r]*)\r?$/
const HEADER_RE = /^(\[+)([^[\]]+)\]+\s*(?:#.*)?$/
// A collection, block scalar, anchor, or alias rather than a plain value.
const NON_SCALAR_RE = /^[[{|>&*]/

interface Mapping {
  key: string | undefined
  isItem: boolean
  parent: Mapping | undefined
  scalars: Map<string, string>
}

const scalarOf = (text: string): string =>
  text
    .replace(/\s+#.*$/, '')
    .replace(/,\s*$/, '')
    .replace(/["']/g, '')
    .trim()

/** An action or image reference without its ref, tag, or digest. */
export const referenceName = (value: string): string =>
  scalarOf(value)
    .replace(/@.*$/, '')
    .replace(/:[^/:]*$/, '')

export function ownerInKey(key: string): string | undefined {
  const hex = OWNER_RE.exec(key)?.[1]
  return hex === undefined ? undefined : Buffer.from(hex, 'hex').toString()
}

export const releaseKeys = (content: string): string =>
  content.replace(new RegExp(OWNER_RE, 'g'), '')

function ownerOf(mapping: Mapping | undefined): string | undefined {
  for (let m = mapping; m !== undefined; m = m.parent) {
    for (const key of IDENTITY_KEYS) {
      const value = m.scalars.get(key)
      if (value === undefined || value === '') continue
      return REFERENCE_KEYS.has(key) ? referenceName(value) : value
    }
    // A list item without any of them is told apart by what it says first.
    if (m.isItem) {
      for (const [key, value] of m.scalars) if (!PIN_KEYS.has(key)) return value
    }
    if (m.key !== undefined && !TRANSPARENT_KEYS.has(m.key)) return m.key
  }
  return undefined
}

export function ownKeys(content: string): string {
  const lines = content.split('\n')
  const newMapping = (
    key: string | undefined,
    isItem: boolean,
    parent?: Mapping,
  ): Mapping => ({ key, isItem, parent, scalars: new Map() })
  const root = newMapping(undefined, false)
  // `at` is the indentation a mapping opened at, offset by a fraction so that
  // a list item and a key on the same column nest rather than replace.
  let scopes: { at: number; mapping: Mapping }[] = [{ at: -1, mapping: root }]
  const top = (): Mapping => scopes.at(-1)?.mapping ?? root
  const popTo = (at: number): void => {
    while (scopes.length > 1 && (scopes.at(-1)?.at ?? -1) >= at) scopes.pop()
  }
  // An owner can be declared below the pin, so pins are rewritten afterwards.
  const pins: { line: number; mapping: Mapping }[] = []

  for (const [i, line] of lines.entries()) {
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue

    const header = /^\S/.test(line) ? HEADER_RE.exec(text) : null
    if (header !== null && !(header[2] ?? '').includes(',')) {
      const key = (header[2] ?? '').replace(/["']/g, '').split('.').at(-1)
      const table = newMapping(key, header[1] === '[[')
      scopes = [
        { at: -1, mapping: root },
        { at: -0.5, mapping: table },
      ]
      continue
    }

    let indent = line.length - line.trimStart().length
    if (text.startsWith('- ') || text === '-' || text === '{') {
      popTo(indent + 0.75)
      // The brace opening a JSON document is the root, not a list element.
      if (!(text === '{' && scopes.length === 1)) {
        const item = newMapping(undefined, true, top())
        scopes.push({ at: indent + 0.75, mapping: item })
      }
      if (text === '{' || text === '-') continue
      indent += 2
    }

    const match = KEY_RE.exec(line)
    if (match === null) continue
    popTo(indent)
    const key = (match[2] ?? '').replace(/["']/g, '')
    const value = match[3] ?? ''
    const mapping = top()
    if (value !== '' && !NON_SCALAR_RE.test(value)) {
      mapping.scalars.set(key, scalarOf(value))
    }
    if (PIN_KEYS.has(key)) pins.push({ line: i, mapping })
    scopes.push({ at: indent + 0.5, mapping: newMapping(key, false, mapping) })
  }

  for (const { line, mapping } of pins) {
    const match = KEY_RE.exec(lines[line] ?? '')
    if (match === null) continue
    const [, head = '', key = '', value = ''] = match
    if (scalarOf(value) === '' || NON_SCALAR_RE.test(value)) continue
    const owner = ownerOf(mapping)
    if (owner === undefined || owner === '') continue
    const hex = Buffer.from(owner).toString('hex')
    // The suffix goes inside the quotes of a quoted key.
    const end = head.length + key.length - (/["']$/.test(key) ? 1 : 0)
    const text = lines[line] ?? ''
    lines[line] = `${text.slice(0, end)}__owner_${hex}${text.slice(end)}`
  }
  return lines.join('\n')
}
