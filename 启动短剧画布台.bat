@echo off
setlocal
cd /d "%~dp0"
set "OPENTV_PROJECTS_DIR=D:\OpenTVProjects"
set "OPENTV_TELEMETRY=0"
set "DO_NOT_TRACK=1"
set "OPENTV_LOCAL_H3_URL=http://127.0.0.1:8189"
rem Pictures: FreeVideo's own picture API first (~20s warm); this URL is only the fallback ComfyUI.
set "OPENTV_LOCAL_IMAGE_URL=http://127.0.0.1:8188"
set "FFMPEG_PATH=E:\ffmpeg\bin\ffmpeg.exe"
set "FFPROBE_PATH=E:\ffmpeg\bin\ffprobe.exe"
set "OPENTV_VOICE_SENSEVOICE_URL=http://127.0.0.1:8083/v1/audio/transcriptions"
set "DSH_HOME=E:\DeepSeek Harness\.dsh-home"
set "DSH_TELEMETRY_MODE=DISABLED"
rem Already running? Just open its page (hidden probe) and exit. Do not touch the code page before
rem this: a UTF-8 page makes cmd hand the Chinese install path to powershell garbled, the probe then
rem fails and a second server would be started on a taken port.
powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0scripts\open-ui-when-ready.ps1" -Probe >nul 2>&1
if not errorlevel 1 exit /b 0
rem FreeVideo updates itself (twice on 2026-12-19) and changed its node whitelist once. Check the
rem contract first: silent when it matches, prints the diff when it does not, never blocks.
rem The script lives with the other ops tools so this repo stays free of ops-only code.
rem Its summary is Chinese, so switch only this call to UTF-8 and put the console back afterwards.
for /f "tokens=2 delims=:" %%p in ('chcp') do set "OPENTV_OLDCP=%%p"
chcp 65001 >nul
"C:\Program Files\nodejs\node.exe" "D:\½Å±¾¹Ü¼Ò\tools\freevideo-compat.mjs" --quiet
if defined OPENTV_OLDCP chcp %OPENTV_OLDCP% >nul
rem Start the server in this window; a hidden waiter opens the web UI once /api/health is ready.
start "" /b powershell -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0scripts\open-ui-when-ready.ps1" >nul 2>&1
"C:\Program Files\nodejs\node.exe" --experimental-strip-types server/index.ts
