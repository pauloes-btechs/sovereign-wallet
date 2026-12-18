// @vitest-environment node
/**
 * Native autolinking guard. The Android build (RNGP `generateAutolinkingPackageList`)
 * and the iOS Podfile (`use_native_modules!`) both read `react-native config`.
 * When react-native and @react-native-community/cli drift apart (react-native
 * 0.89 stopped shipping the react-native.config.js that registered the iOS and
 * Android platforms; CLI 21 registers them itself), that output loses its
 * `platforms` and `project` sections and both native builds fail far from the
 * cause. This catches the mismatch in the unit tests instead.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(appRoot, 'package.json'));

interface CliPackage {
  bin: Record<string, string>;
}

interface RnConfig {
  platforms: Record<string, unknown>;
  project: {
    android?: { packageName?: string };
    ios?: { xcodeProject?: { name?: string } | null };
  };
  dependencies: Record<string, unknown>;
}

function readRnConfig(): RnConfig {
  const pkgPath = require.resolve('@react-native-community/cli/package.json');
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as CliPackage;
  const bin = Object.values(pkg.bin)[0];
  if (bin === undefined) throw new Error('@react-native-community/cli declares no bin');
  const out = execFileSync(process.execPath, [join(dirname(pkgPath), bin), 'config'], {
    cwd: appRoot,
    encoding: 'utf8',
  });
  return JSON.parse(out) as RnConfig;
}

describe('react-native config (native autolinking input)', () => {
  it('registers both platforms and resolves the app and its native modules', () => {
    const config = readRnConfig();
    expect(Object.keys(config.platforms).sort()).toEqual(['android', 'ios']);
    expect(config.project.android?.packageName).toBe('com.sovereignwallet');
    expect(config.project.ios?.xcodeProject?.name).toBe('SovereignWallet.xcodeproj');
    expect(Object.keys(config.dependencies)).toContain('react-native-keychain');
  }, 60_000);
});
