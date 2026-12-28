const { withAppBuildGradle } = require("@expo/config-plugins");

const RELEASE_SIGNING_CONFIG = `        release {
            def props = new Properties()
            def localProps = new File(projectDir.parentFile.parentFile, "keystore.properties")
            if (localProps.exists()) {
                localProps.withInputStream { props.load(it) }
            }
            def storePath = System.getenv("ORVIA_UPLOAD_STORE_FILE") ?: props.getProperty("storeFile")
            def resolvedStore = storePath
                ? (new File(storePath).isAbsolute() ? new File(storePath) : new File(projectDir.parentFile.parentFile, storePath))
                : null
            if (resolvedStore?.exists()) {
                storeFile resolvedStore
                storePassword System.getenv("ORVIA_UPLOAD_STORE_PASSWORD") ?: props.getProperty("storePassword")
                keyAlias System.getenv("ORVIA_UPLOAD_KEY_ALIAS") ?: props.getProperty("keyAlias")
                keyPassword System.getenv("ORVIA_UPLOAD_KEY_PASSWORD") ?: props.getProperty("keyPassword")
            }
        }`;

const RELEASE_SIGNING_ASSIGNMENT = `            if (signingConfigs.release.storeFile != null) {
                signingConfig signingConfigs.release
            } else if (System.getenv("EAS_BUILD") == "true" || !gradle.startParameter.taskNames.any { it.toLowerCase().contains("release") }) {
                signingConfig signingConfigs.debug
            } else {
                throw new GradleException("Missing Play upload keystore: configure mobile/keystore.properties and mobile/orvia-upload.jks (or ORVIA_UPLOAD_* env vars) before building a release.")
            }`;

/**
 * Config plugin that wires Play upload release signing from gitignored
 * `mobile/keystore.properties` (or `ORVIA_UPLOAD_*` environment variables)
 * so release `.aab` builds never fall back to `debug.keystore`.
 */
module.exports = function withReleaseSigning(config) {
  return withAppBuildGradle(config, (config) => {
    let contents = config.modResults.contents;

    if (!contents.includes("keystore.properties")) {
      contents = contents.replace(
        /(signingConfigs\s*\{\s*\r?\n\s*debug\s*\{[\s\S]*?\r?\n\s*\})/,
        `$1\n${RELEASE_SIGNING_CONFIG}`,
      );
    }

    contents = contents.replace(
      /(buildTypes\s*\{[\s\S]*?release\s*\{[\s\S]*?)signingConfig signingConfigs\.debug/,
      `$1${RELEASE_SIGNING_ASSIGNMENT}`,
    );

    config.modResults.contents = contents;
    return config;
  });
};
