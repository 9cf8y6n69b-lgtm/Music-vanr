const fs = require('fs');
const { spawnSync } = require('child_process');

function findFfmpeg() {
  const c = [];
  try { c.push(require('ffmpeg-static')); } catch {}
  try { c.push(require('@ffmpeg-installer/ffmpeg').path); } catch {}
  c.push('ffmpeg');
  for (const p of c) {
    if (!p) continue;
    try { try { fs.chmodSync(p, 0o755); } catch {} if (spawnSync(p, ['-version']).status === 0) return p; } catch {}
  }
  return null;
}

module.exports = { findFfmpeg };
