/**
 * Generates a plain-text Sync Diagnostics report compatible with Mihon Sync's
 * diagnostic output so users can inspect or share troubleshooting state in 1 tap.
 */
export function formatSyncDiagnostics(info = {}) {
  const lines = [
    "Komikumo Diagnostics",
    `App version: ${info.appVersion || "web"} (${info.platform || "web"}${info.flavor ? `/${info.flavor}` : ""})`,
    `Core engine: ${info.coreVersion || "unknown"}`,
    `Profile: ${info.profileName || "Default"} (${info.profileId || "default"}${info.isStealth ? ", stealth" : ""})`,
    `Backend: ${String(info.backend || "none").toUpperCase()}`,
    `Account: ${info.accountEmail || "not signed in"}`,
    `Device: ${info.deviceId || "unknown"}`,
    `Prefix / Endpoint: ${info.endpoint || "not configured"}`,
    `Auto sync: ${info.autoSyncEnabled ? "true" : "false"} (phase: ${info.syncPhase || "idle"})`,
    `Local headSeq: ${Number(info.headSeq) || 0}`,
    `Library: ${Number(info.libraryCount) || 0} works, ${Number(info.progressCount) || 0} chapters, ${Number(info.categoriesCount) || 0} categories, ${Number(info.tracksCount) || 0} trackers`,
    `Sources: ${Number(info.installedPluginsCount) || 0} portable plugins, ${Number(info.pluginReposCount) || 0} repos${info.apkModeEnabled ? `, ${Number(info.apkSourcesCount) || 0} APK sources` : ""}`,
    `Offline storage: ${Number(info.offlineChaptersCount) || 0} CBZ chapters, ${Number(info.autoBackupsCount) || 0} auto-backups`,
    `Incognito mode: ${info.incognitoMode ? "ON" : "off"}`,
    `Last sync (epoch ms): ${Number(info.lastSyncMs) || 0}${info.lastSyncMs ? ` (${new Date(info.lastSyncMs).toISOString()})` : ""}`,
    `Peers: ${Array.isArray(info.peers) && info.peers.length ? info.peers.join(", ") : "none"}`,
    `Last error: ${info.lastError || "none"}`,
  ];
  return lines.join("\n");
}
