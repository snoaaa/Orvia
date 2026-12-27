// Expo config plugin: allow cleartext (http://) API calls in local/preview Android builds
// while enforcing HTTPS-only traffic in Play Store production builds.
const { AndroidConfig, withAndroidManifest } = require("expo/config-plugins");

function shouldAllowCleartextTraffic() {
  if (process.env.EXPO_PUBLIC_ALLOW_CLEARTEXT === "true") {
    return true;
  }
  if (process.env.EAS_BUILD_PROFILE === "production") {
    return false;
  }
  const apiUrl = (process.env.EXPO_PUBLIC_API_URL || "").trim().toLowerCase();
  return !apiUrl || apiUrl.startsWith("http://");
}

module.exports = function withCleartextHttp(config) {
  return withAndroidManifest(config, (cfg) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults);
    application.$["android:usesCleartextTraffic"] = shouldAllowCleartextTraffic() ? "true" : "false";
    return cfg;
  });
};
