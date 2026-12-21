<!-- opentv-utm-source-supported -->
# Install OpenTV

Follow this guide to install **OpenTV** (`nexu-io/opentv`) locally and connect its Headless MCP server and Director Skills to your local Coding Agent.

## Prerequisites

- **Node.js `>= 22.19.0`**, **npm**, and **Git**
- **FFmpeg & FFprobe** (required for video stitching and media probing; e.g. `brew install ffmpeg`)
- Model credentials via **[OpenDesign Go](https://go.open-design.ai/?utm_source=github&utm_medium=referral&utm_campaign=opentv&utm_content=install_md)** (`vela login`) or login-free **BYOK** (`.env.local` / **Settings → Model Manager**)

## 1. Clone, install, and build

```sh
git clone --depth 1 --single-branch --branch main https://github.com/nexu-io/opentv.git
cd opentv
npm ci
npm run build
```

Keep project data outside the checkout (default `~/OpenTVProjects`, overridable via `OPENTV_PROJECTS_DIR`).

## 2. Connect your local Agent (one command)

Run `npm run setup` for the **current** Agent host. It creates a fixed managed launcher at `~/.opentv/run-mcp.mjs`, registers the `opentv` MCP server without overwriting unrelated entries, installs built-in Skills (`opentv-director`, `opentv-short-drama`, `opentv-comic-drama`), and runs a real MCP handshake check.

| Current Agent | One-command setup | Notes |
| --- | --- | --- |
| **Codex CLI** | `npm run setup -- --host codex` | Updates `~/.codex/config.toml` (pass `--use-cli` to register via `codex mcp add`) |
| **Claude Code** | `npm run setup -- --host claude` | Updates `~/.claude.json` (respects `CLAUDE_CONFIG_DIR`) |
| **Antigravity (`agy`)** | `npm run setup -- --host agy` | Updates `~/.gemini/config/mcp_config.json` (respects `AGY_CONFIG_DIR`) |
| **Cursor** | `npm run setup -- --host cursor` | Updates `~/.cursor/mcp.json` |
| **OpenCode** | `npm run setup -- --host opencode` | Updates `~/.config/opencode/opencode.json` |
| **WorkBuddy / DeepSeek / ChatGPT / Others** | `npm run setup -- --host workbuddy` | Generates `~/.opentv/run-mcp.mjs` and prints ready-to-paste `agentRegistration` JSON (or copy from Studio `/mcp-hub`) |

- Default transport is **`stdio`** (via `~/.opentv/run-mcp.mjs`), which stays stable across Studio/Desktop restarts and works even before Studio starts.
- Long-running video generation and multi-shot workflows default to a **1200s (20 min)** MCP tool timeout on Codex (`tool_timeout_sec`) and Antigravity (`timeoutSeconds`) so renders are not cut off at 60s.
- For managed Streamable HTTP, add `--transport http`. Desktop rotates its local address and session token on restart. For manual setup, select your client under Settings → MCP and copy the HTTP configuration into that client. The address alone cannot authenticate. Keep the configuration private and copy it again after restarting Desktop. To rebind a stale custom port, use Repair in the MCP panel.
- To reconnect a voice service from versions 0.1.1–0.1.3, start it and open Settings → OpenSkydive → Check services. Verify the process on the displayed loopback port, allow only services you trust, then restart Desktop. You can revoke access in the same panel.
- Pass `--dry-run` to preview changes without writing files, `--projects-dir /abs/path` to bind a custom workspace directory, or `--utm-source <channel>` (with optional `--utm-medium` / `--utm-campaign` / `--utm-content` / `--utm-term` / `--ref`) to record anonymous install-channel attribution when telemetry is enabled.

## 3. Start Studio and verify the real MCP handshake

```sh
npm start
# Open http://127.0.0.1:41730 (or run Desktop from `cd desktop && npm run dev`)

# Real initialize -> tools/list -> resources/list -> opentv_list_projects check (redacts secrets):
npm run mcp:check -- --transport both
```

## 4. First Agent verification

After refreshing MCP in your host (or opening a new chat):
1. Call `opentv_doctor` to verify local workspace, FFmpeg/FFprobe, and configured model providers. If needed, call `opentv_account_login`, open the link, and check `opentv_account_status`. See [MCP sign-in](docs/MCP.md).
2. Read `opentv://skills/director` before orchestrating multi-shot canvas workflows.
3. Use `opentv_import_asset` to pull local media into `assets/` and attach to nodes in one step, `opentv_get_job`/`opentv_list_jobs` to track active runs, and `opentv_inspect_media` to verify final MP4 outputs with FFprobe.
4. For concurrent canvas edits alongside the UI, read `canvasRevision` from `opentv_get_canvas` / `opentv_get_node` and pass `expectedRevision` on writes; re-read on `CANVAS_REVISION_CONFLICT`.
