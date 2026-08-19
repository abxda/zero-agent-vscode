# Bitácora de hallazgos — Zero Agent (plugin VS Code sobre el harness Zero)

> Base de conocimiento del proyecto. **Actualizar aquí cada avance, hallazgo o decisión**
> antes de cerrar una sesión de trabajo. Última actualización: **2026-08-19**.

## 1. Objetivo

Plugin de VS Code estilo *GitHub Copilot Chat / agent mode* pero corriendo sobre el
**modelo propio de la institución** (vLLM con Qwen3.8-27B-FP8 en una H100,
`http://10.152.11.81:11704/v1`), reutilizando lo mejor del harness
[Zero](https://github.com/gitlawb/zero) en vez de reimplementar el loop agéntico.

**Motivación**: el BYOK de GitHub Copilot solo cubre el chat en planes individuales y no
permite apuntar el *agent harness* al modelo interno; Copilot CLI/coding agent no admite
endpoints propios en absoluto.

## 2. Decisión de arquitectura

```
VS Code (zero-copilot)  ── JSON-RPC/stdio (ACP v1) ──▶  zero acp  ── OpenAI API ──▶  vLLM / Ollama / mock
   UI: chat, permisos, diffs                            loop agéntico, tools,
   contexto del editor                                  sandbox, sesiones, BYOK
```

- Zero ya trae un servidor **ACP (Agent Client Protocol)**: `zero acp` habla JSON-RPC 2.0
  con framing *newline-delimited JSON* por stdio (`internal/acp/` en el repo de Zero).
- El plugin (**/mnt/data/QWEN/zero-vscode**) es solo cliente ACP + UI; Zero es dueño de
  proveedor/modelo/keys/herramientas/sandbox/sesiones.

## 3. Estado del servidor vLLM (H100)

| Fecha | Estado |
|---|---|
| 2026-08-19 (mañana) | Puerto 11704 caído (`connection refused`); en :8080 vive un FastAPI "Asistente Virtual" (`/status`, `/preguntar`) que probablemente lo consume |
| 2026-08-19 (mediodía) | Arriba con `Qwen/Qwen3.8-27B-FP8`, max_model_len 16384, thinking mezclado en `content`, **sin tool parser** → error `"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser` |
| 2026-08-19 (tarde) | Relanzado: modelo renombrado a **`qwen3-27b-fp8`**, max_model_len **32768**, `--reasoning-parser qwen3` OK (razonamiento separado), pero `--tool-call-parser hermes` **incorrecto** |
| 2026-08-19 (noche) | ✅ **Parser corregido** (tool_calls estructurados). Validado end-to-end: `zero exec` agéntico (read/edit/write/plan, respuesta en español) y **plugin VS Code completo** contra la H100 — autodetección del modelo, turno con edición, diffs, undo, instrucciones Copilot aplicadas, prompt file `/review`. El modelo probó primero shell (denegado sin aprobación), se recuperó solo con `request_permissions` + herramientas de archivo |

**Resuelto** (referencia por si se reinstala el servidor): el parser debe ser
`qwen3_xml`, no `hermes` — Qwen3.8 emite tool calls en XML:

```
<tool_call>
<function=sum>
<parameter=a>2</parameter>...
```

Con `hermes` (que espera JSON) el servidor devuelve `tool_calls: []` y el agente entra en
bucle. Comando completo recomendado:

```bash
vllm serve Qwen/Qwen3.8-27B-FP8 --served-model-name qwen3-27b-fp8 \
  --host 0.0.0.0 --port 11704 --enable-auto-tool-choice \
  --tool-call-parser qwen3_xml --reasoning-parser qwen3 --max-model-len 32768
```

Verificación rápida: el curl con `tools` + `tool_choice:"auto"` debe devolver
`tool_calls` estructurados (no XML dentro de `content`).

## 4. Hallazgos sobre Zero (v0.7.0)

- Instalación usada: `npm install -g --prefix ~/.local @gitlawb/zero` → `~/.local/bin/zero`.
- `zero` del PATH es un lanzador Node; el binario real es **Go estático** (~28 MB) en el
  paquete por plataforma `@gitlawb/zero@<ver>-<plataforma>` (npm) o en GH Releases (~87 MB
  .tar.gz porque incluyen 133 MB de helpers opcionales de browser/terminal).
- **ACP**: `initialize` negocia `protocolVersion` (v1); métodos: `session/new|load|prompt|cancel|set_mode|set_config_option`, extensión `_zero/set_model`; notificaciones `session/update`
  (`agent_message_chunk`, `agent_thought_chunk`, `tool_call`, `tool_call_update`, `plan`,
  `current_mode_update`); petición inversa `session/request_permission` con opciones
  (`allow`, `allow_for_session`, `allow_prefix_for_session`, `always_allow_prefix`, `deny`).
- **Modos de permiso** expuestos por ACP: `auto`, `ask`, `plan`.
  - En `auto` las herramientas de escritura (`write_file`/`edit_file`/`apply_patch`) **no
    se anuncian** al modelo; este debe llamar `request_permissions` primero (con modelos
    pequeños falla mucho).
  - `ask` (= default de la TUI de Zero) anuncia todo y pregunta por cada efecto → es el
    default del plugin (`zero.defaultMode: "ask"`).
- Proveedores: `zero providers add custom-openai-compatible --name X --model M --base-url U
  --auth-header-value "Bearer no-key"` (con `--api-key-env` exige la env var siempre; para
  servidores abiertos es mejor `--auth-header-value`). `zero providers models` lista
  modelos en vivo del endpoint. Config en `~/.config/zero/config.json`.
- `update_plan` requiere items `{content, status}` (no `step`).
- Instrucciones de proyecto: Zero ya lee `AGENTS.md` / `ZERO.md` / `.zero/` solo.
- Zero reejecuta el prompt reconstruyendo historial (el ACP agent concatena turnos), por
  eso las instrucciones repetidas se deduplican en el plugin (una vez por sesión).

## 5. El plugin: qué hay construido (v0.1.0)

Código en `/mnt/data/QWEN/zero-vscode` (instalado como `abxda.zero-agent`).

### UI estilo Copilot
- Webview de chat (barra de actividad "Z", `Ctrl+Alt+Z`): streaming Markdown, *Thinking*
  plegable, tarjetas de herramienta por tipo con salida expandible y enlaces a archivos,
  tarjeta *Plan*, permisos inline con los botones de ACP, welcome con acciones.
- **Changed files**: panel con diff *before ↔ after* (TextDocumentContentProvider
  `zero-before:`), keep/undo por archivo o global. Tracking: snapshots en
  `tool_call`/`request_permission` + FileSystemWatcher para cambios vía shell +
  reconstrucción de `before` desde `old_string/new_string` de `edit_file`;
  `beforeKnown=false` cuando el cambio vino por shell sin snapshot (undo = ofrecer borrar).
- Contexto: adjuntar archivo/selección (chips), selección activa auto-adjunta,
  menú contextual "Zero ▸" (Explain/Fix/Tests/Inline chat, `Ctrl+Alt+I`, `Ctrl+Alt+L`).
- Bloques de código: copiar / insertar en cursor / aplicar a archivo.
- Selector de modelo (status bar + chat), modo (dropdown), proveedor; `/history` reanuda
  sesiones de Zero del workspace; slash commands (`/new /model /mode /provider /undo …`).

### vLLM autodetectado (`zero.vllm.*`)
- `baseUrl` (default `http://10.152.11.81:11704/v1`, configurable), `apiKey`, `model`,
  `profileName` (`vllm`), `autoActivate`.
- Al activar y con **Zero: Refresh vLLM Models / Provider**: consulta `/v1/models`,
  crea/actualiza/activa el perfil en Zero (respetando un proveedor elegido a mano,
  recordado en `globalState.zero.providerOverride`); si hay **varios modelos** aparece un
  dropdown en el chat; el elegido se persiste en `zero.vllm.model`.
- `startupGate` en el agente: la primera sesión espera la sincronización vLLM.

### Personalización de Copilot (`zero.copilotInstructions`, default on)
- `.github/copilot-instructions.md` → siempre; `.github/instructions/*.instructions.md`
  → frontmatter `applyTo: glob` contra archivo activo/adjuntos (glob→regex propio,
  soporta `**`, `*`, `?`, `{a,b}`; carpeta con typo `instrutions` también aceptada);
  `.github/prompts/*.prompt.md` → slash commands con `${file}`, `${selection}`,
  `${input}`, `${workspaceFolder}`… Chips 📖 muestran qué se aplicó. Límites 12 KiB/archivo,
  24 KiB total, 1 envío por sesión.

### Binario autogestionado (`src/installer.ts`, `src/binary.ts`)
- **Pin de compatibilidad**: `PINNED_ZERO_VERSION = '0.7.0'`; el instalador baja exactamente
  esa del registro npm (tarball por plataforma), **verifica sha512**, extrae solo los
  ejecutables top-level (36 MB, descarta helpers/), sanity check `--version`, instala en
  `globalStorage/zero-bin/<ver>/`.
- Resolución: `zero.path` explícito → gestionado (pinned) → `~/.local/bin` etc./PATH.
  El dir gestionado se antepone al PATH del hijo (helpers de sandbox).
- Entornos restringidos: `zero.downloadRegistry` (espejo npm interno) y
  **Zero: Install Zero from File** (npm `.tgz`, GH `.tar.gz` o binario suelto, offline).
- ACP `protocolVersion` ≠ 1 o versión ≠ pin → aviso en el log, no bloqueo.

## 6. Infraestructura de pruebas

- **Mock determinista** `tools/mock_openai.py` (puerto 18999): servidor OpenAI-compatible
  scripted (write_file → edit_file → exec_command → update_plan → respuesta final,
  streaming SSE con `reasoning_content` y tool calls por chunks; 2 modelos en `/models`).
  Permite probar todo el plugin sin GPU.
- **Test de integración** `src/test/suite.ts`: VS Code real bajo `xvfb-run` con
  `--extensionDevelopmentPath/--extensionTestsPath`; capturas con `import` (ImageMagick).
  Verifica: arranque, turno con permisos (aprobación programática), changed files,
  diff, undo (restaura contenido), prompt files `/review`, instrucciones en el prompt
  (visible en el log del mock), dropdown de modelos.
  - ⚠️ Usar `/usr/share/code/code` directamente (el wrapper `/usr/bin/code` se
    des-adjunta y el test no corre).
  - En el user-data-dir de prueba: `chat.disableAIFeatures: true` (si no, el diálogo de
    bienvenida de Copilot tapa la ventana).
- **Test del instalador** (standalone, esbuild + node): descarga real npm (sha512 OK),
  instalación desde `.tgz` local y desde binario suelto; unit test del orden de resolución.
- `tools/acp_smoke.js`: cliente ACP crudo para depurar el protocolo.
- Gotcha de shell: `pkill -f mock_openai` mata también la propia shell del agente
  (coincide con el patrón); usar `for pid in $(pgrep -f "^python3 mock_openai")`.

## 7. Proveedores Zero configurados en esta máquina

| Perfil | Endpoint | Modelo | Uso |
|---|---|---|---|
| `vllm` | http://10.152.11.81:11704/v1 | qwen3-27b-fp8 | el real (gestionado por el plugin) |
| `ollama-local` | localhost:11434/v1 | qwen3:8b | pruebas UI (débil en tool use) |
| `mock` | 127.0.0.1:18999/v1 | mock-agent | tests deterministas |

## 7b. Rendimiento medido del vLLM (H100, qwen3-27b-fp8, 2026-08-19)

| Métrica | Valor |
|---|---|
| Decodificación, 1 stream | **~78 tok/s** (estable en corridas de 512 tokens) |
| TTFT prompt corto | ~0.08 s |
| Prefill (prompt 7.7k tokens) | ~9,700 tok/s → TTFT 0.8 s |
| 4 streams concurrentes | ~72 tok/s cada uno → **278 tok/s agregado** |
| 8 streams concurrentes | ~69 tok/s cada uno, agregado ~218 tok/s con TTFT ~5.7 s (encolado de prefill) |

Script: `scratchpad/bench_tps.py` (streaming con `stream_options.include_usage`,
`enable_thinking:false`). Para uso agéntico (prompts ~8k) el turno típico arranca en <1 s.

## 8. Publicación — repo preparado (2026-08-19)

- Renombrado a **Zero Agent** (`abxda.zero-agent`) — "Copilot" es marca de GitHub/MS.
- `package.json`: publisher `abxda`, repository `https://github.com/abxda/zero-agent-vscode`.
- Añadidos: `LICENSE` (MIT, Abel Coronado), `CHANGELOG.md`,
  `.github/workflows/ci.yml` (typecheck+package en push/PR) y
  `.github/workflows/release.yml` (al taggear `v*`: GH Release con el VSIX + publica a
  Open VSX si existe secret `OVSX_PAT` y a VS Marketplace si existe `VSCE_PAT`).
- ✅ **Publicado en GitHub** (2026-08-19): repo público
  https://github.com/abxda/zero-agent-vscode, rama `main`, tag `v0.1.0`, workflow de
  release en verde → **Release v0.1.0 con `zero-agent-0.1.0.vsix` adjunto**.
  (Nota gh: hizo falta `gh auth refresh -s workflow` para poder subir `.github/workflows/`.)
- Pasos restantes (opcionales, para marketplaces):
  (1) Open VSX: login GitHub en open-vsx.org, reclamar namespace `abxda`, crear token
      → secret `OVSX_PAT` en el repo; re-taggear o relanzar el workflow.
  (2) VS Marketplace: crear publisher `abxda` en marketplace.visualstudio.com/manage,
      PAT de Azure DevOps (scope Marketplace→Manage) → secret `VSCE_PAT`.

## 8b. Publicación (análisis previo)

- GitHub Releases del `.vsix` (inmediato) / **Open VSX** (login GitHub `abxda`, namespace +
  `npx ovsx publish`) / **VS Code Marketplace** (requiere publisher en Azure DevOps + PAT,
  `vsce publish`; cambiar `publisher: "local"` → `abxda`, añadir `repository` y LICENSE).
- ⚠️ Renombrar antes de publicar: "Copilot" es marca de GitHub/MS (candidatos: Zero Chat,
  Zero Agent). Zero es MIT y solo se invoca como binario externo → sin problema de licencia.
- Típico: GitHub Action que al taggear publica a los tres destinos.

## 9. Pendientes

- [x] ~~Servidor: tool-call-parser~~ **corregido y validado end-to-end el 2026-08-19**.
- [x] ~~Nombre publicable + repo~~ **hecho**: Zero Agent, git listo; falta solo push + tokens (ver §8).
- [ ] Posible: VSIX por plataforma con binario embebido (offline empresarial total).
- [ ] Posible: subir el pin de Zero cuando salga versión nueva (re-testear antes).

## 10. Cómo iterar

```bash
cd /mnt/data/QWEN/zero-vscode
npm run build && npm run typecheck            # compilar
npx vsce package --no-dependencies --allow-missing-repository
code --install-extension zero-agent-0.1.0.vsix --force
# test integración (mock o ollama activo en zero):
node esbuild.test.js && ZERO_TEST_OUT=/tmp/shots xvfb-run -a -s "-screen 0 1600x1000x24" \
  /usr/share/code/code --no-sandbox --disable-gpu --disable-workspace-trust \
  --user-data-dir=/tmp/shots/udd --extensions-dir=/tmp/shots/ext --disable-extensions \
  --extensionDevelopmentPath=$PWD --extensionTestsPath=$PWD/dist/test/suite.js <workspace>
```
