/**
 * rebuild-pty.js
 * Fallback script to rebuild node-pty from source on Linux/Mac.
 * Called automatically via postinstall if the quick rebuild fails.
 */
const { execSync } = require('child_process');
const os = require('os');
const path = require('path');
const fs = require('fs');

const platform = os.platform();
const ptyPath = path.join(__dirname, '..', 'node_modules', 'node-pty');

console.log(`[rebuild-pty] Platform: ${platform}`);
console.log(`[rebuild-pty] node-pty path: ${ptyPath}`);

if (!fs.existsSync(ptyPath)) {
  console.error('[rebuild-pty] node-pty not found in node_modules — skipping.');
  process.exit(0);
}

function run(cmd, cwd) {
  console.log(`[rebuild-pty] > ${cmd}`);
  try {
    execSync(cmd, { cwd, stdio: 'inherit' });
    return true;
  } catch (e) {
    console.warn(`[rebuild-pty] Command failed: ${e.message}`);
    return false;
  }
}

// On Windows prebuilds work fine — nothing to do
if (platform === 'win32') {
  console.log('[rebuild-pty] Windows detected — prebuilds should work, skipping rebuild.');
  process.exit(0);
}

// Linux / macOS — try several strategies in order
console.log('[rebuild-pty] Unix detected — attempting to rebuild node-pty from source...');

let success = false;

// Strategy 1: node-gyp rebuild inside node-pty folder
if (!success && fs.existsSync(path.join(ptyPath, 'binding.gyp'))) {
  success = run('node-gyp rebuild', ptyPath);
}

// Strategy 2: npm rebuild from project root
if (!success) {
  const projectRoot = path.join(__dirname, '..');
  success = run('npm rebuild node-pty', projectRoot);
}

// Strategy 3: npx node-gyp rebuild
if (!success) {
  success = run('npx node-gyp rebuild', ptyPath);
}

if (success) {
  console.log('[rebuild-pty] ✅ node-pty rebuilt successfully!');
  process.exit(0);
} else {
  console.error('[rebuild-pty] ❌ All rebuild strategies failed.');
  console.error('[rebuild-pty] Make sure build tools are installed:');
  console.error('   Ubuntu/Debian : sudo apt-get install -y python3 make g++');
  console.error('   Alpine        : apk add python3 make g++');
  console.error('   macOS         : xcode-select --install');
  process.exit(1);
}
