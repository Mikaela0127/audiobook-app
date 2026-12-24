// Expo config plugin, iOS only: chapters open with exact timing, so that after a jump the
// voice is where the player says it is. The laptop's MP3s have a variable bitrate; without
// AVURLAssetPreferPreciseDurationAndTimingKey iOS estimates the place of a jump and was up
// to 2.4 s off in an 18-minute chapter, and expo-audio has no option for it.
//
// It adds that option to expo-audio's Swift source in node_modules at each prebuild, so it
// is there again after the packages are installed anew; Android's code is not touched. When
// expo-audio no longer looks as expected, the build stops here instead of going on without
// the option. build-ios.sh then checks that the option is in the app that was built.
//
// The price: a jump far ahead in a streamed chapter waits until the audio up to there has
// arrived.
const fs = require('fs');
const path = require('path');

const FILE = 'ios/AudioUtils.swift';
const KEY = 'AVURLAssetPreferPreciseDurationAndTimingKey';
const MARKER = '// audiobook-app: exact timing (plugins/withPreciseSeeking.js)';
const DECLARED = '    var options: [String: Any]?\n';
const OPENED = '    let asset = AVURLAsset(url: finalUrl, options: options)\n';
const EXACT = `    ${MARKER}
    options = (options ?? [:]).merging([${KEY}: true]) { $1 }
`;

const count = (text, part) => text.split(part).length - 1;

/** The source with the option added; unchanged when it has it already. Throws when it is not as expected. */
function withExactTiming(source) {
  if (source.includes(MARKER)) {
    if (count(source, EXACT + OPENED) !== 1) {
      throw new Error(`withPreciseSeeking: an older change is in expo-audio's ${FILE}; reinstall the packages and build again`);
    }
    return source;
  }
  if (source.includes(KEY)) {
    throw new Error(`withPreciseSeeking: expo-audio now sets ${KEY} itself; check it and remove this plugin`);
  }
  const declared = source.indexOf(DECLARED);
  const opened = source.indexOf(OPENED);
  if (count(source, 'AVURLAsset(') !== 1 || count(source, OPENED) !== 1 || declared < 0 || declared > opened) {
    throw new Error(`withPreciseSeeking: expo-audio's ${FILE} has changed; update this plugin`);
  }
  return source.slice(0, opened) + EXACT + source.slice(opened);
}

function withPreciseSeeking(config) {
  const { withDangerousMod } = require('expo/config-plugins');
  return withDangerousMod(config, [
    'ios',
    (cfg) => {
      const library = path.dirname(
        require.resolve('expo-audio/package.json', { paths: [cfg.modRequest.projectRoot] }),
      );
      const file = path.join(library, FILE);
      const source = fs.readFileSync(file, 'utf8');
      const exact = withExactTiming(source);
      if (exact !== source) fs.writeFileSync(file, exact);
      return cfg;
    },
  ]);
}

module.exports = withPreciseSeeking;
module.exports.withExactTiming = withExactTiming;
