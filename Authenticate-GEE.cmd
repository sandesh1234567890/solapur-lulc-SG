@echo off
title Authenticate Google Earth Engine
echo Opening browser to sign in to Google Earth Engine (no Drive scope)...
echo Project ID: gen-lang-client-0556360903
echo.
"C:\Users\sande\AppData\Local\Packages\PythonSoftwareFoundation.Python.3.12_qbz5n2kfra8p0\LocalCache\local-packages\Python312\Scripts\earthengine.exe" authenticate --force --scopes=https://www.googleapis.com/auth/earthengine,https://www.googleapis.com/auth/cloud-platform
echo.
pause
