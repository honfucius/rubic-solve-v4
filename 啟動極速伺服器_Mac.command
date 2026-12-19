#!/bin/bash
cd "$(dirname "$0")"
if command -v python3 >/dev/null 2>&1; then
  python3 start_server.py
else
  echo "找不到 python3，請先安裝 Python 3。"
  read -p "按 Enter 鍵離開..."
fi
