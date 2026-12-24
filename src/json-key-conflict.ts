import { Result } from 'neverthrow'

import {
  AFTER_MARKER,
  BASE_MARKER,
  BEFORE_MARKER,
  endsEnclosure,
  forEachConflictBlock,
  SEP_MARKER,
  stripLastComma,
  stripTrailingComma,
} from '#conflict-block'

// Parses a single conflict-block line, already comma-stripped by the caller
// (parseKeyLines), as a one-key JSON object fragment (e.g.
// `  "foo": "1.0.0"` -> { foo: "1.0.0" }), so keys can be matched across
// before/base/after independently of line position. Multi-line values
// (nested objects/arrays spanning several lines) fail to parse this way and
// correctly fall through to leaving the block untouched.
const parseLineAsEntry = Result.fromThrowable(
  (line: string) => JSON.parse(`{${line}}`) as unknown,
  () => null,
)

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (Array.isArray(a) && Array.isArray(b)) {
    return a.length === b.length && a.every((v, i) => deepEqual(v, b[i]))
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a)
    const bKeys = Object.keys(b)
    return (
      aKeys.length === bKeys.length &&
      aKeys.every((key) => Object.hasOwn(b, key) && deepEqual(a[key], b[key]))
    )
  }
  return false
}

interface LineEntry {
  line: string
  value: unknown
}

// Returns null (block ineligible) unless every line is a standalone
// `"key": value[,]` fragment — the shape a prettier-formatted flat JSON
// object (package.json dependencies, scripts, ...) produces one property
// per line.
function parseKeyLines(lines: string[]): Map<string, LineEntry> | null {
  const map = new Map<string, LineEntry>()
  for (const line of lines) {
    const trimmed = line.trim()
    const withoutTrailingComma = trimmed.endsWith(',')
      ? trimmed.slice(0, -1)
      : trimmed
    const parsed = parseLineAsEntry(withoutTrailingComma)
    if (parsed.isErr()) return null
    const entry = parsed.value
    if (!isPlainObject(entry)) return null
    const keys = Object.keys(entry)
    const key = keys[0]
    if (keys.length !== 1 || key === undefined) return null
    map.set(key, { line, value: entry[key] })
  }
  return map
}

function entriesEqual(
  a: LineEntry | undefined,
  b: LineEntry | undefined,
): boolean {
  if (a === undefined || b === undefined) return a === b
  return deepEqual(a.value, b.value)
}

function orderedKeys(
  beforeMap: Map<string, LineEntry>,
  afterMap: Map<string, LineEntry>,
): string[] {
  const keys = [...beforeMap.keys()]
  const seen = new Set(keys)
  for (const key of afterMap.keys()) {
    if (!seen.has(key)) {
      keys.push(key)
      seen.add(key)
    }
  }
  return keys
}

type KeyResolution =
  { kind: 'keep'; line: string } | { kind: 'omit' } | { kind: 'conflict' }

function resolveKey(
  base: LineEntry | undefined,
  before: LineEntry | undefined,
  after: LineEntry | undefined,
): KeyResolution {
  if (entriesEqual(before, after)) {
    return before !== undefined
      ? { kind: 'keep', line: before.line }
      : { kind: 'omit' }
  }
  if (entriesEqual(base, before)) {
    return after !== undefined
      ? { kind: 'keep', line: after.line }
      : { kind: 'omit' }
  }
  if (entriesEqual(base, after)) {
    return before !== undefined
      ? { kind: 'keep', line: before.line }
      : { kind: 'omit' }
  }
  return { kind: 'conflict' }
}

const withTrailingComma = (line: string): string =>
  `${stripTrailingComma(line)},`

// Whether the input had a comma on this entry as its side's last line
// (vacuously true for an absent entry), so that comma is to be preserved.
const endedItsSide = (entry: LineEntry | undefined, side: string[]): boolean =>
  entry === undefined ||
  (entry.line === side.at(-1) && entry.line.trimEnd().endsWith(','))

function resolveBlock(
  before: string[],
  base: string[],
  after: string[],
  nextLine: string | undefined,
  preceding: string[],
): string[] | null {
  const beforeMap = parseKeyLines(before)
  if (beforeMap === null) return null
  const baseMap = parseKeyLines(base)
  if (baseMap === null) return null
  const afterMap = parseKeyLines(after)
  if (afterMap === null) return null

  const output: string[] = []
  // Whether the output ends with a conflict block whose commas are to be left
  // as the input had them.
  let keepsCommas = false
  for (const key of orderedKeys(beforeMap, afterMap)) {
    const beforeEntry = beforeMap.get(key)
    const baseEntry = baseMap.get(key)
    const afterEntry = afterMap.get(key)
    const resolution = resolveKey(baseEntry, beforeEntry, afterEntry)

    if (resolution.kind === 'keep') {
      output.push(withTrailingComma(resolution.line))
      keepsCommas = false
    } else if (resolution.kind === 'conflict') {
      keepsCommas =
        endedItsSide(beforeEntry, before) &&
        endedItsSide(baseEntry, base) &&
        endedItsSide(afterEntry, after)
      output.push(BEFORE_MARKER)
      if (beforeEntry !== undefined) {
        output.push(withTrailingComma(beforeEntry.line))
      }
      output.push(BASE_MARKER)
      if (baseEntry !== undefined) {
        output.push(withTrailingComma(baseEntry.line))
      }
      output.push(SEP_MARKER)
      if (afterEntry !== undefined) {
        output.push(withTrailingComma(afterEntry.line))
      }
      output.push(AFTER_MARKER)
    }
  }

  // Drop the comma forced above when the enclosing object closes right after,
  // unless the input itself had it on the final conflict block.
  if (endsEnclosure(nextLine) && !keepsCommas) {
    stripLastComma(output.length > 0 ? output : preceding)
  }

  return output
}

/**
 * Resolves leftover mergiraf conflict blocks that are flat JSON
 * `"key": value` maps (package.json dependencies, scripts, ...) by merging
 * key-by-key: a key changed on only one side (added, removed, or modified)
 * is adopted from that side; a key changed differently on both sides is
 * left as its own isolated marker block. Blocks whose lines aren't
 * standalone single-key JSON fragments (non-JSON files, multi-line nested
 * values) are left untouched.
 */
export function resolveJsonKeyConflicts(content: string): string {
  return forEachConflictBlock(content, (block, nextLine, preceding) =>
    resolveBlock(block.before, block.base, block.after, nextLine, preceding),
  )
}
