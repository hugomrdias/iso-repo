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

Use [Conventional Commits](https://www.conventionalcommits.org/). Release Please reads these to version packages.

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
- `feat(scope)!:` / `fix(scope)!:` — breaking change (major release). The `!` goes after the scope; `fix!(scope):` does not parse and Release Please silently ignores it
- `test`, `docs`, `chore` — no version bump

Use the package name as `scope` when changes are limited to one package (e.g. `iso-base`, `iso-kv`).

Keep each commit scoped to a single package. Avoid commits that change multiple packages — split them into separate commits instead. Root-only changes (e.g. `pnpm-lock.yaml`) may use `chore` without a scope.

## Error conventions

- Export one `<Domain>Error extends Error` per package for domain, runtime, input, or protocol failures (e.g. `CborError`, `ConfError`, `UcanError`). Use built-in `TypeError` / `RangeError` for programmer misuse of low-level utilities (`iso-base`, `iso-hash`).
- Use Node-style `ERR_<DOMAIN>_<REASON>` string literal union codes in `UPPER_SNAKE_CASE` (e.g. `'ERR_CBOR_TRUNCATED'`, `'ERR_CONF_SCHEMA'`, `'ERR_UCAN_EXPIRED'`), matching the short domain name of the error class (`ERR_CSV_*`, `ERR_XML_*`, `ERR_YAML_*`, `ERR_IP_*`, etc.). Exceptions apply only where an external spec or existing API dictates a different shape (`iso-did` W3C `DIDResolutionResult`, `iso-web` numeric HTTP status `code`).
- Prefer the `(code, message, details?)` constructor shape where `details` is an optional object holding metadata (`offset`, `line`, `column`, `row`, `path`, `issues`, etc.) and optional `cause?: unknown`.
- Set `this.name = '<Domain>Error'` and pass `{ cause: details.cause }` to `super()` only when `details?.cause !== undefined` (never assign `this.cause = ...` manually).
- Always forward `{ cause: err }` when catching and rethrowing an error.
- Attach a non-enumerable `Symbol.for('iso-repo/<domain>-error')` marker on `<Domain>Error.prototype` and expose `static is(value)` for cross-realm and dual-package-safe checks.
- Keep codec and parser error messages privacy-safe and log-injection-safe: never interpolate untrusted payload bytes, keys, values, or secrets into messages.

## Cursor Cloud specific instructions

`package.json` `devEngines.runtime` is Node `^26.15.1` (`onFail: download`). `examples/rpc-todo` also requires Node `>= 24` so TypeScript can run with Node's built-in type stripping. After `pnpm install`, `pnpm exec node -v` should print `v26.15.1`. Login shells prepend `~/.nvm/versions/node/v24.21.0/bin` so `node` is that runtime.

Browser tests use `playwright-test` with Chromium. The environment install command installs the matching `playwright-core` browser. If a browser is missing, reinstall it:

```sh
node "$(find node_modules/.pnpm -path '*/playwright-core/cli.js' -print -quit)" install chromium
```

Runnable examples:

- `examples/rpc-todo`: in that directory, `pnpm server` (port 4000), then `pnpm cli add "buy milk"`, `pnpm cli list`, and `pnpm cli complete <id>`.
- `examples/eip191`: `pnpm --dir examples/eip191 dev` (Vite, port 5173). The page renders an Injected wallet button; connecting needs a browser wallet provider.
