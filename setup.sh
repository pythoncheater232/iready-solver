#!/usr/bin/env bash
# i-Ready Solver — Arch Linux setup
# Installs dependencies, creates .env from the example, and launches the app.
#
# Run:
#   chmod +x setup.sh
#   ./setup.sh

set -u

echo "========================================"
echo "  i-Ready Solver — Arch Linux Setup"
echo "========================================"
echo

# Check that Node.js is available
if ! command -v node >/dev/null 2>&1; then
    echo "ERROR: Node.js is not installed."
    echo "       Install it first: sudo pacman -S nodejs npm"
    echo ""
    exit 1
fi

echo "[1/3] Installing dependencies (npm install) ..."
npm install
if [ $? -ne 0 ]; then
    echo "ERROR: npm install failed. See the output above."
    exit 1
fi

echo ""
echo "[2/3] Creating .env from .env.example ..."
if [ ! -f .env ]; then
    cp .env.example .env
    echo "  .env created — edit it with your AI key before launching."
else
    echo "  .env already exists — left unchanged."
fi

echo ""
echo "[3/3] Launching i-Ready Solver ..."
echo "  (Close this window or press Ctrl+C to stop the app.)"
echo ""
npm start

echo ""
echo "The app has closed."
