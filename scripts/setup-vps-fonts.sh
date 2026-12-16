#!/usr/bin/env bash
set -e

echo "======================================================"
echo " DUAK VPS - LibreOffice & Roboto Fonts Installation"
echo "======================================================"

# 1. Update apt and install LibreOffice + system fonts
echo "Step 1: Installing LibreOffice & font tools..."
sudo apt-get update
sudo apt-get install -y libreoffice libreoffice-writer fonts-roboto fontconfig

# 2. Copy bundled fonts from backend resources to system font directory
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BACKEND_FONTS_DIR="$(cd "$SCRIPT_DIR/../resources/fonts" && pwd)"
SYSTEM_FONT_DIR="/usr/local/share/fonts/roboto"

echo "Step 2: Installing bundled Roboto fonts into $SYSTEM_FONT_DIR..."
sudo mkdir -p "$SYSTEM_FONT_DIR"
if [ -d "$BACKEND_FONTS_DIR" ]; then
    sudo cp -f "$BACKEND_FONTS_DIR"/*.ttf "$SYSTEM_FONT_DIR/" 2>/dev/null || true
fi

# 3. Also ensure current user local fonts directory has them
USER_FONT_DIR="$HOME/.local/share/fonts/roboto"
mkdir -p "$USER_FONT_DIR"
if [ -d "$BACKEND_FONTS_DIR" ]; then
    cp -f "$BACKEND_FONTS_DIR"/*.ttf "$USER_FONT_DIR/" 2>/dev/null || true
fi

# 4. Refresh fontconfig cache
echo "Step 3: Refreshing font cache..."
fc-cache -f -v

# 5. Verify Roboto installation
echo "Step 4: Verifying Roboto fonts..."
fc-list : family | grep -i "roboto" | sort -u || echo "Notice: fc-list check completed"

echo "======================================================"
echo "✅ Roboto Fonts & LibreOffice Setup Completed!"
echo "======================================================"
