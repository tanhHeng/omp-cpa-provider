# omp-cpa-provider

[![oh-my-pi](https://img.shields.io/badge/oh--my--pi-%E2%89%A5%2019.8-8A2BE2?style=flat-square)](https://github.com/can1357/oh-my-pi)
[![CLIProxyAPI](https://img.shields.io/badge/CLIProxyAPI-provider-0A7EA4?style=flat-square)](https://github.com/router-for-me/CLIProxyAPI)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
[![License: LGPL-3.0](https://img.shields.io/badge/license-LGPL--3.0-green?style=flat-square)](LICENSE)

English | [简体中文](README_zh.md)

An [oh-my-pi](https://github.com/can1357/oh-my-pi) provider extension for [CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) (CPA). Requires omp 19.8 or later and supports one CPA instance.

## Installation

```bash
omp plugin install github:tanhHeng/omp-cpa-provider
```

Restart omp, run `/login cpa`, and enter:

1. **CPA URL**: defaults to `http://127.0.0.1:8317`. Reverse-proxy path prefixes are kept.
2. **API key**: one of CPA's `api-keys`, used for the model list and model requests.
3. **Management key (optional)**: CPA's `remote-management.secret-key`. Enables `/usage`.

Keys are checked before they are saved. To change the URL or a key, log in again.

## Features

- Discovers models from CPA as `cpa/<model ID>`. Display names come from omp’s built-in catalog, then models.dev, then CPA, then the model ID. `/cpa-refresh` reloads the list immediately.
- Uses Anthropic Messages for Claude, OpenAI Responses for GPT/Codex, and Chat Completions for other models.
- For exact Anthropic model IDs, omp can change tools mid-conversation, limit system instructions to one turn, and show thinking updates where the model supports them. It does not resend unsigned reasoning as thinking blocks. Prefixed IDs such as `team/claude-opus-5-6` and other aliases keep omp’s proxy defaults.
- Shows Claude and Codex subscription quotas per account in `/usage`. Other accounts need a quota plugin or `quota_probe` on the CPA side.
- When CPA answers slowly, `/usage` opens with the previous numbers and refreshes them in the background. Open it again or press `r` to see the new ones.

omp uses its bundled token and cache prices first. If a name or price is missing or both input and output rates are zero, the extension downloads the [models.dev](https://models.dev/) catalog in the background. Discovery does not wait for the download or send CPA keys or model IDs to models.dev. An unambiguous exact match updates the name or estimate automatically. Use `/cpa-refresh` to check again. These estimates do not change what your provider charges. Output limits still come from omp's built-in catalog.

## Provider icon

On the first interactive start after installation, the extension asks once whether to set up the CPA icon. You can also run it yourself:

```bash
omp -p "/cpa-icon"        # set the icon
omp -p "/cpa-icon reset"  # remove it
```

Inside omp, use `/cpa-icon`. The command downloads the [CPA Management Center](https://github.com/router-for-me/Cli-Proxy-API-Management-Center) logo and sets `providerIcons.cpa` in `models.yml`, replacing any icon already set there. Only the Tern terminal displays provider icons.

## Management key

- The management key can change CPA's configuration. It is stored with the API key in omp's local credential store, and this extension uses it only to query accounts and quotas.
- A remote CPA needs `allow-remote` enabled. Use HTTPS.
- CPA bans a client IP for 30 minutes after 5 failed attempts, so the extension does not retry a rejected key within the same process.

## Development

From the repository root:

```bash
bun install
bun run check
omp plugin link .  # use this checkout in omp
```
