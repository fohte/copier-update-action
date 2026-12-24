import { execFileSync, spawnSync } from 'node:child_process'
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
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

// The name that owns a version is on another line, which git can merge outside
// the conflict.
interface Case {
  title: string
  file: string
  before: string[]
  base: string[]
  after: string[]
  expected: string[]
  // The markers alone do not tell what the owner was before the merge.
  needsStages?: boolean
}

type Versions = Pick<Case, 'before' | 'base' | 'after'>

const text = (lines: string[]): string => lines.map((l) => `${l}\n`).join('')

const sha = (char: string): string => char.repeat(40)

const workflow = (...steps: string[]): string[] => [
  'jobs:',
  '  a:',
  '    steps:',
  ...steps,
  '      - run: test',
]
const setup = (ref: string, version: string): string[] => [
  `      - uses: example/setup-${ref}`,
  '        with:',
  `          version: ${version}`,
]
const namedSetup = (name: string, ref: string, version: string): string[] => [
  `      - name: Set up ${name}`,
  `        uses: example/setup-${ref}`,
  '        with:',
  `          version: ${version}`,
]
const checkout = [
  `      - uses: example/checkout@${sha('a')} # v1.0.0`,
  '        with:',
  '          fetch-depth: 0',
]

const image = (name: string, tag: string): string[] => [
  `${name}:`,
  '  image:',
  `    tag: ${tag}`,
]

const chart = (name: string, tag: string): string[] => [
  'app:',
  '  image:',
  `    repository: example/${name}`,
  `    tag: ${tag}`,
]

const jsonDependencies = (...entries: string[]): string[] => [
  '{',
  '  "dependencies": {',
  ...entries,
  '  }',
  '}',
]

// The repository replaced the template's `foo` with `bar`; the template bumps
// `foo`.
const replaced = (
  entry: (name: string, version: string) => string[],
): Versions & { expected: string[] } => ({
  before: entry('bar', '1.0.8'),
  base: entry('foo', '3.6.0'),
  after: entry('foo', '3.7.1'),
  expected: entry('bar', '1.0.8'),
})

// The repository renamed the project; the template bumps its own version.
const renamed = (
  entry: (name: string, version: string, license: string) => string[],
  rest: string[],
): Versions & { expected: string[] } => ({
  before: entry('real', '1.0.0', 'mine'),
  base: entry('tmpl', '1.0.0', 'x'),
  after: entry('tmpl', '1.1.0', 'theirs'),
  expected: [...entry('real', '1.1.0', 'mine').slice(0, 3), ...rest],
})

const manifest = (
  name: string,
  version: string,
  ...rest: string[]
): string[] => [
  '{',
  `  "name": "${name}",`,
  ...rest,
  `  "version": "${version}"`,
  '}',
]

const tomlProject = (
  table: string,
  name: string,
  version: string,
): string[] => [`[${table}]`, `name = "${name}"`, `version = "${version}"`]

const documents = (image: string, tag: string): string[] => [
  `image: ${image}`,
  `tag: ${tag}`,
  '---',
  'image: example/b',
  'tag: 3.0.0',
]

const block = (before: string[], base: string[], after: string[]): string[] => [
  '<<<<<<< before updating',
  ...before,
  '||||||| last update',
  ...base,
  '=======',
  ...after,
  '>>>>>>> after updating',
]

const cases: Case[] = [
  {
    title: 'keeps the version under `with` of the action the repository uses',
    file: 'ci.yaml',
    before: workflow(...setup('bar@v1.0.0', '1.0.8')),
    base: workflow(...setup('foo@v2.0.0', '3.6.0')),
    after: workflow(...setup('foo@v2.0.0', '3.7.1')),
    expected: workflow(...setup('bar@v1.0.0', '1.0.8')),
    needsStages: true,
  },
  {
    title: 'keeps a named step the repository moved to another action',
    file: 'ci.yaml',
    before: workflow(...namedSetup('bar', 'bar@v1.0.0', '1.0.8')),
    base: workflow(...namedSetup('foo', 'foo@v2.0.0', '3.6.0')),
    after: workflow(...namedSetup('foo', 'foo@v2.1.0', '3.7.1')),
    expected: workflow(...namedSetup('bar', 'bar@v1.0.0', '1.0.8')),
  },
  {
    title: 'keeps the version under `with` of a SHA-pinned action',
    file: 'ci.yaml',
    before: workflow(...setup(`bar@${sha('d')} # v2.0.0`, '1.0.8')),
    base: workflow(...setup(`foo@${sha('b')} # v1.0.0`, '3.6.0')),
    after: workflow(...setup(`foo@${sha('b')} # v1.0.0`, '3.7.1')),
    expected: workflow(...setup(`bar@${sha('d')} # v2.0.0`, '1.0.8')),
    needsStages: true,
  },
  {
    title: 'keeps the tag of the image the repository replaced',
    file: 'values.yaml',
    ...replaced(chart),
  },
  {
    title: 'keeps the tag of the key the repository renamed',
    file: 'values.yaml',
    ...replaced(image),
    needsStages: true,
  },
  {
    title: 'keeps the ref of the repository that a step checks out',
    file: 'ci.yaml',
    ...replaced((name, version) =>
      workflow(
        '      - uses: example/checkout@v1.0.0',
        '        with:',
        `          repository: example/${name}`,
        `          ref: v${version}`,
      ),
    ),
    needsStages: true,
  },
  {
    title: 'keeps the version of a file with CRLF line endings',
    file: 'a.yaml',
    ...replaced((name, version) => [`${name}:\r`, `  version: ${version}\r`]),
  },
  {
    title: 'keeps the version under quoted keys',
    file: 'a.yaml',
    ...replaced((name, version) => [
      `"tool ${name}":`,
      `  "version": ${version}`,
    ]),
  },
  {
    title: 'keeps the version of a list item whose name comes after it',
    file: 'Chart.yaml',
    ...replaced((name, version) => [
      'dependencies:',
      `  - version: ${version}`,
      `    name: ${name}`,
    ]),
  },
  {
    title: 'keeps the version of a list item whose name is not first',
    file: 'a.yaml',
    ...replaced((name, version) => [
      'deps:',
      `  - alias: ${name.slice(0, 1)}`,
      `    name: ${name}`,
      `    version: ${version}`,
    ]),
  },
  {
    title: 'keeps the version of a matrix entry',
    file: 'a.yaml',
    ...replaced((name, version) => [
      'strategy:',
      '  matrix:',
      '    include:',
      `      - tool: ${name}`,
      `        version: ${version}`,
    ]),
  },
  {
    title: 'keeps the version of a TOML array of tables',
    file: 'a.toml',
    ...replaced((name, version) => [
      '[[tool]]',
      `name = "${name}"`,
      `version = "${version}"`,
    ]),
  },
  {
    title: 'keeps the version of a JSON object with a name',
    file: 'a.json',
    ...replaced((name, version) => [
      '{',
      '  "pm": {',
      `    "name": "${name}",`,
      `    "version": "${version}"`,
      '  }',
      '}',
    ]),
  },
  {
    title: 'drops the bump of a removed step that has a version under `with`',
    file: 'ci.yaml',
    before: [
      ...workflow('      - uses: example/checkout@v1.0.0'),
      '  b:',
      '    steps:',
      ...setup('bar@v1.0.0', '1.0.8'),
    ],
    base: workflow(
      '      - uses: example/checkout@v1.0.0',
      ...setup('foo@v2.0.0', '3.6.0'),
    ),
    after: workflow(
      '      - uses: example/checkout@v1.0.0',
      ...setup('foo@v2.0.0', '3.7.1'),
    ),
    expected: [
      ...workflow('      - uses: example/checkout@v1.0.0'),
      '  b:',
      '    steps:',
      ...setup('bar@v1.0.0', '1.0.8'),
    ],
  },
  {
    title: 'drops the bump of a removed SHA-pinned step',
    file: 'ci.yaml',
    before: workflow(...checkout),
    base: workflow(...checkout, ...setup(`foo@${sha('b')} # v1.0.0`, '3.6.0')),
    after: workflow(...checkout, ...setup(`foo@${sha('c')} # v1.1.0`, '3.7.1')),
    expected: workflow(...checkout),
  },
  {
    title: 'drops the bump of a removed image tag',
    file: 'a.yaml',
    before: image('bar', '1.0.0'),
    base: [...image('bar', '1.0.0'), ...image('foo', '3.6.0')],
    after: [...image('bar', '1.0.0'), ...image('foo', '3.7.1')],
    expected: image('bar', '1.0.0'),
  },
  {
    title: 'leaves no comma behind when a whole JSON block goes away',
    file: 'package.json',
    before: jsonDependencies('    "aaa": "1.0.0",', '    "bar": "1.0.0"'),
    base: jsonDependencies(
      '    "aaa": "1.0.0",',
      '    "foo": "1.0.0",',
      '    "bar": "1.0.0"',
    ),
    after: jsonDependencies('    "aaa": "1.0.0",', '    "foo": "1.0.0"'),
    expected: jsonDependencies('    "aaa": "1.0.0"'),
  },
  {
    title: 'keeps the conflict for a dependency kept under an alias',
    file: 'Cargo.toml',
    before: ['[dependencies]', 'baz = { package = "foo", version = "3.0.0" }'],
    base: ['[dependencies]', 'foo = "3.6.0"'],
    after: ['[dependencies]', 'foo = "3.7.1"'],
    expected: [
      '[dependencies]',
      '<<<<<<< before updating',
      'baz = { package = "foo", version = "3.0.0" }',
      '||||||| last update',
      'foo = "3.6.0"',
      '=======',
      'foo = "3.7.1"',
      '>>>>>>> after updating',
    ],
  },
  {
    title: 'applies the version bump of a project the repository renamed',
    file: 'package.json',
    ...renamed(
      (name, version, license) => [
        '{',
        `  "name": "${name}",`,
        `  "version": "${version}",`,
        '  "private": true,',
        '  "a": 1,',
        '  "b": 2,',
        `  "license": "${license}"`,
        '}',
      ],
      [
        '  "private": true,',
        '  "a": 1,',
        '  "b": 2,',
        ...block(
          ['  "license": "mine"'],
          ['  "license": "x"'],
          ['  "license": "theirs"'],
        ),
        '}',
      ],
    ),
  },
  {
    title: 'applies the version bump next to the name of a renamed project',
    file: 'package.json',
    before: manifest('real', '1.0.0'),
    base: manifest('tmpl', '1.0.0'),
    after: manifest('tmpl', '1.1.0'),
    expected: manifest('real', '1.1.0'),
  },
  {
    title: 'applies the version bump of a project with a repository',
    file: 'package.json',
    before: manifest('real', '1.0.0', '  "repository": "example/real",'),
    base: manifest('tmpl', '1.0.0', '  "repository": "example/tmpl",'),
    after: manifest('tmpl', '1.1.0', '  "repository": "example/tmpl",'),
    expected: manifest('real', '1.1.0', '  "repository": "example/real",'),
  },
  ...['package', 'project', 'tool.poetry'].map((table) => ({
    title: `applies the version bump of a renamed [${table}]`,
    file: 'x.toml',
    before: tomlProject(table, 'real', '0.1.0'),
    base: tomlProject(table, 'tmpl', '0.1.0'),
    after: tomlProject(table, 'tmpl', '0.2.0'),
    expected: tomlProject(table, 'real', '0.2.0'),
  })),
  {
    title:
      'applies the version bump of a Cargo workspace with a new repository',
    file: 'Cargo.toml',
    before: [
      '[workspace.package]',
      'version = "0.1.0"',
      'repository = "https://example.com/real"',
      'edition = "2021"',
    ],
    base: [
      '[workspace.package]',
      'version = "0.1.0"',
      'repository = "https://example.com/tmpl"',
      'edition = "2021"',
    ],
    after: [
      '[workspace.package]',
      'version = "0.2.0"',
      'repository = "https://example.com/tmpl"',
      'edition = "2021"',
    ],
    expected: [
      '[workspace.package]',
      'version = "0.2.0"',
      'repository = "https://example.com/real"',
      'edition = "2021"',
    ],
  },
  {
    title: 'applies the version bump of a renamed Helm chart',
    file: 'Chart.yaml',
    before: [
      'apiVersion: v2',
      'name: real',
      'type: application',
      'version: 0.1.0',
    ],
    base: [
      'apiVersion: v2',
      'name: tmpl',
      'type: application',
      'version: 0.1.0',
    ],
    after: [
      'apiVersion: v2',
      'name: tmpl',
      'type: application',
      'version: 0.2.0',
    ],
    expected: [
      'apiVersion: v2',
      'name: real',
      'type: application',
      'version: 0.2.0',
    ],
  },
  {
    title: 'keeps the chart that replaced another of the same repository',
    file: 'Chart.yaml',
    ...replaced((name, version) => [
      'dependencies:',
      `  - name: ${name}`,
      `    version: ${version}`,
      '    repository: https://charts.example.com/stable',
    ]),
  },
  {
    title: 'keeps the tag of an image in an earlier YAML document',
    file: 'k.yaml',
    before: documents('example/c', '0.5.0'),
    base: documents('example/a', '1.0.0'),
    after: documents('example/a', '1.1.0'),
    expected: documents('example/c', '0.5.0'),
  },
  {
    title: 'keeps the version under a key with a space',
    file: 'a.yaml',
    ...replaced((name, version) => [
      'tools:',
      `  ${name} tool:`,
      `    version: ${version}`,
    ]),
  },
  {
    title: 'keeps the version comment of the action the repository moved to',
    file: 'ci.yaml',
    before: workflow(`      - uses: example/setup-bar@${sha('b')} # v1.2.3`),
    base: workflow(`      - uses: example/setup-foo@${sha('a')} # v1.2.3`),
    after: workflow(`      - uses: example/setup-foo@${sha('c')} # v1.3.0`),
    expected: workflow(`      - uses: example/setup-bar@${sha('b')} # v1.2.3`),
  },
  {
    title: 'bumps the kept dependency next to a removed one',
    file: 'Cargo.toml',
    before: ['[dependencies]', 'bar = "1.0.0"'],
    base: ['[dependencies]', 'foo = "3.6.0"', 'bar = "1.0.0"'],
    after: ['[dependencies]', 'foo = "3.7.1"', 'bar = "1.1.0"'],
    expected: ['[dependencies]', 'bar = "1.1.0"'],
  },
]

describe('resolveConflicts (real mergiraf binary) — versions owned by another line', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'owned-keys-cases-'))
    mkdirSync(join(tmpDir, 'sub'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  const git = (args: string[], input = ''): string =>
    execFileSync('git', args, { cwd: tmpDir, encoding: 'utf8', input })

  // Writes the file as git merges it, as copier leaves it in the work tree.
  const writeMerged = (file: string, versions: Versions): string => {
    for (const name of ['before', 'base', 'after'] as const) {
      writeFileSync(join(tmpDir, name), text(versions[name]))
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
    const path = join(tmpDir, 'sub', file)
    writeFileSync(path, merged)
    return path
  }

  // Records the versions as index stages, as copier does.
  const recordStages = (file: string, versions: Versions): void => {
    git(['init', '-q'])
    const entries = [versions.base, versions.before, versions.after].map(
      (lines, i) => {
        const blob = git(['hash-object', '-w', '--stdin'], text(lines)).trim()
        return `100644 ${blob} ${String(i + 1)}\tsub/${file}\n`
      },
    )
    git(['update-index', '--index-info'], entries.join(''))
  }

  it.each(cases)('$title, from the index stages', async (c) => {
    const path = writeMerged(c.file, c)
    recordStages(c.file, c)

    await resolveConflicts([path], MERGIRAF_BIN_PATH)

    expect(readFileSync(path, 'utf8')).toEqual(text(c.expected))
  })

  it.each(cases.filter((c) => c.needsStages !== true))(
    '$title, from the markers',
    async (c) => {
      const path = writeMerged(c.file, c)

      await resolveConflicts([path], MERGIRAF_BIN_PATH)

      expect(readFileSync(path, 'utf8')).toEqual(text(c.expected))
    },
  )

  it('keeps an edit made to the file after the stages were recorded', async () => {
    const versions = replaced((name, version) => [
      `${name}:`,
      `  version: ${version}`,
    ])
    const path = writeMerged('a.yaml', versions)
    recordStages('a.yaml', versions)
    writeFileSync(path, `${readFileSync(path, 'utf8')}added: true\n`)

    await resolveConflicts([path], MERGIRAF_BIN_PATH)

    expect(readFileSync(path, 'utf8')).toEqual(
      text([...versions.expected, 'added: true']),
    )
  })

  it('leaves no owner in the keys when mergiraf cannot run', async () => {
    const versions: Versions = {
      before: ['foo:', '  version: 4.0.0', '  kind: a'],
      base: ['foo:', '  version: 3.6.0', '  kind: a'],
      after: ['foo:', '  version: 3.7.1', '  kind: b'],
    }
    const path = writeMerged('a.yaml', versions)
    recordStages('a.yaml', versions)

    const merged = readFileSync(path, 'utf8')

    await resolveConflicts([path], join(tmpDir, 'no-mergiraf'))

    expect(readFileSync(path, 'utf8')).toEqual(merged)
  })
})
