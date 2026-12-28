# copier-update-action

> **Status: pre-release (`v0.x`).** The action's runtime is still being built out in follow-up commits; the inputs, outputs, and bundled `dist/` referenced below describe the target shape. Until `v1.0.0` is cut, the floating major tag is `v0` and breaking changes can land between minor versions.

A reusable GitHub Action that runs `copier update` against a [copier](https://copier.readthedocs.io/) template and resolves the resulting conflict blocks with [mergiraf](https://mergiraf.org/) so that the updated working tree is as close to mergeable as possible.

The action is **scoped narrowly**: it only updates the working tree. Checkout, branch creation, commit, push, and PR creation are the caller workflow's responsibility. This keeps the action reusable across repositories with different branching and PR conventions.

## Why this action exists

Renovate ships a [Copier manager](https://docs.renovatebot.com/modules/manager/copier/) that opens PRs when the template moves. In practice those PRs frequently land with unresolved conflict markers when the consumer has diverged from the template, because Renovate runs `copier update` with a 2-way merge driver and surfaces every conflict as-is.

This action narrows that gap with a multi-stage pipeline. Where a stage matches entries by name, the name is the line's key, except that `uses` and `image` are named by the action or image they reference, and `version`, `tag`, `rev`, and `ref` belong to an owner. The owner is searched from the surrounding mapping outwards: its `uses`, `repository` (together with `name`), `repo`, `image`, `package`, or `name` value, the first other value of a list item, or its own key (except `with` and `image`). At the top level of a file and in the TOML `[package]`, `[project]`, `[tool.poetry]`, and `[workspace.package]` tables, `name` and `repository` describe the project itself and own nothing:

1. It configures `git config merge.conflictStyle diff3` before running `copier update`, so each conflict block carries the common ancestor (`|||||||` section). This is what mergiraf needs to perform a 3-way merge.
2. In JSON, TOML, and YAML files, it writes the owner into the key of each `version`, `tag`, `rev`, and `ref` line in the three versions copier records as index stages, merges them again, runs the following steps on the result, and then removes the owner. A version therefore does not move to another owner even when the line naming the owner was merged outside the conflict. When the stages are missing or no longer match the file, the three versions are rebuilt from the conflict markers instead; a name that only one side changed, outside the markers, cannot be recovered this way.
3. It hands each conflicted file to `mergiraf solve`. mergiraf's structured merger works at the key level, so a JSON conflict that previously left a 12-line marker around four keys can come back as a 4-line marker around just the one key that actually collides. Fully resolvable blocks disappear entirely; the rest shrink to the still-unresolved regions. For JSON, TOML, and YAML files, mergiraf's result is discarded when it pairs a name with a value that none of the three sides had (mergiraf can mistake a removed dependency and another one for a rename), where the value of a `uses` or `image` line includes its trailing comment, and the following stages start from the content before mergiraf.
4. For conflict blocks that are flat JSON key/value maps (`package.json` dependencies, scripts, ...) that mergiraf still leaves bundled together, it merges key-by-key: a key changed on only one side is adopted from that side, and only a key changed differently on both sides stays conflicted, isolated into its own marker block.
5. In every file, a block where the template only bumped versions (including commit hashes and digests), and the repository either left each bumped line as it was or removed what was bumped on it, is resolved: the lines left as they were take the bump, and the rest stays as the repository has it. What gets bumped is:
   - In any file, a dependency written as a name joined to its version, such as `foo@1.2.3`, `foo:1.2.3-slim@sha256:...`, `foo==1.2.3`, or `FOO_VERSION="1.2.3"` (not `version=`, `tag=`, `rev=`, or `ref=`, which do not say what they are the version of). It is removed when no line of the repository's file, other than lines starting with `#`, gives that exact name a version or tag (`foo@latest`, `foo>=1`, `foo:${VAR}`, `foo @ <url>`, `ENV FOO_VERSION 1.2.3`, ...).
   - In JSON, TOML, and YAML files, also the entry of a `key: value` line (dependencies, GitHub Actions steps, ...). It is removed when its name is nowhere in the repository's file (so renaming the key removes it, even if a dependency on the line moved along), or, for a line with a dependency as above, when that dependency is removed. A dependency that is itself the key of the line (TOML `foo="1.2.3"`) is removed only when that name is gone, not when it moved to a `[dependencies.foo]` table.

   The block stays conflicted when the repository changed a bumped line and these rules do not count what was bumped on it as removed (e.g. the dependency is there with another version or form), the template changed anything besides the versions, or a changed version has no name.

6. For conflicts still left behind, it compares the `before updating` and `after updating` sides as versions. When two lines are identical apart from the version, commit hash, quoting, and trailing comment, it keeps whichever is semantically newer — following the template's bump, or keeping the repository's own newer value instead of downgrading it. Conflicts that aren't a clean version-only difference are left for manual resolution.

The net effect is that PRs which previously needed manual conflict resolution often merge cleanly, and the ones that don't have a strictly smaller surface to review.

## Inputs

| name             | required    | default  | description                                                                                                |
| ---------------- | ----------- | -------- | ---------------------------------------------------------------------------------------------------------- |
| `template-repo`  | yes         | —        | copier template repo in `owner/repo` form (e.g. `fohte/generic-boilerplate`).                              |
| `target-version` | no          | (latest) | ref passed to `copier update --vcs-ref`. When empty, the action resolves the latest release via `gh`.      |
| `github-token`   | conditional | —        | token used by `gh release view` when `target-version` is empty. Needs `contents: read` on `template-repo`. |
| `copier-version` | no          | (latest) | passed to `pipx run copier==<version>`. Empty means use the latest copier from PyPI.                       |
| `extra-data`     | no          | (none)   | newline-separated `key=value` pairs passed as repeated `copier update --data key=value` flags.             |

`github-token` is only required when `target-version` is unset. If you always pin `target-version` from the caller side (e.g. driven by Renovate), the token can be omitted entirely.

`extra-data` answers questions that `--defaults` alone can't fill in, e.g.:

```yaml
with:
  template-repo: your-org/your-template
  extra-data: |
    repo_id=999999
    another_key=another_value
```

## Outputs

| name               | type                                       | description                                                                                                   |
| ------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `target-version`   | string (e.g. `v0.8.10`)                    | the ref that was actually applied. Same as the input when set; otherwise the resolved latest tag.             |
| `changed`          | `'true'` \| `'false'`                      | whether tracked files differ from `HEAD` after the update.                                                    |
| `unresolved-files` | newline-separated string (empty when none) | paths of files that still contain conflict markers after all the stages above have attempted to resolve them. |

`unresolved-files` uses newlines because `$GITHUB_OUTPUT` values are strings. Convert to a JSON array for downstream steps with:

```bash
echo "$UNRESOLVED" | jq -R -s -c 'split("\n") | map(select(length>0))'
```

## Usage

The action does not touch git history or remote state. A minimal caller workflow looks like this:

```yaml
name: copier update

on:
  schedule:
    - cron: '0 6 * * 1'
  workflow_dispatch:

permissions:
  contents: write
  pull-requests: write

jobs:
  copier-update:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6

      - name: Run copier update
        id: copier
        uses: fohte/copier-update-action@v0
        with:
          template-repo: your-org/your-template
          github-token: ${{ secrets.GITHUB_TOKEN }}

      - name: Create branch, commit, and open PR
        if: steps.copier.outputs.changed == 'true'
        env:
          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}
          TARGET: ${{ steps.copier.outputs.target-version }}
          UNRESOLVED: ${{ steps.copier.outputs.unresolved-files }}
        run: |
          branch="copier-update/${TARGET}"
          git switch -c "$branch"
          git add -A
          git -c user.name='github-actions[bot]' \
              -c user.email='41898282+github-actions[bot]@users.noreply.github.com' \
              commit -m "chore: copier update to ${TARGET}"
          git push -u origin "$branch"

          body="Updates the template to \`${TARGET}\`."
          if [ -n "$UNRESOLVED" ]; then
            files=$(echo "$UNRESOLVED" | jq -R -s -c 'split("\n") | map(select(length>0))')
            body=$(printf '%s\n\nUnresolved conflict files: `%s`' "$body" "$files")
          fi
          gh pr create --base main --head "$branch" \
            --title "chore: copier update to ${TARGET}" \
            --body "$body"
```

### Caller responsibilities (out of scope for this action)

The action intentionally does **not** do any of the following. The caller workflow must handle them:

- `actions/checkout` (and choosing a token with `contents: write` if it intends to push)
- Branch creation, commit, push
- PR creation (`gh pr create`, `peter-evans/create-pull-request`, etc.)
- Authentication minting (octo-sts, GitHub App, PAT, etc.)
- **Restoring executable bits on scripts** under e.g. `scripts/bootstrap`. Git tracks executable bits, but copier renders files with default permissions; if the template ships executable scripts, restore them in the caller step (`chmod +x scripts/bootstrap`) before committing.

## Security considerations

- **`--trust` is always passed to copier.** copier templates can execute arbitrary jinja, `_tasks`, and pre/post update hooks. The action passes `--trust` unconditionally because the consumer is presumed to have already chosen to trust the template (they reference it in `.copier-answers.yml`). If you reference a template you do not control, do not use this action.
- **`target-version` is not validated.** Any ref accepted by `copier update --vcs-ref` is accepted here, including arbitrary commits and branches — not just release tags. If you want to restrict to release tags, do so in the caller workflow (e.g. validate the input before calling this action).
- **`github-token` scope.** When `target-version` is empty the action calls `gh release view` against `template-repo`. A token with `contents: read` on that repo is sufficient.
- **mergiraf binary.** The action downloads the mergiraf release tarball from Codeberg. If download or extraction fails, it builds the same version from crates.io with `cargo install --locked`, which requires a Rust toolchain on the runner. The version is hardcoded in the action's source and updated via Renovate. The Codeberg archive is not checksum-verified.
- **`extra-data` values are not masked.** Each `key=value` pair is passed as a `copier update --data` argument, and GitHub Actions echoes the full command line to the job log. Only a value sourced from `secrets.*` gets masked automatically; anything else (including a value composed from one) appears in plain text. Don't put sensitive data in `extra-data`.

## Development

This is a JavaScript action. Source lives under `src/`; the bundled `dist/index.js` (built with [`@vercel/ncc`](https://github.com/vercel/ncc)) is gitignored on `main` and attached only to release tags (`vX.Y.Z` and the floating `vN`) by `.github/workflows/release-please.yml`, so `runs.using: node24` can load it from any released ref. Pull requests verify the bundle still builds; pin to a release tag rather than `main` when consuming the action.

```bash
pnpm install
pnpm test         # tsc --noEmit + vitest run
pnpm build        # ncc build src/index.ts -o dist
```

## License

MIT
