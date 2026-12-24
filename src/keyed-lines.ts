import {
  endsEnclosure,
  forEachConflictBlock,
  type ParsedBlock,
  stripLastComma,
  stripTrailingComma,
} from '#conflict-block'

// Matches version-like tokens (e.g. `2.0.0`, `v6.0.2`, `2026.6.11`). The
// segment count is unbounded so a longer dotted run (e.g. an IP address) is
// captured whole rather than silently truncated to its first 3 segments.
export const VERSION_TOKEN_RE = /v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?/g
const COMMIT_HASH_RE = /\b[0-9a-f]{40,}\b/g

// `key: value`, `key = value`, or a bare `key:` opening a nested block.
const KEYED_LINE_RE =
  /^(?:- )?("[^"]+"|'[^']+'|[\w./@-]+)\s*(?::$|[:=]\s*(.+)$)/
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
  // What the line is an entry of; undefined when no line says.
  name: string | undefined
  // Every name the line declares.
  declared: string[]
  // Every value the line assigns, each paired with what it is a value of.
  pairs: string[]
}

const NO_ENTRY: LineEntry = { name: undefined, declared: [], pairs: [] }

function nameOf(
  key: string,
  value: string,
  parent: string | undefined,
): string | undefined {
  // These keys pin the enclosing entry rather than name one.
  if (key === 'version' || key === 'tag' || key === 'rev') return parent
  // An action or image is named by its value, minus the ref or tag.
  if (key === 'uses' || key === 'image') {
    return unquote(value)
      .split('@')[0]
      ?.replace(/:[^/:]*$/, '')
  }
  return key.replace(/\.version$/, '')
}

// Arrays and inline tables can be recombined from several sides, so their
// elements are paired one by one.
function entryOf(
  key: string,
  value: string,
  parent: string | undefined,
): LineEntry {
  const name = nameOf(key, value, parent)
  const owner = name ?? key
  const declared = [...key.split('.'), ...(name === undefined ? [] : [name])]
  if (!/^[[{]/.test(value)) {
    const pairs = value === '' ? [] : [`${owner} ${unquote(value)}`]
    return { name, declared, pairs }
  }

  const pairs = value
    .split(/[[\]{},]/)
    .map((element) => element.trim())
    .filter((element) => element !== '')
    .map((element) => {
      const match = value.startsWith('{') ? KEYED_LINE_RE.exec(element) : null
      if (match === null) return `${owner} ${unquote(element)}`
      const inner = unquote(match[1] ?? '')
      const innerValue = match[2] ?? ''
      declared.push(inner)
      const innerOwner = nameOf(inner, innerValue, name) ?? inner
      return `${innerOwner} ${unquote(innerValue)}`
    })
  return { name, declared, pairs }
}

// What each line is an entry of, following TOML table headers, nesting by
// indentation, and `- name: foo` or `- repo: url` list items.
function parseLines(lines: string[]): LineEntry[] {
  let table: string | undefined
  const scopes: { indent: number; name: string | undefined }[] = []

  return lines.map((line) => {
    const text = normalize(line)
    if (text === '' || text.startsWith('#')) return NO_ENTRY

    const header = /^\S/.test(line)
      ? TABLE_HEADER_RE.exec(text)?.[1]
      : undefined
    if (header !== undefined && !header.includes(',')) {
      scopes.length = 0
      const path = unquote(header).split('.')
      table = path.at(-1)
      return { name: table, declared: path, pairs: [] }
    }

    const indent = line.length - line.trimStart().length
    while ((scopes.at(-1)?.indent ?? -1) >= indent) scopes.pop()
    const parent = scopes.length > 0 ? scopes.at(-1)?.name : table

    const match = KEYED_LINE_RE.exec(text)
    const key = match === null ? undefined : unquote(match[1] ?? '')
    const value = stripComment(match?.[2] ?? '')
    const isItem = text.startsWith('- ')
    if (isItem) {
      const name = key === 'name' || key === 'repo' ? unquote(value) : undefined
      scopes.push({ indent: indent + 1, name })
    }
    if (key === undefined) return NO_ENTRY

    scopes.push({ indent: isItem ? indent + 2 : indent, name: key })
    return entryOf(key, value, parent)
  })
}

// The whole file as one of the three merge inputs saw it.
const side = (
  content: string,
  pick: (block: ParsedBlock) => string[],
): string[] => forEachConflictBlock(content, pick).split('\n')

// Each side is parsed on its own so that one side's enclosing names never
// apply to another side's lines.
const pairsOf = (content: string): string[] =>
  [
    side(content, (block) => block.before),
    side(content, (block) => block.base),
    side(content, (block) => block.after),
  ].flatMap((lines) => parseLines(lines).flatMap((entry) => entry.pairs))

/**
 * Whether `output` gives some name a value that none of before/base/after of
 * `input` gives it, which happens when a merger mistakes a removed entry and
 * an unrelated one for a rename.
 */
export function inventsEntries(input: string, output: string): boolean {
  const known = new Set(pairsOf(input))
  return pairsOf(output).some((pair) => !known.has(pair))
}

/**
 * Resolves conflict blocks where the template only bumped the version of
 * entries whose name the repository no longer has anywhere in the file. A
 * block with any other template change is left untouched.
 */
export function dropEntriesRemovedByRepo(
  content: string,
  isJson: boolean,
): string {
  const repoNames = new Set(
    parseLines(side(content, (block) => block.before)).flatMap(
      (entry) => entry.declared,
    ),
  )

  return forEachConflictBlock(content, (block, nextLine, preceding) => {
    if (block.base.length !== block.after.length) return null

    const entries = parseLines(block.base)
    let changed = false
    for (const [i, base] of block.base.entries()) {
      const after = block.after[i] ?? ''
      if (normalize(base) === normalize(after)) continue
      const name = entries[i]?.name
      if (name === undefined || repoNames.has(name)) return null
      if (maskVersions(base) !== maskVersions(after)) return null
      changed = true
    }
    if (!changed) return null

    const kept = [...block.before]
    if (isJson && endsEnclosure(nextLine)) {
      stripLastComma(kept.length > 0 ? kept : preceding)
    }
    return kept
  })
}
