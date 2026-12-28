// Expo config plugin: resolve expo-blur's Dimezis BlurView dependency from JitPack first.
//
// Maven Central intermittently answers HTTP 429 (Too Many Requests) for
// com.github.Dimezis:BlurView:version-3.1.0. Gradle aborts the whole build on that error
// instead of falling through to the JitPack repository (which the template declares last),
// so the EAS build fails with "EAS_BUILD_UNKNOWN_GRADLE_ERROR".
//
// This prepends a JitPack repository scoped to the Dimezis group in the generated
// android/build.gradle, so that dependency is always fetched from JitPack.
const { withProjectBuildGradle } = require("expo/config-plugins");

const GROUP = "com.github.Dimezis";

const JITPACK_REPO = [
  "    maven {",
  "      url 'https://www.jitpack.io'",
  `      content { includeGroup '${GROUP}' }`,
  "    }",
  "",
].join("\n");

module.exports = function withJitpackBlurView(config) {
  return withProjectBuildGradle(config, (cfg) => {
    if (cfg.modResults.language !== "groovy") return cfg;
    const contents = cfg.modResults.contents;
    if (contents.includes(GROUP)) return cfg;

    const match = contents.match(/allprojects\s*\{\s*repositories\s*\{\r?\n/);
    if (!match) {
      throw new Error(
        "with-jitpack-blurview: 'allprojects { repositories {' not found in android/build.gradle",
      );
    }
    const insertAt = match.index + match[0].length;
    cfg.modResults.contents =
      contents.slice(0, insertAt) + `${JITPACK_REPO}\n` + contents.slice(insertAt);
    return cfg;
  });
};
