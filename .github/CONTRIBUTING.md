# Contributing to Template

Thank you for helping to improve the project! We are so happy that you are contributing! 💖

You can contribute to the project at any level. Whether you are new to web development or have been at it for ages doesn't matter. We can use your help!

**No contribution is too small, and all contributions are valued.**

This guide will help you to get started. It includes many details, but don't let that turn you away. Consider this a map to help you navigate the process, and please reach out to us with any questions and concerns in the our public [channel] .

## Conduct

Please review our [Code of Conduct] which describes the behavior we expect from all contributors. Please be kind, inclusive, and considerate when interacting with contributors and maintainers.

## Contributing in issues

You can contribute by [opening an issue][issue] to request a feature or report a bug. We also welcome comments on an issue, bug reproductions, and pull requests if you see how to address an issue.

If you are still determining the details of a feature request, you can start with a [discussion][discussions] where we can informally discuss what you have on your mind.

**Anyone can participate in any stage of contribution**. We urge you to
join in the discussion around bugs and comment on pull requests.

### Asking for help

If you have reviewed our [documentation][docs] and still have questions or are having problems, ask for help in the our public [channel] or [start a discussion][discussions].

### Submitting a bug report

We provide a template to give you a starting point when submitting a bug report. Please fill this template in with all relevant information, but feel free to delete any sections that do not apply.

The most important information is describing the problem and how it impacts you. We also invite you to propose a solution, which could be a description of expected behavior.

We very much appreciate it if you could include a [short, self-contained, correct example][sscce] that demonstrates the issue.

## Development

If you have been assigned to fix an issue or develop a new feature, please follow these steps to get started:

- Fork this repository.
- Install dependencies by running `pnpm install`.
  - We use [pnpm](https://pnpm.io/) for package management.
  - Make sure you have Node LTS installed in your system.
- Optionally run `npx simple-git-hooks` to install git hooks for linting and formatting.
- Implement your changes to files in the `src/` directory and corresponding test files in the `/test` directory.
- Git stage your required changes and commit (see below commit [guidelines](#how-should-i-write-my-commits)).
- Submit PR for review

### Codespaces

This repo has a dev container configuration to enable one click setup of a development environment using Codespaces.

[![Open in GitHub Codespaces](https://github.com/codespaces/badge.svg)][codespaces]

## Pull requests

Pull requests are how we make changes.

Even tiny pull requests to fix typos or improve comments are welcome. Before submitting a significant PR, it is usually best to start by [opening an issue][issue] or [starting a discusssion][discussions]. Taking one of these steps increases the likelihood that your PR will be merged.

All commits must be signed before a pull request will be accepted. See the GitHub [signing commits][signing] and [telling git about your signing key][telling-git] documentation. We recommend generating a new SSH key for signing if you are setting up signing for the first time.

We squash and merge all PRs. Orderly, well-written commits will help us during review, but we don't require a pristine commit history.

### Tests

Run `pnpm run check` from the repository root for the same checks as CI on main.
For a pull request, Turbo selects changed packages and their dependents.
Use a checkout with the base branch history to preview that selection locally.

```sh
TURBO_SCM_BASE=origin/main pnpm run check --affected --dry
TURBO_SCM_BASE=origin/main pnpm run check --affected
```

- `pnpm run build` type-checks packages and emits declarations in dependency order.
- `pnpm run lint` runs Biome.
- `pnpm run test` builds prerequisites and runs Node, browser and workerd tests.
- `pnpm exec turbo run test:browser --filter=iso-web` runs one browser suite.

For watch mode, run `pnpm run test:node -n watch` or `pnpm run test:browser --watch`
from a package that provides the corresponding script.

Turbo caches builds and lint results. Tests always run for selected packages.
Declare internal dependencies with `workspace:` in each package manifest so
Turbo can follow them. New packages under `packages/` join CI automatically
through the `build`, `lint`, `test:node`, `test:browser` and `test:workerd` scripts.

If you are adding a new feature, please add tests that prove the code works correctly and reference them when you submit the pull request.

### Opening a pull request

We provide a [pull request template][template] to give you a starting point when creating a pull request. Please fill this template in, but feel free to delete any sections that do not apply or that you are unsure about.

### Discuss and update

You will likely receive feedback or requests for changes to your pull request. Don't be discouraged! Pull request reviews help us all to collaborate and produce better code. Some reviewers may sign off immediately, and others may have more detailed comments and feedback. It's all part of the process of evaluating whether the changes are correct and necessary.

**Once the PR is open, do not rebase the commits.** Add more commits to address feedback. We will squash and merge all contributions, and we may clean up the history recorded in the final commit.

### Merging

The primary goals for a pull request are to improve the codebase and for the contributor to succeed. Some pull requests may not be merged at the end of the day, but that does not indicate failure. If your pull request is not merged, please know that your efforts are appreciated and will have an impact on how we think about the codebase in the long run.

## Release process

### Record changes in a feature PR

Use [pnpm change](https://pnpm.io/versioning) from the workspace root. Commit
the generated Markdown file in `.changeset/` with the code. Give each
affected package a bump and a short user-facing changelog entry.

```sh
pnpm change iso-base --bump patch --summary "Fix decoding of empty inputs"
pnpm change status
```

Choose `patch` for fixes, `minor` for features or `major` for breaking changes.
For internal changes, use `--bump none` and explain why. CI checks public
packages individually. Changes limited to Markdown, tests or docs directories
are exempt. Keep using Conventional Commits for commit messages.

### Prepare and review a release

1. Run **Actions → Release → Run workflow** on `main`. Enter exact package
   names separated by commas, or `all` for all pending changes. To preview
   locally, run `pnpm version -r --dry-run --json` or
   `pnpm --filter 'iso-dns...' version -r --dry-run --json`.
2. Review the single `pnpm-release` PR. Re-running the workflow replaces its
   selection. Choosing DNS includes pending IP changes, and pnpm can bump
   dependents that require new versions. Review all generated versions,
   changelogs, consumed intents, the ledger and `.changeset/release.json`.
   Remaining intents stay on main. For a first publication, pnpm uses the
   version already in the package manifest.
3. If main moves, run the workflow again before merging. Squash merge after
   CI passes. The push to main publishes only the packages in the reviewed
   plan, using npm trusted publishing. pnpm checks registry metadata and
   tarball availability before publishing dependents. After npm succeeds,
   Actions creates GitHub releases and deploys the docs.

The workflow uses `GH_TOKEN` to push the release branch and open the PR so
CI runs. Keep the npm trusted publisher configured for `release.yml`.
The ledger records consumed change intents. Dependency-only bumps can be
absent from the ledger, so the complete pnpm plan determines what publishes.

### Recover a failed release

Finish the current release before preparing another. If npm times out, check
the registry first. Use **Re-run failed jobs** on the original push run once
the upload is visible. pnpm checks existing versions and resumes the remaining
packages. Do not force a republish or generate new versions to retry.
If GitHub releases or docs fail, rerun only failed jobs. Existing releases
are skipped. If a stale release PR was merged and failed the base check before
publishing, revert that release commit to restore its intents and prepare again.

### How should I write my commits?

Use [Conventional Commit messages](https://www.conventionalcommits.org/).
The change intent determines the release version.

[channel]: https://github.com/hugomrdias/iso-repo/discussions
[codespaces]: https://codespaces.new/hugomrdias/iso-repo
[discussions]: https://github.com/hugomrdias/iso-repo/discussions
[issue]: https://github.com/hugomrdias/iso-repo/issues
[docs]: https://hugomrdias.github.io/iso-repo/
[sscce]: http://www.sscce.org/
[signing]: https://docs.github.com/en/authentication/managing-commit-signature-verification/signing-commits
[telling-git]: https://docs.github.com/en/authentication/managing-commit-signature-verification/telling-git-about-your-signing-key
[template]: PULL_REQUEST_TEMPLATE.md
[Code of Conduct]: CODE_OF_CONDUCT.md
