import os from 'node:os';
import path from 'node:path';
import { APP_SLUG } from './constants.js';

export interface ResolveDataDirOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  appName?: string;
}

export function expandHomePath(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir(),
): string {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  if (targetPath === '~') {
    return homeDir;
  }
  if (targetPath.startsWith('~/') || (platform === 'win32' && targetPath.startsWith('~\\'))) {
    return pathImpl.join(homeDir, targetPath.slice(2));
  }
  return targetPath;
}

export function resolveDefaultDataDir(options: ResolveDataDirOptions = {}): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();
  const appName = options.appName ?? APP_SLUG;

  if (platform === 'win32') {
    const appData = env['APPDATA']?.trim();
    if (appData && appData.length > 0 && path.win32.isAbsolute(appData)) {
      return path.win32.join(appData, appName);
    }
    return path.win32.join(homeDir, 'AppData', 'Roaming', appName);
  }

  if (platform === 'darwin') {
    return path.posix.join(homeDir, 'Library', 'Application Support', appName);
  }

  const xdgDataHome = env['XDG_DATA_HOME']?.trim();
  if (xdgDataHome && xdgDataHome.length > 0 && path.posix.isAbsolute(xdgDataHome)) {
    return path.posix.join(xdgDataHome, appName);
  }
  return path.posix.join(homeDir, '.local', 'share', appName);
}
