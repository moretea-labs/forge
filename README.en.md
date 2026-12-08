# Forge — local-first MCP execution runtime for AI assistants

Forge connects a selected AI assistant—ChatGPT, Codex, Claude, or another compatible MCP controller—to permission-scoped operations on your computer, code repositories, browser, and connected services. **Your AI assistant decides; Forge executes, persists, and verifies.** Forge is not an internal AI coding model or a hosted AI API. When ChatGPT is the controller, a separate OpenAI API key is not required.

## Install and connect

Requires Node.js 20.10+ and npm (or Bun).

```bash
npm install -g @moretea-labs/forge@latest
forge --version
forge setup
forge setup configure --controller chatgpt --tunnel auto
forge setup next
```

Supported hosts: macOS and modern Linux; use WSL2 for the recommended Windows path. Native Windows is a preview with a limited portable Runtime scope. Git is needed only for repository development features. Forge is the execution layer, not the model: the selected external assistant remains responsible for reasoning and task decisions.

## Learn more

- [Forge product page](https://moretea-lab.tech/forge/)

- See [README.md](README.md) for the maintained English product overview, capability descriptions, and security model.
- [Installation and setup](https://moretea-labs.github.io/forge/Installation.html)
- [Connect ChatGPT over MCP](https://moretea-labs.github.io/forge/Connecting-ChatGPT.html)
- [Features and providers](https://moretea-labs.github.io/forge/Core-Concepts.html)
- [Documentation](https://moretea-labs.github.io/forge/)
- [Latest stable release (v1.9.0)](https://github.com/moretea-labs/forge/releases/tag/v1.9.0) · [npm package](https://www.npmjs.com/package/@moretea-labs/forge)
