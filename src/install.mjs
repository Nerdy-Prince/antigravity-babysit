import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getHomeDir, ensureDir } from './config.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PROJECT_ROOT = path.resolve(__dirname, '..');

function copyDirRecursive(src, dest) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(s, d);
    } else if (entry.isFile()) {
      fs.copyFileSync(s, d);
    }
  }
}

function removeDirRecursive(dir) {
  if (fs.existsSync(dir)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function installPlugin(overrideConfigDir = null) {
  const configDir = overrideConfigDir || path.join(getHomeDir(), '.gemini', 'config');
  const pluginsDir = path.join(configDir, 'plugins');
  const target = path.join(pluginsDir, 'antigravity-babysit');
  ensureDir(target);

  // Copy plugin metadata
  fs.copyFileSync(path.join(PROJECT_ROOT, 'plugin', 'plugin.json'), path.join(target, 'plugin.json'));

  // Copy assets (Nerdy Prince mark/logo for plugin list and in-app UI)
  const assetsDir = path.join(target, 'assets');
  ensureDir(assetsDir);
  fs.copyFileSync(
    path.join(PROJECT_ROOT, 'ui', 'nerdy-prince-mark.svg'),
    path.join(assetsDir, 'logo.svg')
  );

  // Copy skills (babysit + queue)
  for (const skillName of ['babysit', 'queue']) {
    const skillSrc = path.join(PROJECT_ROOT, 'plugin', 'skills', skillName, 'SKILL.md');
    if (fs.existsSync(skillSrc)) {
      const skillDir = path.join(target, 'skills', skillName);
      ensureDir(skillDir);
      fs.copyFileSync(skillSrc, path.join(skillDir, 'SKILL.md'));
    }
  }

  // Copy hooks folder into plugin so hooks.json can reference it cleanly
  const pluginHooksDir = path.join(target, 'hooks');
  ensureDir(pluginHooksDir);
  fs.copyFileSync(path.join(PROJECT_ROOT, 'hooks', 'bridge.mjs'), path.join(pluginHooksDir, 'bridge.mjs'));

  const hooksJson = {
    'babysit-stop-bridge': {
      Stop: [
        {
          type: 'command',
          command: 'node "$PLUGIN_ROOT/hooks/bridge.mjs" hook',
          timeout: 5,
        },
      ],
      PostInvocation: [
        {
          type: 'command',
          command: 'node "$PLUGIN_ROOT/hooks/bridge.mjs" hook',
          timeout: 5,
        },
      ],
    },
  };
  fs.writeFileSync(path.join(target, 'hooks.json'), JSON.stringify(hooksJson, null, 2) + '\n');

  // Remove legacy sidecar panel if upgrading from earlier version (avoids duplicate Babysit entry in app)
  const legacySidecars = path.join(target, 'sidecars');
  if (fs.existsSync(legacySidecars)) {
    removeDirRecursive(legacySidecars);
  }

  // Copy unified MCP App server + panel.html + mcp_config.json (single in-app Babysit entry)
  const mcpSrc = path.join(PROJECT_ROOT, 'plugin', 'mcp');
  const mcpDest = path.join(target, 'mcp');
  if (fs.existsSync(mcpSrc)) {
    copyDirRecursive(mcpSrc, mcpDest);
  }
  const mcpConfigSrc = path.join(PROJECT_ROOT, 'plugin', 'mcp_config.json');
  if (fs.existsSync(mcpConfigSrc)) {
    fs.copyFileSync(mcpConfigSrc, path.join(target, 'mcp_config.json'));
  }

  return { target, configDir };
}

export function installSystemdService({ yes = false, execBin = null } = {}) {
  const binPath = execBin || path.join(PROJECT_ROOT, 'bin', 'agy-babysit.mjs');
  const unitDir = path.join(getHomeDir(), '.config', 'systemd', 'user');
  const unitPath = path.join(unitDir, 'agy-babysit.service');
  const template = fs.readFileSync(path.join(PROJECT_ROOT, 'scripts', 'agy-babysit.service'), 'utf8');
  const content = template.replace('__BIN__', () => `"${binPath}"`);
  ensureDir(unitDir);

  if (!yes) {
    return {
      installed: false,
      unitPath,
      message: `Dry run: would write ${unitPath}\nRun with --yes to install and enable.`,
    };
  }

  fs.writeFileSync(unitPath, content);
  return {
    installed: true,
    unitPath,
    message: `Installed ${unitPath}\nRun:\n  systemctl --user daemon-reload && systemctl --user enable --now agy-babysit.service`,
  };
}
