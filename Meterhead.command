#!/bin/sh
# Double-click to start Meterhead on a Mac.
cd "$(dirname "$0")" || exit 1
for py in python3.14 python3.13 python3.12 python3; do
  if command -v "$py" >/dev/null 2>&1 && "$py" -c 'import sys; sys.exit(sys.version_info < (3, 12))'; then
    mkdir -p data
    nohup "$py" app.py >data/log.txt 2>&1 &
    echo "Meterhead is opening. You can close this window."
    exit 0
  fi
done
echo "Meterhead needs Python 3.12 or newer from https://www.python.org/downloads/"
