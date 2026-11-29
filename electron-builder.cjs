// Desktop packages for macOS, Windows and Linux, built by .github/workflows/release.yml.
// Unsigned unless CSC_LINK/CSC_KEY_PASSWORD are set. extraMetadata: the packed package.json must not
// carry "type": "module", or Electron parses its CommonJS entry shim as ESM and the app dies at start.
module.exports = {
  appId: 'io.github.fyfar.openosc-panel',
  productName: 'OpenOSC Panel',
  directories: { output: 'release' },
  files: ['dist/**/*', 'electron/**/*', 'package.json', 'LICENSE'],
  extraMetadata: { type: 'commonjs', main: 'electron/main.cjs' },
  mac: { target: [{ target: 'dmg', arch: ['arm64', 'x64'] }, { target: 'zip', arch: ['arm64', 'x64'] }], category: 'public.app-category.developer-tools' },
  win: { target: [{ target: 'nsis', arch: ['x64'] }, { target: 'portable', arch: ['x64'] }] },
  linux: { target: ['AppImage', 'deb'], category: 'Electronics', maintainer: 'Fyfar' },
  nsis: { oneClick: false, allowToChangeInstallationDirectory: true },
  publish: [{ provider: 'github', releaseType: 'release' }],
};
