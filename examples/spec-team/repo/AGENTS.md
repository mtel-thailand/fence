# Project rules

- People write `specs/`. Agents write everything else. Nobody changes `.github/`.
- Node.js 22. `npm test` runs all tests and must pass. GitHub runs it on each pull request.
- Prefer the standard library. Add a dependency only when it removes much work.
- `docs/design/` has the design notes.
