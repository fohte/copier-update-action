import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { resolveConflicts } from '#per-block-resolve'
import { MERGIRAF_BIN_PATH } from '#test/mergiraf-bin'

vi.mock('@actions/core', () => ({
  startGroup: vi.fn(),
  endGroup: vi.fn(),
  info: vi.fn(),
  warning: vi.fn(),
}))

// Each file is given as the lines of its three versions, so the conflict
// blocks are the ones git itself produces.
interface Case {
  title: string
  file: string
  before: string[]
  base: string[]
  after: string[]
  expected: string[]
}

const text = (lines: string[]): string => lines.map((l) => `${l}\n`).join('')

const block = (before: string[], base: string[], after: string[]): string[] => [
  '<<<<<<< before updating',
  ...before,
  '||||||| last update',
  ...base,
  '=======',
  ...after,
  '>>>>>>> after updating',
]

const json = (...entries: string[]): string[] => [
  '{',
  '  "dependencies": {',
  ...entries,
  '  }',
  '}',
]

const sha = (char: string): string => char.repeat(40)
const checkout = `      - uses: example/checkout@${sha('a')} # v1.0.0`
const setupFoo = (char: string, version: string): string =>
  `      - uses: example/setup-foo@${sha(char)} # ${version}`
const job = (name: string, ...steps: string[]): string[] => [
  `  ${name}:`,
  '    steps:',
  ...steps,
]
const fooStep = (char: string, version: string): string[] => [
  '      - name: Set up foo',
  `        uses: example/setup-foo@${sha(char)} # ${version}`,
  '        with:',
  '          cache: true',
]

const cases: Case[] = [
  {
    title: 'keeps the version of a Helm-style list item',
    file: 'Chart.yaml',
    before: ['dependencies:', '  - name: bar', '    version: 1.0.8'],
    base: ['dependencies:', '  - name: foo', '    version: 3.6.0'],
    after: ['dependencies:', '  - name: foo', '    version: 3.7.1'],
    expected: ['dependencies:', '  - name: bar', '    version: 1.0.8'],
  },
  {
    title: 'keeps the version of a TOML table',
    file: 'Cargo.toml',
    before: ['[dependencies.bar]', 'version = "1.0.8"'],
    base: ['[dependencies.foo]', 'version = "3.6.0"'],
    after: ['[dependencies.foo]', 'version = "3.7.1"'],
    expected: ['[dependencies.bar]', 'version = "1.0.8"'],
  },
  {
    title: 'keeps the version of a nested YAML entry',
    file: 'a.yaml',
    before: ['bar:', '  version: 1.0.8'],
    base: ['foo:', '  version: 3.6.0'],
    after: ['foo:', '  version: 3.7.1'],
    expected: ['bar:', '  version: 1.0.8'],
  },
  {
    title: 'keeps the version of a nested JSON entry',
    file: 'a.json',
    before: ['{', '  "bar": {', '    "version": "1.0.8"', '  }', '}'],
    base: ['{', '  "foo": {', '    "version": "3.6.0"', '  }', '}'],
    after: ['{', '  "foo": {', '    "version": "3.7.1"', '  }', '}'],
    expected: ['{', '  "bar": {', '    "version": "1.0.8"', '  }', '}'],
  },
  {
    title: 'keeps a version when the same name is in another object',
    file: 'package.json',
    ...(() => {
      const file = (dependency: string): string[] => [
        '{',
        '  "dependencies": {',
        `    ${dependency}`,
        '  },',
        '  "devDependencies": {',
        '    "bar": "1.0.8",',
        '    "baz": "1.0.0"',
        '  }',
        '}',
      ]
      return {
        before: file('"bar": "1.0.8"'),
        base: file('"foo": "3.6.0"'),
        after: file('"foo": "3.7.1"'),
        expected: file('"bar": "1.0.8"'),
      }
    })(),
  },
  {
    title:
      'removes the comma of a remaining entry when the last one is dropped',
    file: 'package.json',
    before: json('    "bar": "1.5.0"'),
    base: json('    "bar": "1.0.0",', '    "foo": "3.6.0"'),
    after: json('    "bar": "2.0.0",', '    "foo": "3.7.1"'),
    expected: json('    "bar": "2.0.0"'),
  },
  {
    title: 'removes the comma from every side of a remaining conflict block',
    file: 'package.json',
    before: json('    "bar": "workspace:*"'),
    base: json('    "bar": "1.0.0",', '    "foo": "3.6.0"'),
    after: json('    "bar": "2.0.0",', '    "foo": "3.7.1"'),
    expected: json(
      ...block(
        ['    "bar": "workspace:*"'],
        ['    "bar": "1.0.0"'],
        ['    "bar": "2.0.0"'],
      ),
    ),
  },
  {
    title: 'adds the comma a kept entry lacks when another one follows it',
    file: 'package.json',
    before: json('    "bar": "3.0.0"'),
    base: json('    "bar": "1.0.0",', '    "foo": "1.0.0"'),
    after: json(
      '    "bar": "2.0.0",',
      '    "foo": "1.0.0",',
      '    "qux": "1.0.0"',
    ),
    expected: json('    "bar": "3.0.0",', '    "qux": "1.0.0"'),
  },
  {
    title: 'drops two removed entries at the end of an object',
    file: 'package.json',
    before: json('    "aaa": "1.0.0"'),
    base: json(
      '    "aaa": "1.0.0",',
      '    "foo": "3.6.0",',
      '    "qux": "1.0.0"',
    ),
    after: json(
      '    "aaa": "1.0.0",',
      '    "foo": "3.7.1",',
      '    "qux": "1.1.0"',
    ),
    expected: json('    "aaa": "1.0.0"'),
  },
  {
    title: 'merges a YAML flow sequence',
    file: 'a.yaml',
    before: ['on:', '  branches: [main, dev, release]'],
    base: ['on:', '  branches: [dev, release]'],
    after: ['on:', '  branches: [dev, release, next]'],
    expected: ['on:', '  branches: [main, dev, release, next]'],
  },
  {
    title: 'merges a JSON array of numbers',
    file: 'a.json',
    before: ['{', '  "ports": [1, 2, 3]', '}'],
    base: ['{', '  "ports": [2, 3]', '}'],
    after: ['{', '  "ports": [2, 3, 4]', '}'],
    expected: ['{', '  "ports": [1, 2, 3, 4]', '}'],
  },
  {
    title: 'merges a TOML array of single-quoted strings',
    file: 'a.toml',
    before: ["list = ['a', 'b', 'c']"],
    base: ["list = ['b', 'c']"],
    after: ["list = ['b', 'c', 'd']"],
    expected: ["list = ['a', 'b', 'c', 'd']"],
  },
  {
    title: 'merges an inline table of single-quoted strings',
    file: 'Cargo.toml',
    before: ['[dependencies]', "foo = { version = '1.0.0', features = 'a' }"],
    base: ['[dependencies]', "foo = { version = '1.0.0', features = 'b' }"],
    after: ['[dependencies]', "foo = { version = '2.0.0', features = 'b' }"],
    expected: ['[dependencies]', "foo = { version = '2.0.0', features = 'a' }"],
  },
  {
    title: 'merges an inline table of booleans',
    file: 'Cargo.toml',
    before: ['[d]', 'foo = { optional = true, default = true }'],
    base: ['[d]', 'foo = { optional = false, default = true }'],
    after: ['[d]', 'foo = { optional = false, default = false }'],
    expected: ['[d]', 'foo = { optional = true, default = false }'],
  },
  {
    title: 'merges a bump with a trailing comment the repository added',
    file: 'a.toml',
    before: ['[tools]', 'foo = "1.0.0" # pinned by us'],
    base: ['[tools]', 'foo = "1.0.0"'],
    after: ['[tools]', 'foo = "1.1.0"'],
    expected: ['[tools]', 'foo = "1.1.0"'],
  },
  {
    title: 'keeps the tag of an inline table that replaced another one',
    file: 'Cargo.toml',
    before: ['[dependencies]', 'bar = { git = "b", tag = "v2.0.0" }'],
    base: ['[dependencies]', 'foo = { git = "a", tag = "v1.0.0" }'],
    after: ['[dependencies]', 'foo = { git = "a", tag = "v1.1.0" }'],
    expected: ['[dependencies]', 'bar = { git = "b", tag = "v2.0.0" }'],
  },
  {
    title: 'drops the bump of a removed action',
    file: 'ci.yaml',
    before: ['jobs:', ...job('a', checkout)],
    base: ['jobs:', ...job('a', checkout, setupFoo('b', 'v1.0.0'))],
    after: ['jobs:', ...job('a', checkout, setupFoo('c', 'v1.1.0'))],
    expected: ['jobs:', ...job('a', checkout)],
  },
  {
    title: 'drops the bump of a removed multi-line step',
    file: 'ci.yaml',
    before: ['jobs:', ...job('a', checkout)],
    base: ['jobs:', ...job('a', checkout, ...fooStep('b', 'v1.0.0'))],
    after: ['jobs:', ...job('a', checkout, ...fooStep('c', 'v1.1.0'))],
    expected: ['jobs:', ...job('a', checkout)],
  },
  {
    title: 'bumps a remaining step while another job drops it',
    file: 'ci.yaml',
    before: [
      'jobs:',
      ...job('a', checkout),
      ...job('b', setupFoo('b', 'v1.0.0')),
    ],
    base: ['jobs:', ...job('a', checkout, setupFoo('b', 'v1.0.0'))],
    after: ['jobs:', ...job('a', checkout, setupFoo('c', 'v1.1.0'))],
    expected: [
      'jobs:',
      ...job('a', checkout),
      ...job('b', setupFoo('c', 'v1.1.0')),
    ],
  },
  {
    title: 'keeps the conflict for an action another job still uses',
    file: 'ci.yaml',
    before: [
      'jobs:',
      ...job('a', checkout),
      ...job('b', setupFoo('d', 'v0.9.0')),
    ],
    base: ['jobs:', ...job('a', checkout, setupFoo('b', 'v1.0.0'))],
    after: ['jobs:', ...job('a', checkout, setupFoo('c', 'v1.1.0'))],
    expected: [
      'jobs:',
      ...job(
        'a',
        checkout,
        ...block([], [setupFoo('b', 'v1.0.0')], [setupFoo('c', 'v1.1.0')]),
      ),
      ...job('b', setupFoo('d', 'v0.9.0')),
    ],
  },
  {
    title: 'keeps the conflict for a name an inline table still has',
    file: 'Cargo.toml',
    before: ['dependencies = { foo = "3.0.0" }'],
    base: ['[dependencies]', 'foo = "3.6.0"'],
    after: ['[dependencies]', 'foo = "3.7.1"'],
    expected: block(
      ['dependencies = { foo = "3.0.0" }'],
      ['[dependencies]', 'foo = "3.6.0"'],
      ['[dependencies]', 'foo = "3.7.1"'],
    ),
  },
  {
    title: 'adopts the newer version into a one-line JSON object',
    file: 'package.json',
    before: ['{', '  "dependencies": {"foo": "3.0.0"},', '  "x": 1', '}'],
    base: [
      '{',
      '  "dependencies": {',
      '    "foo": "3.6.0"',
      '  },',
      '  "x": 1',
      '}',
    ],
    after: [
      '{',
      '  "dependencies": {',
      '    "foo": "3.7.1"',
      '  },',
      '  "x": 1',
      '}',
    ],
    expected: ['{', '  "dependencies": {"foo": "3.7.1"},', '  "x": 1', '}'],
  },
  {
    title: 'keeps a newer version that has a trailing comment',
    file: 'a.toml',
    before: ['[tools]', 'foo = "1.2.0" # pinned by us'],
    base: ['[tools]', 'foo = "1.0.0"'],
    after: ['[tools]', 'foo = "1.1.0"'],
    expected: ['[tools]', 'foo = "1.2.0" # pinned by us'],
  },
  {
    title: 'keeps a newer version that is quoted differently',
    file: 'a.yaml',
    before: ['catalog:', '  foo: "1.2.0"'],
    base: ['catalog:', '  foo: 1.0.0'],
    after: ['catalog:', '  foo: 1.1.0'],
    expected: ['catalog:', '  foo: "1.2.0"'],
  },
  {
    title: 'drops the bump of a removed multi-line TOML table',
    file: 'Cargo.toml',
    before: ['[dependencies]', 'aaa = "1.0.0"'],
    base: [
      '[dependencies]',
      'aaa = "1.0.0"',
      '',
      '[dependencies.foo]',
      'version = "3.6.0"',
      'features = ["x"]',
    ],
    after: [
      '[dependencies]',
      'aaa = "1.0.0"',
      '',
      '[dependencies.foo]',
      'version = "3.7.1"',
      'features = ["x"]',
    ],
    expected: ['[dependencies]', 'aaa = "1.0.0"'],
  },
  {
    title: 'keeps the conflict for an entry moved to another object',
    file: 'package.json',
    ...(() => {
      const file = (dependency: string, ...dev: string[]): string[] => [
        '{',
        '  "dependencies": {',
        `    ${dependency}`,
        '  },',
        '  "devDependencies": {',
        ...dev,
        '  }',
        '}',
      ]
      return {
        before: file('"foo": "3.6.0"', '    "aaa": "1.0.0"'),
        base: file(
          '"zzz": "1.0.0"',
          '    "aaa": "1.0.0",',
          '    "foo": "3.6.0"',
        ),
        after: file(
          '"zzz": "1.0.0"',
          '    "aaa": "1.0.0",',
          '    "foo": "3.7.1"',
        ),
        expected: file(
          '"foo": "3.6.0"',
          '    "aaa": "1.0.0",',
          ...block([], ['    "foo": "3.6.0"'], ['    "foo": "3.7.1"']),
        ),
      }
    })(),
  },
  {
    title: 'keeps the rev of a pre-commit hook the repository replaced',
    file: '.pre-commit-config.yaml',
    before: ['repos:', '  - repo: https://example.com/bar', '    rev: v1.0.8'],
    base: ['repos:', '  - repo: https://example.com/foo', '    rev: v3.6.0'],
    after: ['repos:', '  - repo: https://example.com/foo', '    rev: v3.7.1'],
    expected: [
      'repos:',
      '  - repo: https://example.com/bar',
      '    rev: v1.0.8',
    ],
  },
  {
    title: 'keeps the image the repository replaced',
    file: 'compose.yaml',
    before: ['services:', '  db:', '    image: example/bar:1.0.0'],
    base: ['services:', '  db:', '    image: example/foo:1.0.0'],
    after: ['services:', '  db:', '    image: example/foo:2.0.0'],
    expected: ['services:', '  db:', '    image: example/bar:1.0.0'],
  },
]

describe('resolveConflicts (real mergiraf binary) — git-produced conflicts', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'keyed-lines-cases-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  it.each(cases)('$title', async ({ file, before, base, after, expected }) => {
    for (const [name, lines] of Object.entries({ before, base, after })) {
      writeFileSync(join(tmpDir, name), text(lines))
    }
    // git merge-file exits with the number of conflicts, so the status is not
    // an error.
    const merged = spawnSync(
      'git',
      [
        'merge-file',
        '-p',
        '--diff3',
        ...['-L', 'before updating', '-L', 'last update'],
        ...['-L', 'after updating', 'before', 'base', 'after'],
      ],
      { cwd: tmpDir, encoding: 'utf8' },
    ).stdout
    const path = join(tmpDir, file)
    writeFileSync(path, merged)

    await resolveConflicts([path], MERGIRAF_BIN_PATH)

    expect(readFileSync(path, 'utf8')).toEqual(text(expected))
  })
})
