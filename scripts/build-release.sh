#!/bin/bash
# Build release ZIPs for v0.2.2
set -e

VERSION="0.2.2"
BUILD_DIR="/tmp/kit-build-$$"
ARTIFACTS="/opt/cursor/artifacts"

echo "Building Carrefour SmartBill Kit v${VERSION}..."

# Create build directory
mkdir -p "$BUILD_DIR"
cd "$(dirname "$0")/.."
ROOT="$(pwd)"

# Install dependencies if needed
if [ ! -d "node_modules" ]; then
  echo "Installing dependencies..."
  npm install --production
fi

# R3 §c: Write real HEAD hash to .kit-commit (not stale 741b4d4)
echo "Generating .kit-commit..."
git rev-parse --short HEAD > .kit-commit

# Create Windows ZIP
echo "Building Windows ZIP..."
WIN_DIR="$BUILD_DIR/carrefour-smartbill-kit-windows"
mkdir -p "$WIN_DIR"

# Copy essential files
cp -r bin src data profiles scripts test-data "$WIN_DIR/"
cp package.json package-lock.json .kit-commit .node-version "$WIN_DIR/"
cp *.bat *.ps1 *.command *.sh "$WIN_DIR/" 2>/dev/null || true
cp -r node_modules "$WIN_DIR/" 2>/dev/null || mkdir -p "$WIN_DIR/node_modules"
cp README*.md "$WIN_DIR/" 2>/dev/null || true

# Create empty required directories
mkdir -p "$WIN_DIR/out" "$WIN_DIR/logs" "$WIN_DIR/.runtime"

# R3 §c: Exclude test-data/domfix/*.pem (self-signed test certs)
rm -f "$WIN_DIR/test-data/domfix/key.pem" "$WIN_DIR/test-data/domfix/cert.pem"

# Create Windows ZIP
cd "$BUILD_DIR"
zip -r "$ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-windows.zip" carrefour-smartbill-kit-windows/
WIN_SIZE=$(stat -f%z "$ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-windows.zip" 2>/dev/null || stat -c%s "$ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-windows.zip")

# Create Mac ZIP (same content, different name)
echo "Building Mac ZIP..."
mv carrefour-smartbill-kit-windows carrefour-smartbill-kit-mac
zip -r "$ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-mac.zip" carrefour-smartbill-kit-mac/
MAC_SIZE=$(stat -f%z "$ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-mac.zip" 2>/dev/null || stat -c%s "$ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-mac.zip")

# Cleanup
cd "$ROOT"
rm -rf "$BUILD_DIR"

echo "✓ Build complete!"
echo "Windows ZIP: $ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-windows.zip ($WIN_SIZE bytes)"
echo "Mac ZIP: $ARTIFACTS/carrefour-smartbill-kit-GENERIC-v${VERSION}-mac.zip ($MAC_SIZE bytes)"
