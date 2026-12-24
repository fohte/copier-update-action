import {
  endsEnclosure,
  forEachConflictBlock,
  stripLastComma,
  stripTrailingComma,
} from '#conflict-block'
import { KEY_PATTERN, ownerInKey, referenceName } from '#owned-keys'

// Matches version-like tokens (e.g. `2.0.0`, `v6.0.2`, `2026.6.11`). The
// segment count is unbounded so a longer dotted run (e.g. an IP address) is
// captured whole rather than silently truncated to its first 3 segments.
export const VERSION_TOKEN_RE = /v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?/g
const COMMIT_HASH_RE = /\b[0-9a-f]{40,}\b/g

// `key: value`, `key = value`, or a bare `key:` opening a nested block.
const KEYED_LINE_RE = new RegExp(
  String.raw`^(?:- )?(${KEY_PATTERN})\s*(?::$|[:=]\s*(.+)$)`,
)
const TABLE_HEADER_RE = /^\[+([^[\]]+)\]+\s*(?:#.*)?$/

const normalize = (line: string): string => stripTrailingComma(line.trim())
const unquote = (text: string): string => text.replace(/["']/g, '').trim()
const stripComment = (text: string): string => text.replace(/\s+#.*$/, '')

const maskVersions = (line: string): string =>
  normalize(line)
    .replace(COMMIT_HASH_RE, '<hash>')
    .replace(VERSION_TOKEN_RE, '<version>')

/**
 * Whether two lines differ in nothing but versions and commit hashes, ignoring
 * indentation, trailing commas, quoting, and trailing comments.
 */
export function sameEntry(a: string, b: string): boolean {
  const comparable = (line: string): string =>
    unquote(stripComment(maskVersions(line)))
  return comparable(a) === comparable(b)
}

interface LineEntry {
  // What the line is an entry of; undefined for a blank, comment, or unkeyed
  // line.
  name: string | undefined
  // Every name the line declares.
  declared: string[]
  // Every value the line assigns, each paired with its key.
  pairs: string[]
}

const NO_ENTRY: LineEntry = { name: undefined, declared: [], pairs: [] }

// Keys that pin their entry rather than name one.
const INLINE_PIN_KEY_RE = /^(?:version|tag|rev|ref)$/

// Expects the keys of pin lines to carry their owner (see `ownKeys`).
function entryOf(line: string): LineEntry {
  const text = normalize(line)
  if (text === '' || text.startsWith('#')) return NO_ENTRY

  const header = /^\S/.test(line) ? TABLE_HEADER_RE.exec(text)?.[1] : undefined
  if (header !== undefined && !header.includes(',')) {
    const path = unquote(header).split('.')
    return { name: path.at(-1), declared: path, pairs: [] }
  }

  const match = KEYED_LINE_RE.exec(text)
  if (match === null) return NO_ENTRY
  const key = unquote(match[1] ?? '')
  const isReference = key === 'uses' || key === 'image'
  // The comment after a commit hash tells the version of that hash.
  const value = isReference ? (match[2] ?? '') : stripComment(match[2] ?? '')
  const owner = isReference
    ? referenceName(value) || undefined
    : ownerInKey(key)
  const name = owner ?? key.replace(/\.version$/, '')
  const declared = owner === undefined ? [...key.split('.'), name] : [owner]
  // These values name an entry too, e.g. the real name of an aliased package.
  if (/^(?:name|repo|repository|package)$/.test(key)) {
    declared.push(unquote(value))
  }

  if (!/^[[{]/.test(value)) {
    const pairs = value === '' ? [] : [`${key} ${unquote(value)}`]
    return { name, declared, pairs }
  }

  // Arrays and inline tables can be recombined from several sides, so their
  // elements are paired one by one.
  const pairs = value
    .split(/[[\]{},]/)
    .map((element) => element.trim())
    .filter((element) => element !== '')
    .map((element) => {
      const inner = value.startsWith('{') ? KEYED_LINE_RE.exec(element) : null
      if (inner === null) return `${key} ${unquote(element)}`
      const innerKey = unquote(inner[1] ?? '')
      const innerValue = unquote(inner[2] ?? '')
      declared.push(innerKey)
      if (innerKey === 'package') declared.push(innerValue)
      return INLINE_PIN_KEY_RE.test(innerKey)
        ? `${key}.${innerKey} ${innerValue}`
        : `${innerKey} ${innerValue}`
    })
  return { name, declared, pairs }
}

const entriesOf = (content: string): LineEntry[] =>
  content.split('\n').map(entryOf)

const pairsOf = (content: string): string[] =>
  entriesOf(content).flatMap((entry) => entry.pairs)

/**
 * Whether `output` has a key with a value that none of `sides` gives it, which
 * happens when a merger mistakes a removed entry and an unrelated one for a
 * rename.
 */
export function inventsEntries(sides: string[], output: string): boolean {
  const known = new Set(sides.flatMap(pairsOf))
  return pairsOf(output).some((pair) => !known.has(pair))
}

/**
 * Resolves conflict blocks where the template only bumped versions, and the
 * repository left each bumped line as it was or removed its entry: the former
 * take the bump and the latter stay removed. An entry is removed only when its
 * name is nowhere in the repository's file (`before`). Other blocks are left
 * untouched. Pin lines in `content` and `before` must carry their owner in the
 * key (see `ownKeys`). With `isJson`, a comma left before a closing bracket is
 * removed.
 */
export function resolveTemplateBumps(
  content: string,
  before: string,
  isJson: boolean,
): string {
  const repoNames = new Set(
    entriesOf(before).flatMap((entry) => entry.declared),
  )

  return forEachConflictBlock(content, (block, nextLine, preceding) => {
    if (block.base.length !== block.after.length) return null

    const untouched = new Set(block.before.map(normalize))
    const bumps = new Map<string, string>()
    for (const [i, base] of block.base.entries()) {
      const after = block.after[i] ?? ''
      const [from, to] = [normalize(base), normalize(after)]
      if (from === to) continue
      const { name } = entryOf(base)
      if (name === undefined) return null
      if (repoNames.has(name) && !untouched.has(from)) return null
      if (maskVersions(base) !== maskVersions(after)) return null
      if ((bumps.get(from) ?? to) !== to) return null
      bumps.set(from, to)
    }
    if (bumps.size === 0) return null

    const kept = block.before.map((line) => {
      const from = normalize(line)
      const to = bumps.get(from)
      return to === undefined ? line : line.replace(from, () => to)
    })
    if (isJson && endsEnclosure(nextLine)) {
      stripLastComma(kept.length > 0 ? kept : preceding)
    }
    return kept
  })
}
