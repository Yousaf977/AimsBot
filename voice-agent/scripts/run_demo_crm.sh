#!/usr/bin/env bash
# Starts a throwaway copy of the AIMSBOT CRM on port 3111 for the voice demo.
# Uses the real CRM code but an in-memory database with 3 made-up candidates.
HERE="$(cd "$(dirname "$0")" && pwd)"
export AIMSBOT_BACKEND="${AIMSBOT_BACKEND:-C:/Users/Operations/Desktop/aimsbot/backend}"
export DEMO_VOICE_KEY="$(grep -E '^CRM_VOICE_AGENT_KEY=' "$HERE/../.env" | cut -d= -f2- | tr -d '\r')"
export PORT="${PORT:-3111}" ADMIN_USERNAME=admin ADMIN_PASSWORD=demo-pass
export GROQ_API_KEY= META_APP_SECRET= GOOGLE_SPREADSHEET_ID= GOOGLE_SERVICE_ACCOUNT_JSON= GOOGLE_SERVICE_ACCOUNT_KEY_FILE= GOOGLE_DRIVE_FOLDER_ID=
cd "$AIMSBOT_BACKEND" && exec node --require "$HERE/demo_crm_preload.cjs" src/server.js
