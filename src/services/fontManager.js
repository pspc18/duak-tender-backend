const fs = require('fs');
const path = require('path');
const os = require('os');
const { exec, execFile } = require('child_process');
const { promisify } = require('util');

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

const FONTS_DIR = path.resolve(__dirname, '../../resources/fonts');
let fontsInitialized = false;

const FONT_REGISTRY_MAP = [
  { file: 'Roboto-Regular.ttf', regName: 'Roboto (TrueType)' },
  { file: 'Roboto-Bold.ttf', regName: 'Roboto Bold (TrueType)' },
  { file: 'Roboto-Medium.ttf', regName: 'Roboto Medium (TrueType)' },
  { file: 'Roboto-Italic.ttf', regName: 'Roboto Italic (TrueType)' },
  { file: 'Roboto-BoldItalic.ttf', regName: 'Roboto Bold Italic (TrueType)' },
  { file: 'Roboto-Light.ttf', regName: 'Roboto Light (TrueType)' },
];

/**
 * Ensures Roboto and bundled fonts are installed and available
 * on both Windows (local dev) and Linux (VPS production).
 */
async function ensureFontsInstalled() {
  if (fontsInitialized) return;
  if (!fs.existsSync(FONTS_DIR)) return;

  const fontFiles = fs.readdirSync(FONTS_DIR).filter(f => f.endsWith('.ttf'));
  if (fontFiles.length === 0) return;

  const isWin = process.platform === 'win32';

  try {
    if (isWin) {
      const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
      const winUserFontsDir = path.join(localAppData, 'Microsoft', 'Windows', 'Fonts');
      fs.mkdirSync(winUserFontsDir, { recursive: true });

      for (const item of FONT_REGISTRY_MAP) {
        const srcPath = path.join(FONTS_DIR, item.file);
        if (!fs.existsSync(srcPath)) continue;

        const destPath = path.join(winUserFontsDir, item.file);
        if (!fs.existsSync(destPath)) {
          fs.copyFileSync(srcPath, destPath);
        }

        try {
          await execFileAsync('reg.exe', [
            'add',
            'HKCU\\Software\\Microsoft\\Windows NT\\CurrentVersion\\Fonts',
            '/v',
            item.regName,
            '/t',
            'REG_SZ',
            '/d',
            destPath,
            '/f',
          ]);
        } catch (_) {}
      }
    } else {
      // Linux / VPS environment
      const userFontDir = path.join(os.homedir(), '.local', 'share', 'fonts', 'roboto');
      fs.mkdirSync(userFontDir, { recursive: true });

      let copied = false;
      for (const file of fontFiles) {
        const dest = path.join(userFontDir, file);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(path.join(FONTS_DIR, file), dest);
          copied = true;
        }
      }

      if (copied) {
        try {
          await execAsync(`fc-cache -f "${path.join(os.homedir(), '.local', 'share', 'fonts')}"`, { timeout: 10000 });
        } catch (_) {}
      }
    }
    fontsInitialized = true;
  } catch (err) {
    console.warn('[FontManager] Notice: Auto font check finished with message:', err.message);
  }
}

/**
 * Cleans stale LibreOffice profile lock files to prevent PDF conversion hangs.
 */
function cleanProfileSlot(slotDir) {
  try {
    const lockFiles = ['.lock', 'parentlock'];
    for (const name of lockFiles) {
      const lockPath = path.join(slotDir, name);
      if (fs.existsSync(lockPath)) {
        fs.rmSync(lockPath, { force: true });
      }
    }

    // Also ensure slot user fonts directory has Roboto fonts
    const userFontsDir = path.join(slotDir, 'user', 'fonts');
    if (!fs.existsSync(userFontsDir)) {
      fs.mkdirSync(userFontsDir, { recursive: true });
    }
    if (fs.existsSync(FONTS_DIR)) {
      const fontFiles = fs.readdirSync(FONTS_DIR).filter(f => f.endsWith('.ttf'));
      for (const file of fontFiles) {
        const dest = path.join(userFontsDir, file);
        if (!fs.existsSync(dest)) {
          fs.copyFileSync(path.join(FONTS_DIR, file), dest);
        }
      }
    }
  } catch (_) {}
}

module.exports = {
  FONTS_DIR,
  ensureFontsInstalled,
  cleanProfileSlot,
};
