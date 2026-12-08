#!/usr/bin/env node
// Test that verifies the Windows and Mac ZIPs contain all required install files
// Usage: node scripts/test-zip-contents.js [artifacts-dir]
// Env: ZIP_DIR=/path/to/artifacts node scripts/test-zip-contents.js
const { execSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const VERSION = '0.2.2'; // R3 §c
// R4.7-6: take ZIP dir from env/arg (default /opt/cursor/artifacts)
const ARTIFACTS = process.env.ZIP_DIR || process.argv[2] || '/opt/cursor/artifacts';
const WIN_ZIP = path.join(ARTIFACTS, `carrefour-smartbill-kit-GENERIC-v${VERSION}-windows.zip`);
const MAC_ZIP = path.join(ARTIFACTS, `carrefour-smartbill-kit-GENERIC-v${VERSION}-mac.zip`);

// Files that install.bat/install.ps1 reference (Windows)
const WINDOWS_REQUIRED_FILES = [
  'install.bat',
  'install.ps1',
  'run.bat',
  'package.json',
  'package-lock.json',
  '.kit-commit',
  '.node-version',
  'bin/kit.js'
];

// Files that install.command/scripts/install-unix.sh reference (Mac)
const MAC_REQUIRED_FILES = [
  'install.command',
  'install.sh',
  'run.command',
  'run.sh',
  'scripts/install-unix.sh',
  'scripts/mac-ui-launch.sh',
  'scripts/env-unix.sh',
  'package.json',
  'package-lock.json',
  '.kit-commit',
  '.node-version',
  'bin/kit.js'
];

function listZipContents(zipPath) {
  try {
    const output = execSync(`unzip -Z1 "${zipPath}"`, { encoding: 'utf8' });
    return output.split('\n').filter(Boolean);
  } catch (err) {
    console.error(`Failed to list ZIP contents: ${zipPath}`);
    throw err;
  }
}

function checkZipFiles(zipPath, requiredFiles, zipType) {
  console.log(`\n=== Checking ${zipType} ZIP: ${path.basename(zipPath)} ===`);
  
  if (!fs.existsSync(zipPath)) {
    console.error(`✗ ZIP file not found: ${zipPath}`);
    return false;
  }

  const stats = fs.statSync(zipPath);
  console.log(`  Size: ${(stats.size / 1024 / 1024).toFixed(2)} MB`);

  const contents = listZipContents(zipPath);
  const topLevelDir = contents[0].split('/')[0];
  
  let allFound = true;
  for (const file of requiredFiles) {
    const fullPath = `${topLevelDir}/${file}`;
    const found = contents.includes(fullPath);
    const status = found ? '✓' : '✗';
    console.log(`  ${status} ${file}`);
    if (!found) {
      allFound = false;
    }
  }

  return allFound;
}

function main() {
  console.log('Testing ZIP contents for v' + VERSION);
  
  let allPassed = true;
  
  // Check Windows ZIP
  if (!checkZipFiles(WIN_ZIP, WINDOWS_REQUIRED_FILES, 'Windows')) {
    allPassed = false;
  }
  
  // Check Mac ZIP
  if (!checkZipFiles(MAC_ZIP, MAC_REQUIRED_FILES, 'Mac')) {
    allPassed = false;
  }

  console.log('\n=== Summary ===');
  if (allPassed) {
    console.log('✓ All required files found in both ZIPs');
    process.exit(0);
  } else {
    console.error('✗ Some required files are missing');
    process.exit(1);
  }
}

main();
