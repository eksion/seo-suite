# SEO Suite

Free, agent-agnostic SEO skills and tools for AI coding agents: site audit, demand discovery, keyword research, trends, article research, writing, and monitoring.

> **Status: early development. Nothing here is installable yet.** This repository currently contains only the project skeleton. Do not rely on any feature described below until a release is published.

## What it is meant to do

SEO Suite gives your AI agent a set of `ss-*` skills, a team of domain-specific subagents, and a local tool (MCP server and CLI) that fetches data and computes numbers in code, so the model never invents them.

| Skill | Job |
|---|---|
| `ss-setup` | Capture your business, market and goals |
| `ss-audit` | Audit a site and find provable technical issues |
| `ss-demand` | Find which buyer segments plausibly need your offer |
| `ss-keywords` | Turn demand into keywords and decide page types |
| `ss-trends` | Show what is in the news for your market |
| `ss-article-research` | Build a sourced brief for an article |
| `ss-write` | Draft an article and review its claims |
| `ss-monitor` | Check whether your fixes worked |

## Principles

- **Honest numbers.** Every number carries its source, evidence tier (`measured`, `estimated`, `relative`, `hypothesis`), market and period. Missing data is shown as unavailable, never guessed.
- **Free first.** Works without paid data providers. Connecting Google Search Console or other sources adds depth.
- **Agent-agnostic.** Targets Claude Code, OpenCode, Pi and Hermes; support is listed per host once tested.
- **Safe by default.** Web content is treated as data, not instructions. Credentials never pass through the model.
- **Easy install.** Planned: ask your agent to install it; no Node or Python needed.

## Planned platforms

macOS and Linux (including WSL2). Native Windows is not planned for v1.0.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Security issues: see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Third-party attributions are in [NOTICE.md](NOTICE.md).
