// Expo config plugin, Android only: what the system draws for the app has the app's colours.
// Expo writes one set of colours, for light only, so a phone in dark mode started the app
// with a white screen, and the buttons of the system's dialogs were the template's teal.
//
// The values are those of src/tokens.ts (a test keeps them in step).
const {
  AndroidConfig,
  withAndroidColors,
  withAndroidColorsNight,
  withAndroidStyles,
  withMainActivity,
} = require('expo/config-plugins');

const COLOURS = {
  light: { activityBackground: '#f7f6fa', colorPrimary: '#6a4cab', colorAccent: '#6a4cab' },
  dark: { activityBackground: '#15131c', colorPrimary: '#b9a2ef', colorAccent: '#b9a2ef' },
};

const assign = (colours) => (config) => {
  for (const [name, value] of Object.entries(colours)) {
    config.modResults = AndroidConfig.Colors.assignColorValue(config.modResults, { name, value });
  }
  return config;
};

// React Native colours the system's three buttons once, when the window opens; when the phone
// goes dark or light while the app runs, the window stays and they kept the old colours.
const MARKER = '// audiobook-app: the three buttons (plugins/withLook.js)';
const OPENING = 'class MainActivity : ReactActivity() {\n';
const BUTTONS = `  ${MARKER}
  override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
    super.onConfigurationChanged(newConfig)
    val night = resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK
    val dark = night == android.content.res.Configuration.UI_MODE_NIGHT_YES
    androidx.core.view.WindowCompat.getInsetsController(window, window.decorView).isAppearanceLightNavigationBars = !dark
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
      // Before Android 10 the bar is the app's to colour: the two colours React Native opens it with.
      @Suppress("DEPRECATION")
      window.navigationBarColor = if (dark) 0x801B1B1B.toInt() else 0xE6FFFFFF.toInt()
    }
  }

`;

function withButtons(source) {
  if (source.includes(MARKER)) return source;
  if (!source.includes(OPENING) || source.includes('onConfigurationChanged')) {
    throw new Error('withLook: MainActivity.kt is not as expected; check plugins/withLook.js');
  }
  return source.replace(OPENING, () => OPENING + BUTTONS);
}

module.exports = function withLook(config) {
  config = withAndroidColors(config, assign(COLOURS.light));
  config = withAndroidColorsNight(config, assign(COLOURS.dark));
  config = withMainActivity(config, (config) => {
    config.modResults.contents = withButtons(config.modResults.contents);
    return config;
  });
  return withAndroidStyles(config, (config) => {
    const set = (parent, name, value) => {
      config.modResults = AndroidConfig.Styles.assignStylesValue(config.modResults, { add: true, parent, name, value });
    };
    set({ name: 'AppTheme' }, 'colorAccent', '@color/colorAccent');
    // The screen shown while the app starts: Android 12 and later draw it from its own value.
    const start = { name: 'Theme.App.SplashScreen' };
    set(start, 'android:windowBackground', '@color/activityBackground');
    set(start, 'android:windowSplashScreenBackground', '@color/activityBackground');
    return config;
  });
};
module.exports.COLOURS = COLOURS;
