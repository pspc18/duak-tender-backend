#!/usr/bin/env node
const path = require('path');
const fs = require('fs');
const { ensureFontsInstalled, FONTS_DIR } = require('../src/services/fontManager');

async function main() {
  console.log('==============================================');
  console.log('DUAK Backend - Roboto Font Setup');
  console.log('==============================================');
  console.log('Operating System:', process.platform);
  console.log('Bundled Fonts Directory:', FONTS_DIR);

  if (!fs.existsSync(FONTS_DIR)) {
    console.error('Error: resources/fonts directory does not exist!');
    process.exit(1);
  }

  const files = fs.readdirSync(FONTS_DIR).filter(f => f.endsWith('.ttf'));
  console.log('Available Font Files:', files);

  try {
    await ensureFontsInstalled();
    console.log('✅ Roboto fonts successfully installed and registered for this system!');
  } catch (err) {
    console.error('❌ Failed to install fonts:', err);
    process.exit(1);
  }
}

main();
