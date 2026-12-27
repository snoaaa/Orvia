// Expo config plugin: allow cleartext (http://) API calls in Android release builds.
//
// The Orvia API is currently served over plain HTTP on the local network
// (e.g. http://192.168.1.100:8084). Android blocks cleartext traffic by default for apps
// targeting API 28+, which made the signed APK fail every request with a network error
// ("Impossible de contacter le serveur Orvia") while Expo Go (which allows cleartext) worked.
// Setting android:usesCleartextTraffic="true" on <application> restores HTTP access.
const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

module.exports = function withCleartextHttp(config) {
  return withAndroidManifest(config, (cfg) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults);
    application.$["android:usesCleartextTraffic"] = "true";
    return cfg;
  });
};
