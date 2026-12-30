@echo off

cd /d "%~dp0"
echo Zenith Console is starting...
echo Open http://localhost:8777 if your browser does not open automatically.
start "" http://localhost:8777
python serve.py
pause
