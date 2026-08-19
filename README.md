# Zero Agent — VS Code

Asistente de programación estilo **GitHub Copilot Chat / agent mode**, pero ejecutado
sobre **tu propio modelo** (vLLM en la H100 de la institución, Ollama local, cualquier
endpoint OpenAI-compatible). El "cerebro" agéntico es el harness
[Zero](https://github.com/gitlawb/zero): la extensión lo lanza como subproceso
(`zero acp`) y habla con él por **ACP (Agent Client Protocol)**, así que hereda todo lo
bueno de Zero — herramientas de lectura/edición/shell, sandbox, permisos, sesiones
persistentes, plan mode, MCP, skills — y VS Code solo pone la interfaz.

```
VS Code (este plugin)  ── JSON-RPC/stdio (ACP) ──▶  zero acp  ── OpenAI API ──▶  vLLM / Ollama / …
   chat, diffs, permisos,                          loop agéntico, tools,
   contexto del editor                             sandbox, sesiones
```

## Funciones

| Copilot | Zero Agent |
|---|---|
| Chat lateral con streaming y Markdown | ✅ Vista "Zero" en la barra de actividad (`Ctrl+Alt+Z`) |
| Agent mode: lee archivos, edita, ejecuta comandos | ✅ Tarjetas de herramienta (read / edit / run / search / fetch) con salida expandible |
| Confirmación de acciones | ✅ Permisos inline: *Allow · Allow for this session · Reject · Cancel* (modos **Ask / Auto / Plan**) |
| Changed files con Keep / Undo | ✅ Panel *Changed files* con diff (before ↔ after), keep y undo por archivo o todos |
| Contexto: archivo / selección (#file, #selection) | ✅ Clip 📎 → archivo actual, selección, elegir archivos; la selección activa se adjunta sola |
| Acciones sobre selección (Explain / Fix / Tests) | ✅ Menú contextual "Zero ▸", `Ctrl+Alt+I` inline chat, `Ctrl+Alt+L` añadir selección |
| Bloques de código: copiar / insertar / aplicar | ✅ |
| Pensamiento del modelo | ✅ Sección *Thinking* plegable (`zero.showThinking`) |
| Plan / TODO del agente | ✅ Tarjeta *Plan* en vivo |
| Selector de modelo | ✅ Barra de estado y botón en el chat (`/model`) |
| Historial | ✅ `/history` reanuda sesiones de Zero del mismo workspace |
| Cambiar proveedor | ✅ `/provider` (vLLM, Ollama, …) y `Zero: Add OpenAI-compatible Provider` |

Comandos slash en el chat: `/new /history /model /mode /provider /file /selection /undo /restart /log /settings`.

## Instalación

1. **Zero**: no hace falta instalar nada — al primer arranque, si no encuentra `zero`,
   la extensión ofrece **descargarlo ella misma** (binario Go estático, ~36 MB en disco,
   verificación sha512 contra el registro npm) a su carpeta privada. Alternativas:
   `Zero: Install Zero from File` (offline), `npm install -g @gitlawb/zero`, o `zero.path`.
2. **Proveedor** apuntando al vLLM interno (o usa el comando *Zero: Add OpenAI-compatible Provider* dentro de VS Code):
   ```bash
   zero providers add custom-openai-compatible \
     --name vllm \
     --model qwen3-27b-fp8 \
     --base-url http://10.152.11.81:11704/v1 \
     --auth-header-value "Bearer no-key" \
     --set-active
   zero providers check vllm --connectivity
   ```
3. **Extensión**: `code --install-extension zero-agent-0.1.0.vsix`

## vLLM: flags necesarios en el servidor (H100)

Para que el modelo pueda usar herramientas (sin esto el agente falla con
`"auto" tool choice requires --enable-auto-tool-choice and --tool-call-parser`):

```bash
vllm serve Qwen/Qwen3.8-27B-FP8 \
  --served-model-name qwen3-27b-fp8 \
  --host 0.0.0.0 --port 11704 \
  --enable-auto-tool-choice \
  --tool-call-parser qwen3_xml \
  --reasoning-parser qwen3 \
  --max-model-len 32768
```

> ⚠️ **`--tool-call-parser` debe ser `qwen3_xml`** (no `hermes`): Qwen3.8 emite las
> llamadas en formato XML (`<function=...><parameter=...>`), y con `hermes` el servidor
> devuelve `tool_calls: []` y el agente no puede trabajar. Si tu versión de vLLM no lista
> `qwen3_xml` (`vllm serve --help | grep -A5 tool-call-parser`), actualiza vLLM o prueba
> `qwen3_coder`.

## El binario `zero`: qué es y cómo se gestiona

`zero` es un **ejecutable Go estático** (ELF/Mach-O/PE, sin dependencias de runtime;
~28 MB) más dos helpers de sandbox en Linux. Orden de resolución de la extensión:

1. `zero.path` explícito (si lo cambias del valor por defecto) — siempre gana.
2. **Binario gestionado**: la versión **fijada** `0.7.0` que esta versión de la extensión
   ha sido probada, instalada en el almacenamiento de la extensión.
3. `~/.local/bin`, `~/go/bin`, `/usr/local/bin`, PATH.

### Compatibilidad

El contrato extensión↔zero es el protocolo **ACP versionado** (se negocia
`protocolVersion` en el initialize) más unos pocos subcomandos CLI con `--json`. Para
que una actualización de Zero no rompa nada:

- Cada release de la extensión **fija** (`PINNED_ZERO_VERSION`) la versión de Zero con la
  que se probó; el instalador descarga exactamente esa, nunca "latest".
- Si corres otro zero (PATH o `zero.path`) y la versión negocia un protocolo distinto o
  difiere de la probada, se registra un aviso y puedes volver a la versión probada con
  **Zero: Install Pinned Zero**.
- Actualizar Zero = nueva release de la extensión con el pin subido tras pasar los tests.

### Entornos restringidos / air-gapped

- `zero.downloadRegistry`: apunta el descargador a tu espejo npm interno
  (Artifactory/Nexus) en vez de registry.npmjs.org.
- **Zero: Install Zero from File** — acepta el `.tgz` de npm
  (`zero-0.7.0-<plataforma>.tgz`), el `.tar.gz` de los GitHub Releases o el binario
  suelto, descargados en otra máquina. Verifica el binario ejecutando `--version` antes
  de activarlo.
- O instala zero por tus medios y usa `zero.path`.
- El proxy corporativo: la descarga usa HTTPS directo; si tu red exige proxy, usa la vía
  de archivo local o el espejo interno.

## vLLM autodetectado

La extensión consulta `{zero.vllm.baseUrl}/models` al arrancar (y con **Zero: Refresh
vLLM Models / Provider**): crea/actualiza el perfil `vllm` de Zero, lo activa (salvo que
hayas elegido otro proveedor a mano) y, si el servidor sirve **varios modelos**, muestra
un desplegable de modelo junto al de modo en el chat. El modelo elegido se recuerda en
`zero.vllm.model`.

## Personalización de Copilot reutilizada

Con `zero.copilotInstructions` (activado por defecto) la extensión lee los mismos
archivos que usa GitHub Copilot:

- `.github/copilot-instructions.md` — se antepone a cada conversación.
- `.github/instructions/*.instructions.md` — con frontmatter `applyTo: "glob"`; solo se
  aplican cuando el archivo activo/adjunto coincide con el glob (se acepta también la
  carpeta `.github/instrutions`).
- `.github/prompts/*.prompt.md` — aparecen como comandos `/<nombre>` en el chat, con
  expansión de `${file}`, `${selection}`, `${input}`, `${workspaceFolder}`…

Cada archivo de instrucciones se envía una sola vez por sesión (Zero conserva el
historial), y en el mensaje se muestran como chips 📖.

## Ajustes (`zero.*`)

| Ajuste | Por defecto | Descripción |
|---|---|---|
| `zero.path` | `zero` | Ruta al binario (se busca también en `~/.local/bin`) |
| `zero.defaultMode` | `ask` | Modo de permisos al iniciar sesión: `ask` (todas las herramientas visibles, cada cambio pregunta — igual que la TUI de Zero), `auto`, `plan` |
| `zero.showThinking` | `true` | Mostrar el razonamiento |
| `zero.autoAttachSelection` | `true` | Adjuntar la selección activa automáticamente |
| `zero.autoOpenDiff` | `false` | Abrir el diff al terminar cada edición |
| `zero.systemHint` | `""` | Instrucción extra antepuesta a cada mensaje (p.ej. "Responde en español") |
| `zero.env` | `{}` | Variables de entorno extra para el proceso `zero` |
| `zero.vllm.baseUrl` | `http://10.152.11.81:11704/v1` | URL del vLLM a autodetectar |
| `zero.vllm.apiKey` | `""` | API key del vLLM (vacío si es abierto) |
| `zero.vllm.model` | `""` | Modelo preferido (vacío = primero servido) |
| `zero.vllm.profileName` | `vllm` | Nombre del perfil de Zero gestionado |
| `zero.vllm.autoActivate` | `true` | Activar el perfil vLLM si responde |
| `zero.copilotInstructions` | `true` | Leer instrucciones/prompts de Copilot |
| `zero.downloadRegistry` | `registry.npmjs.org` | Registro npm (espejo interno) para descargar zero |

Las instrucciones de proyecto de Zero (`AGENTS.md`, `ZERO.md`, `.zero/`) y su config
(`~/.config/zero/config.json`, MCP, skills, plugins) se aplican tal cual.

## Desarrollo

```bash
npm install
npm run build          # dist/extension.js + dist/webview.js
npm run typecheck
npm run package        # genera el .vsix
# prueba de integración (VS Code real bajo Xvfb, requiere un proveedor activo):
node esbuild.test.js && ZERO_TEST_OUT=/tmp/shots xvfb-run -a /usr/share/code/code \
  --extensionDevelopmentPath=$PWD --extensionTestsPath=$PWD/dist/test/suite.js <workspace>
```

Estructura: `src/acp/` cliente JSON-RPC/ACP · `src/agent.ts` ciclo de vida de `zero acp`
y sesiones · `src/chatView.ts` webview host · `src/changes.ts` seguimiento de cambios,
diff/undo · `src/zeroCli.ts` envoltorio de `zero providers|sessions|doctor` ·
`media/main.ts|css` interfaz del chat.

### Banco de pruebas sin GPU

`tools/mock_openai.py` es un servidor OpenAI-compatible determinista (write_file →
edit_file → exec_command → update_plan → respuesta) para probar la extensión sin modelo:

```bash
python3 tools/mock_openai.py 18999 /tmp/mock.log &
zero providers add custom-openai-compatible --name mock --model mock-agent \
  --base-url http://127.0.0.1:18999/v1 --auth-header-value "Bearer no-key" --set-active
```
`tools/acp_smoke.js <workspace> "<prompt>"` habla ACP directamente con `zero acp` (útil para depurar el protocolo).
