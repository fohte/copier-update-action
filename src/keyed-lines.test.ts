import { describe, expect, it } from 'vitest'

import { resolveTemplateBumps } from '#keyed-lines'

describe('resolveTemplateBumps', () => {
  it('keeps the block when the template also added a line to it', () => {
    const input = `[dependencies]
<<<<<<< before updating
||||||| last update
foo = "3.6.0"
=======
foo = "3.7.1"
baz = "1.0.0"
>>>>>>> after updating
`

    expect(
      resolveTemplateBumps(input, '[dependencies]\n', false, true),
    ).toEqual(input)
  })

  it('keeps the block when one line is bumped to two different versions', () => {
    const input = `[tools]
<<<<<<< before updating
foo = "3.6.0"
foo = "3.6.0"
||||||| last update
foo = "3.6.0"
foo = "3.6.0"
=======
foo = "3.7.1"
foo = "3.8.0"
>>>>>>> after updating
`

    expect(resolveTemplateBumps(input, input, false, true)).toEqual(input)
  })

  it('does not take a command line the repository edited for a removed entry', () => {
    const input = `run: |
<<<<<<< before updating
  gmake all VERSION=1.0.0
||||||| last update
  make all VERSION=1.0.0
=======
  make all VERSION=1.1.0
>>>>>>> after updating
`

    expect(
      resolveTemplateBumps(
        input,
        'run: |\n  gmake all VERSION=1.0.0\n',
        false,
        true,
      ),
    ).toEqual(input)
  })
})
