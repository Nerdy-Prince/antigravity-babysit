import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const UI_DIR = path.resolve(__dirname, '..', 'ui');

export function renderBrandWatermark() {
  const svgFile = path.join(UI_DIR, 'nerdy-prince-mark.svg');
  let badge = `<span class="np-watermark__badge">NP</span>`;
  if (fs.existsSync(svgFile)) {
    const svg = fs.readFileSync(svgFile, 'utf8')
      .replace(/<svg\b/, '<svg class="np-watermark__svg" width="32" height="32"');
    badge = `<span class="np-watermark__badge np-watermark__badge--logo" aria-hidden="true">${svg}</span>`;
  }
  return `${badge}
  <span class="np-watermark__copy">
    <span class="np-watermark__by">Built by <strong>Nerdy Prince</strong></span>
    <span class="np-watermark__links">
      <a href="https://github.com/Nerdy-Prince/antigravity-babysit" target="_blank" rel="noopener noreferrer">GitHub</a>
      <span aria-hidden="true">·</span>
      <a href="https://x.com/Nerdy_Prince1" target="_blank" rel="noopener noreferrer">X / @Nerdy_Prince1</a>
    </span>
  </span>`;
}
