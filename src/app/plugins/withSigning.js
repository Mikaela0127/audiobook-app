// Expo config plugin: sign builds with this machine's own debug keystore instead of the
// debug.keystore that ships with the React Native template. The template key is the same
// in every React Native project and is public, so anyone could sign an "update" that
// Android would accept over an installed APK. The per-machine key that Android tooling
// creates at ~/.android/debug.keystore (or $ANDROID_USER_HOME/debug.keystore) is unique
// to the machine. Its passwords are the standard "android", as for any debug keystore.
//
// The build stops if that keystore is missing rather than falling back to the public key.
//
// Release builds for publishing are re-signed afterwards with the owner's release key by
// scripts/build-apk.sh (apksigner, password from the macOS Keychain); Gradle never sees
// that key or its password.
const { withAppBuildGradle } = require('expo/config-plugins');

const MARKER = '// withSigning: storeFile';
const HELPER_START = '// withSigning helper: start';
const HELPER_END = '// withSigning helper: end';
const TEMPLATE_LINE = /storeFile file\('debug\.keystore'\)/;
const RELEASE_USES_DEBUG = /release\s*\{[^}]*signingConfig\s+signingConfigs\.debug/;

const KEYSTORE_GROOVY = `${MARKER}
            storeFile machineDebugKeystore()`;

// Appended at the end of app/build.gradle; Groovy script methods can be called before
// their definition. Regenerated on every prebuild, so edits here always reach android/.
const HELPER_GROOVY = `${HELPER_START}
def machineDebugKeystore() {
    def home = System.getenv('ANDROID_USER_HOME') ?: "\${System.getProperty('user.home')}/.android"
    def keystore = new File(home, 'debug.keystore')
    if (!keystore.exists()) {
        throw new GradleException("No debug keystore at \${keystore}. Build any app once with Android Studio, " +
            "or create one: mkdir -p \\"\${home}\\" && keytool -genkeypair -keystore \\"\${keystore}\\" " +
            "-storepass android -alias androiddebugkey -keypass android -keyalg RSA -keysize 2048 " +
            "-validity 10950 -dname 'CN=Android Debug,O=Android,C=US'")
    }
    return keystore
}
${HELPER_END}`;

function withSigning(config) {
  return withAppBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== 'groovy') {
      throw new Error('withSigning: expected a Groovy app/build.gradle');
    }
    let gradle = cfg.modResults.contents;
    if (!gradle.includes(MARKER)) {
      if (!TEMPLATE_LINE.test(gradle)) {
        throw new Error("withSigning: could not find storeFile file('debug.keystore') in app/build.gradle");
      }
      gradle = gradle.replace(TEMPLATE_LINE, KEYSTORE_GROOVY);
    } else if (!gradle.includes(KEYSTORE_GROOVY)) {
      throw new Error('withSigning: app/build.gradle has an outdated storeFile line; run a clean prebuild');
    }
    if (!RELEASE_USES_DEBUG.test(gradle)) {
      throw new Error('withSigning: release builds no longer use signingConfigs.debug; update this plugin');
    }
    // Replace a helper left by an earlier prebuild (--no-clean keeps the file), touching only
    // the lines between its markers, so lines other plugins append later survive.
    const start = gradle.indexOf(HELPER_START);
    const end = gradle.indexOf(HELPER_END);
    if (start !== -1 && end > start) {
      gradle = gradle.slice(0, start) + HELPER_GROOVY + gradle.slice(end + HELPER_END.length);
    } else if (start === -1 && end === -1) {
      gradle = `${gradle.trimEnd()}\n\n${HELPER_GROOVY}\n`;
    } else {
      throw new Error('withSigning: broken helper markers in app/build.gradle; run a clean prebuild');
    }
    cfg.modResults.contents = gradle;
    return cfg;
  });
}

module.exports = withSigning;
