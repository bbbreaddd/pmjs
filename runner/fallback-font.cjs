'use strict';

const fs = require('node:fs');
const path = require('node:path');

let cachedFallbackText = null;

function loadFallbackText() {
  if (cachedFallbackText) return cachedFallbackText;
  const root = fs.existsSync(path.join(__dirname, 'js')) ? __dirname : path.resolve(__dirname, '..');
  const source = fs.readFileSync(path.join(root, 'js/pmjs-web/fallback-font.js'), 'utf8');
  const scope = { PMJS: {} };
  const loader = new Function('globalThis', 'PMJS', source + '\nreturn PMJS.web.fallbackText;');
  cachedFallbackText = loader(scope, scope.PMJS);
  return cachedFallbackText;
}

module.exports = { loadFallbackText };
