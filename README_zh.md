# omp-cpa-provider

[![oh-my-pi](https://img.shields.io/badge/oh--my--pi-%E2%89%A5%2019.8-8A2BE2?style=flat-square)](https://github.com/can1357/oh-my-pi)
[![CLIProxyAPI](https://img.shields.io/badge/CLIProxyAPI-provider-0A7EA4?style=flat-square)](https://github.com/router-for-me/CLIProxyAPI)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
[![License: LGPL-3.0](https://img.shields.io/badge/license-LGPL--3.0-green?style=flat-square)](LICENSE)

[English](README.md) | 简体中文

[CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI)（CPA）的 [oh-my-pi](https://github.com/can1357/oh-my-pi) provider 扩展。需要 omp 19.8 或更高版本，支持一个 CPA 实例。

## 安装

```bash
omp plugin install github:tanhHeng/omp-cpa-provider
```

重启 omp，然后运行 `/login cpa`，依次输入：

1. **CPA URL**：默认 `http://127.0.0.1:8317`，保留反向代理的路径前缀。
2. **API key**：CPA 的 `api-keys` 之一，用于模型列表和请求。
3. **管理密钥（可留空）**：CPA 的 `remote-management.secret-key`，填写后启用 `/usage`。

密钥会先验证再保存。更换地址或密钥时，重新登录即可。

## 功能

- 从 CPA 自动发现模型，模型标识为 `cpa/<模型 ID>`。优先显示 omp 内置目录中的名称，其次是 models.dev 和 CPA 提供的名称，最后是模型 ID。`/cpa-refresh` 立即刷新。
- Claude 使用 Anthropic Messages，GPT/Codex 使用 OpenAI Responses，其他模型使用 Chat Completions。
- 模型 ID 与 Anthropic 官方目录完全一致时，omp 可按模型能力在对话中增减工具、发送仅当轮有效的系统提示、显示思考进度。omp 不再把无签名的推理内容作为思考块重发。带前缀的 ID（如 `team/claude-opus-5-6`）和其他别名仍使用 omp 的代理默认设置。
- `/usage` 按账号显示 Claude 和 Codex 的订阅额度。其他账号需要 CPA 端的额度插件或 `quota_probe`。
- CPA 响应慢时，`/usage` 先显示上次的数据，并在后台更新。重新打开面板或按 `r` 即可看到新数据。

omp 优先使用内置目录中的输入、输出和缓存价格。如果缺少内置名称或价格，或输入和输出价格均为 0，插件会在后台下载 [models.dev](https://models.dev/) 的模型目录。模型列表无需等待下载，插件也不会向 models.dev 发送 CPA 密钥或模型 ID。找到无歧义的精确匹配后，插件会自动更新名称或估价。可用 `/cpa-refresh` 重新查询。估价不影响供应商的实际收费。输出上限仍取自 omp 内置目录。

## Provider 图标

安装后首次进入 omp 交互界面时，扩展会询问一次是否配置 CPA 图标。也可以手动执行：

```bash
omp -p "/cpa-icon"        # 配置图标
omp -p "/cpa-icon reset"  # 移除图标
```

在 omp 内直接使用 `/cpa-icon`。该命令会下载 [CPA 管理面板](https://github.com/router-for-me/Cli-Proxy-API-Management-Center)的 logo，并写入 `models.yml` 的 `providerIcons.cpa`，覆盖已有设置。只有 Tern 终端会显示 provider 图标。

## 管理密钥

- 管理密钥能修改 CPA 配置，与 API key 一起存放在 omp 的本地凭证库中。本扩展只用它查询账号和额度。
- 远程 CPA 需要开启 `allow-remote`，请使用 HTTPS。
- 连续 5 次错误会让 CPA 封禁客户端 IP 30 分钟，因此扩展在同一进程内不会重试被拒绝的密钥。

## 开发

在仓库根目录执行：

```bash
bun install
bun run check
omp plugin link .  # 在 omp 中使用当前目录的代码
```
