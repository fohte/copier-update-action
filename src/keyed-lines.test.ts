import { describe, expect, it } from 'vitest'

import { dropEntriesRemovedByRepo } from '#keyed-lines'

describe('dropEntriesRemovedByRepo', () => {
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

    expect(dropEntriesRemovedByRepo(input, '[dependencies]\n', false)).toEqual(
      input,
    )
  })
})
