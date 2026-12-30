#!/usr/bin/env sh

cd "$(dirname "$0")"
echo "Zenith Console is starting..."
echo "Open http://localhost:8777 if your browser does not open automatically."

(
  if command -v xdg-open >/dev/null 2>&1; then
    xdg-open http://localhost:8777 >/dev/null 2>&1
  elif command -v open >/dev/null 2>&1; then
    open http://localhost:8777 >/dev/null 2>&1
  fi
) &

if command -v python3 >/dev/null 2>&1; then
  python3 serve.py
elif command -v python >/dev/null 2>&1; then
  python serve.py
else
  echo "Python 3 is required to serve the app locally."
  echo "Install it from https://www.python.org/ and run this script again."
  exit 1
fi
