# Quota Handoff (`relevo-cuota`)

[English](README.md) · [简体中文](README.zh-CN.md)

Orca plugin (manifest v2) that monitors AI provider quota usage (`claude`, `codex`, `antigravity`) and prepares a one-click handoff prompt to transition active chats to a fallback provider before hitting a rate limit.

## Preview

![Quota Handoff preview](assets/preview.png)

## Features

- **Local RPC monitoring:** Reads `accounts.list` through Orca's local `RuntimeClient` (`orca-rpc.mjs`) with cross-platform resolution on Windows, macOS, and Linux. Fails gracefully with a clear panel status if the runtime client is unavailable.
- **Fallback advisor:** Pure evaluation logic (`handoff.mjs`) detects providers at or above your configured `warningThreshold` and selects the next healthy provider based on `preferredOrder`.
- **Status bar & deduplicated alerts:** Displays the highest active quota percentage in Orca's bottom status bar and shows a desktop notification at most once per provider, window, and reset cycle.
- **One-click copy handoff prompt:** Sidebar panel shows cards for `claude`, `codex`, and `antigravity`, lets you customize the source/target pair, and copies the transition prompt with one click.
- **No silent automation:** Never sends messages to any chat automatically. `newOperationId()` and `sendMutation()` are kept documented in `orca-rpc.mjs` for explicit, user-confirmed actions only.
- **9 languages:** Auto-detects or lets you pick `en`, `zh-CN`, `es`, `ja`, `ko`, `pt-BR`, `de`, `fr`, or `ru`.

## Settings

| Key | Default | Description |
| :--- | :--- | :--- |
| `warningThreshold` | `85` | Usage percentage (`50`–`99`) that triggers a warning and handoff recommendation. |
| `preferredOrder` | `claude,codex,antigravity` | Comma-separated fallback priority order. |
| `handoffTemplate` | *(built-in)* | Prompt template supporting `{provider}`, `{nextProvider}`, and `{usage}`. |
| `language` | `auto` | Display language (`auto`, `en`, `zh-CN`, `es`, `ja`, `ko`, `pt-BR`, `de`, `fr`, `ru`). |

## Commands

- **Quota Handoff: Check quotas now** (`check`)
- **Quota Handoff: Generate handoff prompt** (`copyHandoff`)

## Validation

```bash
orca plugin validate .
```

## License

MIT — Copyright (c) 2026 gomez5757

---

### Resumen (ES)

Plugin v2 de Orca que vigila el consumo de cuota de `claude`, `codex` y `antigravity` usando el cliente RPC local de Orca (`accounts.list`, multiplataforma en Windows, macOS y Linux). Actualiza la barra inferior, avisa una sola vez por proveedor y ventana cuando se supera el umbral, recomienda el mejor proveedor alternativo según `preferredOrder` y deja un mensaje de relevo listo para copiar con un clic desde el panel (sin enviar nada automático a ningún chat).
