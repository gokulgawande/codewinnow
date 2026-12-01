import { spawnSync } from 'child_process';

/**
 * Copy text to system clipboard across macOS, Windows, and Linux
 * using native platform clipboard utilities (pbcopy, clip, wl-copy, xclip, xsel).
 * 
 * Returns true if copying succeeded, false otherwise.
 */
export function copyToClipboard(text: string): boolean {
  const platform = process.platform;

  try {
    if (platform === 'darwin') {
      const result = spawnSync('pbcopy', [], { input: text, encoding: 'utf-8' });
      return result.status === 0;
    }

    if (platform === 'win32') {
      const result = spawnSync('clip', [], { input: text, encoding: 'utf-8' });
      return result.status === 0;
    }

    // Linux / BSD: Try available tools in order of preference
    const linuxTools: { cmd: string; args: string[] }[] = [
      { cmd: 'wl-copy', args: [] },
      { cmd: 'xclip', args: ['-selection', 'clipboard'] },
      { cmd: 'xsel', args: ['-b', '-i'] },
    ];

    for (const tool of linuxTools) {
      try {
        const result = spawnSync(tool.cmd, tool.args, { input: text, encoding: 'utf-8' });
        if (result.status === 0) {
          return true;
        }
      } catch {
        // Try next tool
      }
    }
  } catch {
    return false;
  }

  return false;
}
