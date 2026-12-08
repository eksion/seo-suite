# Contributing

The project is in early development and the contribution process is still being set up. Until the first release, please open an issue to discuss an idea before sending a pull request.

## Ground rules
- Follow `AGENTS.md`.
- Add tests for behavior you change.
- Do not include secrets or real client data in code, tests, fixtures or issues.
- If you copy third-party code or text, say where it came from and under which license so it can be recorded in `NOTICE.md`.

## Local checks

With Bun installed, run `bun install --frozen-lockfile` once, then `bun run check` before pushing. This runs repository hygiene checks, typechecking and tests on your machine; it does not start a hosted runner. Windows and WSL require separate local verification.
