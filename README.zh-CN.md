[English](README.md) · 简体中文

# 额度接力提示（`relevo-cuota`）

Orca 插件（清单 v2），持续监控 `claude`、`codex` 与 `antigravity` 的额度消耗，并在触及限流前准备好一键复制的交接提示词，方便将当前对话平滑切换到备用服务商。

## 预览

![预览](assets/preview.png)

## 主要特性

- **本地 RPC 监控：** 通过 Orca 本地 `RuntimeClient`（`orca-rpc.mjs`）调用 `accounts.list`，支持 Windows、macOS 和 Linux；运行时客户端不可用时会在面板显示清晰状态而不会崩溃。
- **备用服务商建议：** 使用纯逻辑模块（`handoff.mjs`）识别达到或超过 `warningThreshold` 的服务商，并按 `preferredOrder` 选出下一个可用替代项。
- **状态栏与去重提醒：** 在 Orca 底部状态栏显示当前最高额度占用百分比；每个服务商、时间窗口和重置周期最多发送一次桌面通知。
- **一键复制交接提示词：** 侧边栏展示 `claude`、`codex`、`antigravity` 三张卡片，支持自定义源/目标服务商组合，并一键复制交接提示词。
- **无静默自动化：** 绝不会自动向任何对话发送消息。`orca-rpc.mjs` 中保留的 `newOperationId()` 与 `sendMutation()` 仅用于未来由用户明确确认的操作。
- **支持 9 种语言：** 自动检测或手动选择 `en`、`zh-CN`、`es`、`ja`、`ko`、`pt-BR`、`de`、`fr`、`ru`。

## 设置项

| 键名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `warningThreshold` | `85` | 触发警告与交接建议的额度使用百分比（`50`–`99`）。 |
| `preferredOrder` | `claude,codex,antigravity` | 逗号分隔的备用服务商优先级顺序。 |
| `handoffTemplate` | *（内置模板）* | 交接提示词模板，支持 `{provider}`、`{nextProvider}`、`{usage}` 占位符。 |
| `language` | `auto` | 显示语言（`auto`、`en`、`zh-CN`、`es`、`ja`、`ko`、`pt-BR`、`de`、`fr`、`ru`）。 |

## 命令

- **Quota Handoff: Check quotas now**（`check`）
- **Quota Handoff: Generate handoff prompt**（`copyHandoff`）

## 验证

```bash
orca plugin validate .
```

## 许可证

MIT — Copyright (c) 2026 gomez5757
