// Expo config plugin (#286): keep the offline SQLite cache out of Android backups and device transfers.
// - android:allowBackup="false" and android:fullBackupContent="false" turn auto/cloud backup off.
// - android:dataExtractionRules (Android 12+) additionally excludes the database domain and the offline/
//   folder of downloaded documents (#287, app files directory) from cloud backup and device-to-device
//   transfer, in case allowBackup is ever re-enabled.
// Applied at prebuild time, so it needs a new native build (EAS build / expo prebuild), not a JS reload.
const fs = require("fs");
const path = require("path");
const { AndroidConfig, withAndroidManifest, withDangerousMod } = require("expo/config-plugins");

const RULES_NAME = "orvia_data_extraction_rules";

const RULES_XML = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
    <exclude domain="database" path="." />
    <exclude domain="file" path="offline" />
  </cloud-backup>
  <device-transfer>
    <exclude domain="database" path="." />
    <exclude domain="file" path="offline" />
  </device-transfer>
</data-extraction-rules>
`;

module.exports = function withNoBackup(config) {
  config = withAndroidManifest(config, (cfg) => {
    const application = AndroidConfig.Manifest.getMainApplicationOrThrow(cfg.modResults);
    application.$["android:allowBackup"] = "false";
    application.$["android:fullBackupContent"] = "false";
    application.$["android:dataExtractionRules"] = `@xml/${RULES_NAME}`;
    return cfg;
  });

  return withDangerousMod(config, [
    "android",
    async (cfg) => {
      const xmlDir = path.join(cfg.modRequest.platformProjectRoot, "app", "src", "main", "res", "xml");
      fs.mkdirSync(xmlDir, { recursive: true });
      fs.writeFileSync(path.join(xmlDir, `${RULES_NAME}.xml`), RULES_XML);
      return cfg;
    },
  ]);
};
