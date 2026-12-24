import { forEachConflictBlock, type ParsedBlock } from '#conflict-block'

// Matches version-like tokens (e.g. `2.0.0`, `v6.0.2`, `2026.6.11`). The
// segment count is unbounded so a longer dotted run (e.g. an IP address) is
// captured whole rather than silently truncated to its first 3 segments.
export const VERSION_TOKEN_RE = /v?\d+(?:\.\d+)+(?:[-+][0-9A-Za-z.]+)?/g
const COMMIT_HASH_RE = /\b[0-9a-f]{40,}\b/g

// shortcut: a name is only the key written on the same line as its value, so
// a TOML `[dependencies.foo]` table header is not seen; parse the file if
// such tables get mispaired.
const KEYED_LINE_RE = /^(?:- )?("[^"]+"|'[^']+'|[\w./@-]+)\s*[:=]\s*(.+)$/

const normalize = (line: string): string => line.trim().replace(/,$/, '')

const stripComma = (line: string): string => line.replace(/,\s*$/, '')

/** The line without its version, so equal results mean the same entry. */
export const maskVersions = (line: string): string =>
  normalize(line)
    .replace(COMMIT_HASH_RE, '<hash>')
    .replace(VERSION_TOKEN_RE, '<version>')

const keyOf = (line: string): string | undefined =>
  KEYED_LINE_RE.exec(normalize(line))?.[1]

// The whole file as one of the three merge inputs saw it.
const side = (
  content: string,
  pick: (block: ParsedBlock) => string[],
): string[] => forEachConflictBlock(content, pick).split('\n')

// Arrays and inline tables can be legitimately recombined from several sides,
// so each quoted literal of a value is paired with the name separately.
function namedValues(lines: string[]): string[] {
  return lines.flatMap((line) => {
    const match = KEYED_LINE_RE.exec(normalize(line))
    if (match === null) return []
    const [, key = '', value = ''] = match
    const literals = value.match(/"[^"]*"/g) ?? [value]
    return literals.map((literal) => `${key} ${literal}`)
  })
}

/**
 * Whether `output` gives some name a value that none of before/base/after of
 * `input` gives it, which happens when a merger mistakes a removed entry and
 * an unrelated one for a rename.
 */
export function inventsEntries(input: string, output: string): boolean {
  const known = new Set(
    [
      side(input, (block) => block.before),
      side(input, (block) => block.base),
      side(input, (block) => block.after),
    ].flatMap(namedValues),
  )
  return namedValues(output.split('\n')).some((entry) => !known.has(entry))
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
  const repoKeys = new Set(side(content, (block) => block.before).map(keyOf))

  return forEachConflictBlock(content, (block, nextLine, preceding) => {
    const isRemoved = (line: string, otherSide: string[]): boolean => {
      const key = keyOf(line)
      return (
        key !== undefined &&
        !repoKeys.has(key) &&
        otherSide.some((other) => maskVersions(other) === maskVersions(line))
      )
    }
    const base = block.base.filter((line) => !isRemoved(line, block.after))
    const after = block.after.filter((line) => !isRemoved(line, block.base))
    const isSame =
      base.map(normalize).join('\n') === after.map(normalize).join('\n')
    if (base.length === block.base.length || !isSame) return null

    const closes = /^\s*[}\]]/.test(nextLine ?? '')
    if (!isJson || !closes) return block.before

    // The removed entry was the last one, so the line now preceding the
    // closing bracket must lose its comma.
    const last = block.before.at(-1)
    if (last !== undefined) {
      return [...block.before.slice(0, -1), stripComma(last)]
    }
    preceding.push(...preceding.splice(-1).map(stripComma))
    return []
  })
}
