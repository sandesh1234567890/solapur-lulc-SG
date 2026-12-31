@echo off
setlocal
title Solapur LULC — Production GIS Server
cd /d "%~dp0"

echo Starting Solapur LULC FastAPI backend + GIS web UI on http://127.0.0.1:8080 ...
start "" "http://127.0.0.1:8080/"
python -m uvicorn backend.app:app --host 127.0.0.1 --port 8080
pause

