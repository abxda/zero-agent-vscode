# Changelog

## 0.1.0 — 2026-08-19

Primera versión.

- Chat lateral estilo Copilot sobre el harness [Zero](https://github.com/gitlawb/zero)
  vía ACP: streaming Markdown, thinking plegable, tarjetas de herramientas, plan en vivo,
  permisos inline (Ask / Auto / Plan).
- Changed files con diff before↔after, keep/undo por archivo o global.
- Contexto del editor: archivo/selección adjuntables, selección activa automática,
  menú "Zero ▸" (Explain / Fix / Tests / Inline chat), atajos.
- vLLM autodetectado (`zero.vllm.*`): descubre modelos en `/v1/models`, gestiona el
  perfil del proveedor en Zero, dropdown de modelos, botón de refresco.
- Personalización de GitHub Copilot reutilizada: `.github/copilot-instructions.md`,
  `.github/instructions/*.instructions.md` (globs `applyTo`) y
  `.github/prompts/*.prompt.md` como slash commands.
- Binario `zero` autogestionado: descarga la versión fijada (0.7.0) con verificación
  sha512; `zero.downloadRegistry` para espejos npm; instalación offline desde archivo.
- Historial de sesiones de Zero (`/history`), selector de proveedor/modelo/modo.
