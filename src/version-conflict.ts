import { diffArrays } from 'diff'
import * as semver from 'semver'

import {
  AFTER_MARKER,
  BASE_MARKER,
  BEFORE_MARKER,
  forEachConflictBlock,
  SEP_MARKER,
} from '#conflict-block'
import { sameEntry, VERSION_TOKEN_RE } from '#keyed-lines'

// Rejects anything semver.coerce can't represent faithfully instead of
// comparing a truncated prefix.
const MAX_SEGMENTS_RE = /^v?\d+(?:\.\d+){0,2}(?:[-+][0-9A-Za-z.]+)?$/

function matchSingleVersion(line: string): string | null {
  const matches = [...line.matchAll(VERSION_TOKEN_RE)]
  if (matches.length !== 1) return null
  const token = matches[0]?.[0]
  if (token === undefined || !MAX_SEGMENTS_RE.test(token)) return null
  // includePrerelease so a prerelease tag (e.g. `2.0.0-rc.1`) doesn't coerce
  // down to the same value as its stable counterpart (`2.0.0`) and get
  // treated as an equal, tie-broken-to-after version.
  const coerced = semver.coerce(token, { includePrerelease: true })
  return coerced === null ? null : coerced.version
}

/**
 * Picks whichever whole line embeds the semantically newer version, so a
 * winning line's unrelated content (e.g. a SHA pin next to a version
 * comment) travels with it instead of being reconstructed field-by-field.
 * Returns null when either side isn't a single unambiguous version, or when
 * the lines differ in anything but the version, commit hash, quoting, and
 * trailing comment (e.g. another dependency's name, a different pin operator).
 */
function pickNewerLine(before: string, after: string): string | null {
  const beforeVersion = matchSingleVersion(before)
  const afterVersion = matchSingleVersion(after)
  if (beforeVersion === null || afterVersion === null) return null
  if (!sameEntry(before, after)) return null
  return semver.gt(beforeVersion, afterVersion) ? before : after
}

interface BlockResolution {
  lines: string[]
  resolvedCount: number
}

function resolveBlockLines(
  before: string[],
  base: string[],
  after: string[],
): BlockResolution {
  const parts = diffArrays(before, after)
  const output: string[] = []
  let resolvedCount = 0
  let i = 0
  while (i < parts.length) {
    const part = parts[i]
    if (part === undefined) break

    if (!part.added && !part.removed) {
      output.push(...part.value)
      i++
      continue
    }

    const next = parts[i + 1]
    let removedLines: string[]
    let addedLines: string[]
    let consumed: number
    if (part.removed && next?.added === true) {
      removedLines = part.value
      addedLines = next.value
      consumed = 2
    } else if (part.added && next?.removed === true) {
      addedLines = part.value
      removedLines = next.value
      consumed = 2
    } else if (part.removed) {
      removedLines = part.value
      addedLines = []
      consumed = 1
    } else {
      addedLines = part.value
      removedLines = []
      consumed = 1
    }

    // Resolution is restricted to a single removed line paired with a single
    // added line. A multi-line replaced run has no reliable way to tell
    // "these lines are the same field, reordered" from "these are different
    // fields that happen to occupy the same positions" without a common
    // anchor line, and guessing the wrong pairing could silently swap in the
    // wrong value for an unrelated field.
    const removedLine = removedLines.length === 1 ? removedLines[0] : undefined
    const addedLine = addedLines.length === 1 ? addedLines[0] : undefined
    const resolvedLine =
      removedLine !== undefined && addedLine !== undefined
        ? pickNewerLine(removedLine, addedLine)
        : null

    if (resolvedLine !== null) {
      output.push(resolvedLine)
      resolvedCount++
    } else {
      // The unresolved slice reuses the whole original `base` section since
      // the diff against `before`/`after` doesn't track which base lines
      // correspond to it; this may repeat base content across multiple
      // unresolved slices of the same block but never drops data.
      output.push(
        BEFORE_MARKER,
        ...removedLines,
        BASE_MARKER,
        ...base,
        SEP_MARKER,
        ...addedLines,
        AFTER_MARKER,
      )
    }
    i += consumed
  }
  return { lines: output, resolvedCount }
}

/**
 * Resolves leftover mergiraf conflict blocks whose `before updating` /
 * `after updating` sides differ only by a comparable version, adopting
 * whichever side is semantically newer. Lines that aren't a clean
 * version-only change (unparseable values, ambiguous multi-version lines,
 * or lines with no counterpart on the other side) are left conflicted.
 */
export interface VersionConflictResolution {
  content: string
  resolvedCount: number
}

export function resolveVersionConflicts(
  content: string,
): VersionConflictResolution {
  let resolvedCount = 0
  const resolvedContent = forEachConflictBlock(content, (block) => {
    const blockResolution = resolveBlockLines(
      block.before,
      block.base,
      block.after,
    )
    resolvedCount += blockResolution.resolvedCount
    return blockResolution.lines
  })
  return { content: resolvedContent, resolvedCount }
}
