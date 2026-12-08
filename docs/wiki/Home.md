# Forge Documentation — local-first MCP execution runtime for AI assistants

Forge is a local-first, permission-scoped MCP execution runtime for ChatGPT, Codex, Claude, and other explicitly selected compatible controllers. It gives the selected assistant durable execution tools for local files, Git repositories, browsers, and authorized services—**without putting an additional AI agent inside Forge**. The product is intentionally Direct-first: ordinary bounded work stays lightweight, while Process Runtime, managed runs, worktrees, scheduling, and Recovery handle the cases that need durability or isolation.

**Product page:** [Forge at Moretea Lab](https://moretea-lab.tech/forge/) · [GitHub repository](https://github.com/moretea-labs/forge) · [npm package](https://www.npmjs.com/package/@moretea-labs/forge)

## Get started with the latest stable version

Install [Forge v1.9.0](https://github.com/moretea-labs/forge/releases/tag/v1.9.0) from [npm](https://www.npmjs.com/package/@moretea-labs/forge):

```bash
npm install -g @moretea-labs/forge@latest
forge setup
forge setup configure --controller chatgpt --tunnel auto
forge setup next
```

macOS and Linux are supported; WSL2 is the recommended Windows path. Native Windows remains a preview. For upgrades and service setup, see [Installation](Installation).

## Start here

- New user: [Quick Start](Quick-Start)
- Installation choices: [Installation](Installation)
- Connect ChatGPT: [English](Connecting-ChatGPT) · [中文](Connecting-ChatGPT.zh-CN)
- Product model: [Core Concepts](Core-Concepts)
- Request-to-evidence flow: [Execution Lifecycle](Execution-Lifecycle)
- System boundaries: [Architecture](Architecture)
- Runtime behavior: [Runtime Architecture](Runtime-Architecture)
- Source implementation map: [Implementation](Implementation)
- Run and recover the service: [Operations](Operations)
- Computer and provider setup: [Computer and Plugins](Computer-and-Plugins) · [中文教程](Computer-and-Plugins.zh-CN)
- Optional capabilities: [Integrations](Integrations)
- Diagnose a problem: [Troubleshooting](Troubleshooting)
- Trust boundaries: [Security Model](Security-Model)
- Upgrade or publish: [Releases and Upgrades](Releases-and-Upgrades)

## Current baseline

The normal ChatGPT connector uses a bounded 19-tool surface with five preferred facades. Small understood work can go directly from context to patch to verification. Long commands and checks use the managed Process Runtime; separate worktrees are used when concurrency or isolation actually requires them. One Canonical Forge Runtime owns active execution authority, while standalone Recovery remains an independent failure domain.

Plugin capability completeness is deliberately separate from the core Runtime baseline: a plugin can be unavailable without redefining whether repository execution, Process Runtime, or Runtime recovery is correct.

## What belongs where

The Pages site explains stable user concepts and operator decisions. Exact behavior is defined by current source and tests; product requirements, architecture decisions, progress, and acceptance evidence are maintained in GitHub Issues/Project instead of a second internal documentation tree.

## Project links

- [Repository](https://github.com/moretea-labs/forge)
- [Documentation site](https://moretea-labs.github.io/forge/)
- [Issues](https://github.com/moretea-labs/forge/issues)
- [Support](https://github.com/moretea-labs/forge/blob/main/SUPPORT.md)
- [Security policy](https://github.com/moretea-labs/forge/blob/main/SECURITY.md)
