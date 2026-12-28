# Agent instructions

## Lint

```sh
pnpm run lint
```

Auto-fix formatting and lint issues:

```sh
pnpm run fix
```

Staged files are checked on commit via Biome. Run `pnpm run fix` before committing if needed.

To lint a single package:

```sh
pnpm --filter iso-base run lint
```

## Test

```sh
pnpm run test
```

To test a single package:

```sh
pnpm --filter iso-base run test
```

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org/). Record release intent separately with `pnpm change <package> --bump patch|minor|major|none --summary "…"`. Commit the generated `.changeset/*.md` with the change. Use `none` for internal changes. Markdown, docs-only and test-only changes need no intent.

Format: `type(scope): short description`

Examples:

- `feat(iso-base): add shared extended JSON serializer`
- `fix(iso-kv): handle empty store reads`
- `test(iso-conf): cover extended JSON types`
- `docs(iso-conf): add missing JSDoc descriptions`
- `chore: sync pnpm-lock.yaml`

Common types:

- `feat` — new feature (minor release)
- `fix` — bug fix (patch release)
- `feat(scope)!:` / `fix(scope)!:` — breaking change (major release). The `!` goes after the scope; `fix!(scope):` does not parse
- `test`, `docs`, `chore` — no version bump

Use the package name as `scope` when changes are limited to one package (e.g. `iso-base`, `iso-kv`).

Keep each commit scoped to a single package. Avoid commits that change multiple packages — split them into separate commits instead. Root-only changes (e.g. `pnpm-lock.yaml`) may use `chore` without a scope.

## Cursor Cloud specific instructions

`package.json` `devEngines.runtime` is Node `^26.15.1` (`onFail: download`). `examples/rpc-todo` also requires Node `>= 24` so TypeScript can run with Node's built-in type stripping. After `pnpm install`, `pnpm exec node -v` should print `v26.15.1`. Login shells prepend `~/.nvm/versions/node/v24.21.0/bin` so `node` is that runtime.

Browser tests use `playwright-test` with Chromium. The environment install command installs the matching `playwright-core` browser. If a browser is missing, reinstall it:

```sh
node "$(find node_modules/.pnpm -path '*/playwright-core/cli.js' -print -quit)" install chromium
```

Runnable examples:

- `examples/rpc-todo`: in that directory, `pnpm server` (port 4000), then `pnpm cli add "buy milk"`, `pnpm cli list`, and `pnpm cli complete <id>`.
- `examples/eip191`: `pnpm --dir examples/eip191 dev` (Vite, port 5173). The page renders an Injected wallet button; connecting needs a browser wallet provider.
