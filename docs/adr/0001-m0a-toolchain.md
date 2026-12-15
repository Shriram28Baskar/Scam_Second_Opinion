# ADR 0001: M0a toolchain and project foundation

- Status: Accepted (M0a)
- Date: 2026-11-26
- Scope: Milestone M0a (environment and project foundation) only

## Context

M0a establishes a reproducible, minimal foundation for the Next.js application
before any product functionality (WhatsApp, Supabase, AI analysis) is built.
The goals are exact reproducibility, strict typing, and honest quality gates.
The goals do not include feature work or speculative architecture.

## Decision

### Stack and exact versions

All 13 direct dependencies are pinned to exact versions. `package-lock.json`
pins the full transitive graph. The graph installs with
`npm ci --strict-peer-deps`, without `--force`, `--legacy-peer-deps` or
overrides.

| Package | Version | Kind |
| --- | --- | --- |
| next | 16.4.6 | runtime |
| react | 19.3.1 | runtime |
| react-dom | 19.3.1 | runtime |
| typescript | 6.0.3 | dev |
| @types/node | 26.6.11 | dev |
| @types/react | 19.3.3 | dev |
| @types/react-dom | 19.3.0 | dev |
| eslint | 10.15.0 | dev |
| @eslint/js | 10.0.1 | dev |
| typescript-eslint | 8.74.0 | dev |
| @next/eslint-plugin-next | 16.4.6 | dev |
| eslint-plugin-react-hooks | 7.1.1 | dev |
| vitest | 5.1.2 | dev |

The project uses the App Router with a root-level layout: `app/`, `tests/`
and `docs/adr/`. `lib/` will be created only when it has real content.

### Node.js 26 and npm 11

- Node.js 26.13.1 is an LTS release (`process.release.lts` is `"Lithium"`).
  The project gets a supported runtime line without tracking a "Current"
  release.
- The engine ranges of Next.js (`>=20.9.0`), ESLint
  (`^20.19.0 || ^22.13.0 || >=24`) and Vitest (`^22.12.0 || ^24.0.0 || >=26.0.0`)
  all accept Node.js 26.
- npm 11 (11.20.0 locally) supports `devEngines` with `onFail: "error"`.
  This was verified: a deliberately incompatible runtime range made both
  `npm install` and `npm run` fail with `EBADDEVENGINES`.
- Both ranges are capped below the next major (`<27`, `<12`). A major upgrade
  then becomes a deliberate change, not an accident.

### ESLint 10 with a custom flat configuration

`eslint.config.mjs` composes exactly four rule sources:

1. `@eslint/js` (`recommended`)
2. `typescript-eslint` (`recommended`, without type information)
3. `@next/eslint-plugin-next` (`core-web-vitals`)
4. `eslint-plugin-react-hooks` (`flat.recommended`)

The `core-web-vitals` config contributes 22 Next.js rules: 9 at `error` and 13
at `warn`. `npm run lint` runs with `--max-warnings=0`, so the 13 warnings
also block the lint command. Upstream severities are not re-declared.

`eslint-config-next@16.4.6` was not used. It depends on `eslint-plugin-react`,
`eslint-plugin-import` and `eslint-plugin-jsx-a11y`, and the published ESLint
peer ranges of all three stop at ESLint 9. They cannot be installed with
ESLint 10 under strict peer-dependency resolution.

### Rejected alternatives

- **ESLint 9.** This would have made `eslint-config-next` installable. The
  owner chose to start on the current major instead of adopting a major that
  needs a migration soon after the project starts. The cost is the reduced
  lint coverage described below, which the owner accepted.
- **TypeScript 7.** The peer range of `typescript-eslint` 8.74.0 is
  `typescript >=4.8.4 <6.1.0`. TypeScript 7 falls outside that supported
  range, so installing it would need a forced or overridden install. Both are
  prohibited.

### Zod and environment validation deferred to M0b

M0a has no code that reads environment variables or secrets. Adding Zod,
`lib/env.ts` and `.env.example` now would add an unused dependency and a
schema with nothing to validate. They belong with the first code that needs
configuration (M0b). `zod@4.6.7` is present in the tree only because of
`eslint-plugin-react-hooks`, which lists it as a direct dependency. It is also
a peer dependency of `zod-validation-error`, which the same plugin depends on.
Zod is not a direct project dependency, it is dev-only, and the application
does not use it. Adopting it as an application dependency is deferred to M0b.

## Consequences and limitations

### Reduced lint coverage (accepted, temporary)

Compared with `eslint-config-next@16.4.6`, this configuration does **not**
provide:

- The `eslint-plugin-react` recommended rule set. `eslint-config-next` spreads
  it and then turns off `react/no-unknown-property`, `react/react-in-jsx-scope`,
  `react/prop-types` and `react/jsx-no-target-blank`.
- Six `eslint-plugin-jsx-a11y` rules, all at `warn`: `alt-text`, `aria-props`,
  `aria-proptypes`, `aria-unsupported-elements`,
  `role-has-required-aria-props` and `role-supports-aria-props`. **No
  accessibility linting exists in this configuration.**
- One `eslint-plugin-import` rule: `import/no-anonymous-default-export`
  (`warn`). `eslint-config-next` does not enable import ordering,
  unresolved-import or cycle rules either.

`eslint-config-next`'s TypeScript configuration also uses the non-type-checked
`typescript-eslint` `recommended` rules, so switching to it would not add
type-aware linting. Neither configuration uses type-aware rules.

This configuration does not claim full Next.js, React or accessibility lint
coverage.

**Revisit trigger:** before substantial UI implementation begins, or when
the plugins above publish ESLint 10 support, whichever comes first.

### Limits of `devEngines`

- npm enforces `devEngines` only for npm commands such as `npm install`,
  `npm ci` and `npm run`. It does **not** stop someone from running `node`,
  `npx` or a binary in `node_modules/.bin` directly with another Node.js
  version.
- `engines.node` only produces a warning for consumers by default. It is kept
  equal to `devEngines.runtime.version` for documentation and tooling.
- As a separate guard, the D11 test (`tests/manifest.test.ts`) fails if the
  running Node.js major version is not 26. D11 also checks that dependency
  versions are exact, that `engines.node` equals
  `devEngines.runtime.version`, and that both `devEngines` entries use
  `onFail: "error"`. D11 is a configuration-invariant test, not a substitute
  for application tests.

### Line endings

`.gitattributes` normalizes every text file to LF (`* text=auto eol=lf`),
and the project's own CRLF Markdown files were renormalized to LF.

The three vendored skills listed in `skills-lock.json` (`gemini-api-dev`,
`speech-to-text`, `text-to-speech`) are marked `-text` and kept
byte-for-byte as installed. It is not known how their `computedHash` values
are calculated (they do not match a SHA-256 of the file bytes with either
line ending), so their bytes are left untouched. The vendored `impeccable`
skill is kept byte-for-byte too (its `scripts/impeccable.cmd` launcher must
stay CRLF), as are two test inputs whose mixed line endings are part of the
data (`eval/review/review-sheet.csv`, the RBI alert-list HTML fixture).

*Amended 2026-12-15:* the original M0a rule forced LF only for `*.ts`,
`*.tsx`, `*.js`, `*.mjs`, `*.json` and `docs/adr/*.md`. Git for Windows'
default `core.autocrlf=true` then checked other files (`.sql`, `.mts`,
`.jsonl`, `.md`) out as CRLF in a fresh clone, so three multi-line anchors
in `scripts/mutation-check.mjs` stopped matching.

## Assumptions

- `typescript-eslint` `recommended` (not `strict` or a type-checked preset)
  is the intended preset. Moving to type-checked rules is a later decision.
- Vitest runs with its default `node` environment and no configuration file.
  No DOM environment (such as jsdom) is installed.
- No `next.config.*` file is needed yet. Next.js defaults apply.
- Next.js anonymous telemetry is enabled by default and not yet configured.
  Whether to disable it is a separate decision.
