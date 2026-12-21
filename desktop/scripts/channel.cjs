const { brand, internal } = require('../../shared/brand.json');

// Match build.mjs. Switching a test binary to prod never changes its OS identity.
module.exports = ({ platform = process.platform, env = process.env } = {}) => {
  const candidate = env.OPENTV_API_ENV === 'test' || env.OPENTV_UPDATE_CHANNEL === 'test';
  const name = candidate ? brand.candidateDisplayName : brand.displayName;
  const artifact = brand.artifactPrefix + '-${version}-${os}-${arch}';
  return {
    appId: candidate ? internal.candidateAppId : internal.appId,
    // Builds require native media tools. On Windows Electron's toast activator
    // reads the PE ProductName (not app.name) to create or replace <name>.lnk.
    // win.executableName separately pins OpenTV.exe for both channels.
    productName: platform === 'win32' ? name : internal.macBundleBaseName,
    // NSIS uses appInfo.description for both shortcut comments.
    ...(platform === 'win32' && { extraMetadata: { description: name } }),
    copyright: brand.copyright,
    artifactName: artifact + '.${ext}',
    mac: {
      extendInfo: {
        CFBundleDisplayName: brand.displayName,
        NSMicrophoneUsageDescription: brand.displayName + ' uses the microphone to hear your voice commands.',
        NSScreenCaptureUsageDescription: brand.displayName + ' captures your screen to provide real-time visual controls and on-screen guidance.',
      },
    },
    linux: { maintainer: brand.maintainer },
    portable: { artifactName: artifact + '-portable.${ext}' },
    nsis: { artifactName: artifact + '-setup.${ext}', shortcutName: name, uninstallDisplayName: name },
    protocols: [{ name, schemes: candidate ? internal.candidateDeepLinkSchemes : internal.deepLinkSchemes }],
    // A test install must never take over or uninstall the release associations.
    fileAssociations: candidate ? [] : [
      { ext: 'odtv', mimeType: 'application/x-opendesign-tv' },
      { ext: 'opendesign-tv.zip', mimeType: 'application/x-opendesign-tv-zip' },
      { ext: 'opentv.zip', mimeType: 'application/x-opentv-zip' },
    ].map(({ ext, mimeType }) => ({
      ext, mimeType, name: internal.winFileAssocProgIdPrefix + '.' + ext, description: brand.displayName + ' Project', role: 'Editor',
    })),
  };
};
