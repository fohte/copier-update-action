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

const conflict = (before: string, base: string, after: string): string =>
  `<<<<<<< before updating
${before}||||||| last update
${base}=======
${after}>>>>>>> after updating
`

describe('resolveConflicts (real mergiraf binary) — matching by name', () => {
  let tmpDir: string

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'keyed-lines-integration-'))
  })

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true })
  })

  async function resolve(name: string, input: string): Promise<string> {
    const file = join(tmpDir, name)
    writeFileSync(file, input)
    await resolveConflicts([file], MERGIRAF_BIN_PATH)
    return readFileSync(file, 'utf8')
  }

  it.each([
    ['different versions', '1.0.8', '3.6.0', '3.7.1'],
    ['equal before and base versions', '1.0.0', '1.0.0', '1.1.0'],
  ])(
    'does not move a version to another dependency (%s)',
    async (_, before, base, after) => {
      const input = `{
  "dependencies": {
${conflict(
  `    "bar": "${before}"\n`,
  `    "foo": "${base}"\n`,
  `    "foo": "${after}"\n`,
)}  }
}
`

      expect(await resolve('package.json', input)).toEqual(`{
  "dependencies": {
    "bar": "${before}"
  }
}
`)
    },
  )

  it('does not move a version to another dependency in TOML', async () => {
    const input = `[dependencies]
${conflict('bar = "=0.8.0"\n', 'foo = "=2.0.0"\n', 'foo = "=2.1.0"\n')}`

    expect(await resolve('Cargo.toml', input)).toEqual(`[dependencies]
bar = "=0.8.0"
`)
  })

  it('does not give a replacement dependency the version of the replaced one', async () => {
    const input = `{
  "dependencies": {
${conflict('    "foo": "5.1.0"\n', '    "foo": "5.0.0"\n', '    "bar": "1.2.0"\n')}  }
}
`

    expect(await resolve('package.json', input)).toEqual(`{
  "dependencies": {
${conflict('    "foo": "5.1.0",\n', '    "foo": "5.0.0",\n', '')}    "bar": "1.2.0"
  }
}
`)
  })

  it('removes the comma left before a removed last entry', async () => {
    const input = `{
  "dependencies": {
    "bar": "1.0.0",
${conflict('', '    "foo": "3.6.0"\n', '    "foo": "3.7.1"\n')}  }
}
`

    expect(await resolve('package.json', input)).toEqual(`{
  "dependencies": {
    "bar": "1.0.0"
  }
}
`)
  })

  it('keeps the JSON valid when the template also adds an entry next to the removed one', async () => {
    const input = `{
  "dependencies": {
${conflict(
  '    "bar": "1.0.0"\n',
  '    "bar": "1.0.0",\n    "foo": "3.6.0"\n',
  '    "bar": "1.0.0",\n    "foo": "3.7.1",\n    "qux": "1.0.0"\n',
)}  }
}
`

    expect(await resolve('package.json', input)).toEqual(`{
  "dependencies": {
    "bar": "1.0.0",
    "qux": "1.0.0"
  }
}
`)
  })

  it.each([
    [
      'a YAML catalog',
      'pnpm-workspace.yaml',
      `catalog:
  'bar': 1.0.0
${conflict('', "  '@example/foo': 3.6.0\n", "  '@example/foo': 3.7.1\n")}`,
      `catalog:
  'bar': 1.0.0
`,
    ],
    [
      'a TOML table',
      'Cargo.toml',
      `[dependencies]
bar = "1.0.0"
${conflict('', 'foo = "3.6.0"\n', 'foo = "3.7.1"\n')}`,
      `[dependencies]
bar = "1.0.0"
`,
    ],
  ])(
    'drops the version bump of a removed entry in %s',
    async (_, name, input, expected) => {
      expect(await resolve(name, input)).toEqual(expected)
    },
  )

  it('keeps a mergiraf result that recombines an inline table from both sides', async () => {
    const input = `[dependencies]
${conflict(
  'foo = { version = "1.0.0", features = "a" }\n',
  'foo = { version = "1.0.0", features = "b" }\n',
  'foo = { version = "2.0.0", features = "b" }\n',
)}`

    expect(await resolve('Cargo.toml', input)).toEqual(`[dependencies]
foo = { version = "2.0.0", features = "a" }
`)
  })

  it.each([
    [
      'the name remains as a table of its own',
      `[dependencies]
${conflict('', 'foo = "3.6.0"\n', 'foo = "3.7.1"\n')}
[dependencies.foo]
version = "3.0.0"
`,
    ],
    [
      'the name remains as a dotted key',
      `[dependencies]
${conflict('', 'foo = "3.6.0"\n', 'foo = "3.7.1"\n')}foo.version = "3.0.0"
`,
    ],
    [
      'the name remains elsewhere in the file',
      `[dependencies]
${conflict('', 'foo = "3.6.0"\n', 'foo = "3.7.1"\n')}
[dev-dependencies]
foo = "3.0.0"
`,
    ],
    [
      'the template changed more than the version',
      `[dependencies]
${conflict('', 'foo = "3.6.0"\n', 'foo = "=3.7.1"\n')}`,
    ],
  ])('keeps the conflict when %s', async (_, input) => {
    expect(await resolve('Cargo.toml', input)).toEqual(input)
  })
})
