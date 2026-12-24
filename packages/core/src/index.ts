export const VERSION = "0.4.7";

export { classifyBrew, classifyStore, classifyWindows, filtersSchemaVersion } from "./filters.ts";
export type { Verdict, WindowsItem } from "./filters.ts";

export { formatError, loadManifest, MAX_EXTENDS_DEPTH, parseManifest, SCHEMA_VERSION } from "./manifest.ts";
export type { Manifest, ManifestError, ManifestReader, PackageSpec, ParseResult, ResolvedManifest } from "./manifest.ts";

export { classifyHttpError, createRealSys, detectPlatform, parseRegQueryOutput, READ_USER_ENV_PS, WRITE_USER_ENV_PS, READ_FULL_PATH_PS, mergePathEntries } from "./sys.ts";
export type { ExecOptions, ExecResult, HttpErrorKind, HttpOptions, HttpResponse, Platform, RegistryValue, Sys, UserEnvKind, UserEnvValue } from "./sys.ts";

export { createFakeSys } from "./fake-sys.ts";
export type { CommandHandler, ExecCall, FakeSys, FakeSysOptions, HttpCall, HttpHandler } from "./fake-sys.ts";

export {
  checkGitHub,
  DEFAULT_CHECK_TIMEOUT_MS,
  detectProxy,
  formatGitHubCheckResult,
  maskProxyCredentials,
  GHCR_ENDPOINT,
  GITHUB_ENDPOINTS,
  parseWindowsProxyServer,
  WINDOWS_INTERNET_SETTINGS_KEY,
} from "./network.ts";
export type {
  EndpointCheckResult,
  EndpointSpec,
  GitHubCheckOptions,
  GitHubCheckResult,
  ProxyInfo,
  ProxySource,
} from "./network.ts";

export { addInstalled, addReminded, readLastAction, saveLastAction, type SyncAction, readInitDraft, readInstallDir, readInitChoices, readInstalled, readKitFileDir, readLastManifest, readSyncedSettings, readNewVault, readReminded, addSyncedSettings, forgetSyncedApps, settingsSyncedWith, readLastFileId, readSyncedKit, saveSyncedKit, type SyncedKit, readUpdateCheck, readVaultChoices, readVaultHistory, removeInstalled, saveInitDraft, saveInitChoices, saveInstallDir, saveKitFileDir, saveLastManifest, saveSyncedSettings, saveNewVault, saveUpdateCheck, saveVaultChoices, saveVaultsSeen } from "./state.ts";
export type { InitDraft } from "./state.ts";
export type { InstalledKind, InstalledRecord, UpdateCheck } from "./state.ts";
export { ADDED, GONE, defaultsOff, depNames, failedKey, formatOff, formatReview, reviewNotes, reviewPrompt, reviewRows, parseNumbers, parseReviewAnswer, reviewNames, withoutSteps } from "./review.ts";
export type { OffStep, ReviewAnswer, ReviewNote, ReviewRow } from "./review.ts";
export { createProgressParser, InstallProgress } from "./progress.ts";
export type { ProgressOutput, ProgressSink } from "./progress.ts";
export { describeResetPick, executeReset, formatResetPlan, formatResetResult, inResetOrder, planReset, resetChoices } from "./reset.ts";
export type { ResetChoice, ResetItem, ResetResult } from "./reset.ts";
export { proxyEnvFor } from "./network.ts";

export { createManifestReader, DEFAULT_GITHUB_MANIFEST_PATH, isGitHubRef, parseGitHubRef, suggestGitHubRef } from "./manifest-reader.ts";
export type { CreateManifestReaderOptions, GitHubManifestRef } from "./manifest-reader.ts";

export { parseBrewInstalled, parseMiseList, parseWingetExport, rescanMise, addStoreApps, scanFor, scanMachine } from "./scan.ts";
export type { InstalledMiseEntry, MachineState, WingetPackage } from "./scan.ts";
export { cached, cachedExec, clearScanCache, startScanCache } from "./scan-cache.ts";
export { isSameApp, scanApps } from "./scan-apps.ts";
export type { AppScan, AppSource, ScannedApp } from "./scan-apps.ts";
export { detectJavaVendor, scanRuntimes } from "./scan-runtimes.ts";
export type { RuntimeScan, ScannedRuntime, ScannedTool } from "./scan-runtimes.ts";
export { findInstalledStoreIds, listStorePackages, lookupStorePackages, parseStoreProducts } from "./store.ts";
export type { InstalledStorePackages, StoreLookup, StorePackage, StoreProduct } from "./store.ts";

export { planApply, versionMatches } from "./apply.ts";
export type {
  ApplyPlan,
  PackagePlanItem,
  PackagePlanStatus,
  RuntimePlanItem,
  ToolPlanItem,
  VersionPlanStatus,
} from "./apply.ts";

export {
  actualVersionMatches,
  checkMachine,
  classifyExecutableOrigin,
  checkDetails,
  displayNames,
  inactiveNames,
  isConfirmed,
  formatCheckReport,
  onlySelected,
  blockedNames,
  formatShadowedVersions,
  unconfirmedNames,
  usableVersions,
  parseJavaVersion,
  parseZuluBuildVersion,
} from "./check.ts";
export type {
  CheckDetails,
  CheckFailure,
  CheckReport,
  CommandProbeSpec,
  ExecutableOrigin,
  OriginKind,
  RuntimeCheckItem,
  ToolCheckItem,
} from "./check.ts";

export {
  appendWindowsPath,
  detectDepsState,
  executeDepsPlan,
  formatDepsProblems,
  countInstallActions,
  expandWindowsEnv,
  pathContainsDir,
  planDeps,
  resolveMiseShimsDir,
  WINDOWS_USER_ENV_KEY,
} from "./deps.ts";
export type {
  DepsAction,
  DepsActionKind,
  DepsExecutionResult,
  DepsPlan,
  DepsRequirements,
  DepsState,
  DepsStepResult,
  ExecuteDepsOptions,
} from "./deps.ts";

export {
  executeInstallPlan,
  formatInstallSummary,
  installedRecords,
  listInstallSteps,
  miseGlobalConfigPath,
  stepLabel,
  withInstalledPackages,
} from "./install.ts";
export { isGhLoggedIn, listGhAccounts, switchGhAccount } from "./gh-accounts.ts";
export { saveInstallLog } from "./install-log.ts";
export type { ExecuteInstallOptions, InstallResult, InstallStep, InstallStepKind, InstallStepResult } from "./install.ts";

export {
  compareVersions,
  DEFAULT_DOWNLOAD_BASE,
  findSha256,
  formatSelfUpdateResult,
  INSTALL_COMMAND,
  locateInstall,
  findNewVersion, selfUpdate,
  sha256,
} from "./self-update.ts";
export type { SelfUpdateOptions, SelfUpdateResult } from "./self-update.ts";

export { formatManifest } from "./manifest-writer.ts";
export type { ManifestContent } from "./manifest-writer.ts";
export { createKitRepo, currentAccount, DEFAULT_KIT_REPO_NAME, findKitRepos, inspectRepo, readSettingsFile, saveKitFiles } from "./kit-repo.ts";
export type { GitHubAccount, KitFile, KitRepo, KitRepoFailure, KitRepoFailureReason, KitRepoOptions, KitRepoResult, RepoInspection } from "./kit-repo.ts";
export { appName, sameAppIds, categoryOf, findApp, packageKeyFor } from "./apps.ts";
export type { AppCategory, AppInfo } from "./apps.ts";
export { composeManifest, describeApp, withoutCurrent } from "./compose.ts";
export { parseJsonc, pickKeys, baseName, fontsIn, isBlank, listVaults, readVault, scanSettings, settingsRules } from "./settings.ts";
export type { AppSettings, SettingsFile, SettingsRules, SettingsScan, VaultHistory, VaultSettings } from "./settings.ts";
export { uninstallKp, type UninstallResult } from "./uninstall.ts";
export { closeApp } from "./app-process.ts";
export { parseIni, removeIni, setIni } from "./ini.ts";
export { applyRestore, hasLocalSettings, hasNoPlace, planRestore, runningApps } from "./settings-restore.ts";
export type { RestoreChange, RestorePlan, RestoreResult, RestoreSkip } from "./settings-restore.ts";
export { changedItems, mergeManifests, mergeSettings, ownershipOf, ownItems, sameMajor, removeFromManifest, removeFromSettings, settingsLabel } from "./merge-kit.ts";
export type { ChangedItem, DeletedItem, KitChanges, KitContent, KitItem, SettingsChanges, SettingsConflict } from "./merge-kit.ts";
export { resolvePath } from "./common.ts";
export { addVersion, bundlePlace, cloudFolder, compareBundle, downloadsDir, findDownloadedKits, findKitFiles, formatBundle, isKitBackupPath, kitFilePath, knownVersions, parseBundle, pickKitFile, readBundle, replaceKitFile, tidyKitBackups, writeKitFile } from "./kit-file.ts";
export type { FoundKit, KitBundle, KitVersion } from "./kit-file.ts";
export { documentsDir, newVaultPath } from "./new-vault.ts";
export { pickFolder } from "./pick-folder.ts";
export { appsRoot, checkDrive, devRoot, listDrives, parseInstallDir, systemDrive } from "./drives.ts";
export type { Drive } from "./drives.ts";
export { findMissingFonts, listFonts } from "./fonts.ts";
export type { MissingFont } from "./fonts.ts";
export { formatSettings, formatStored, parseSettings, SETTINGS_FILE } from "./settings-file.ts";
export type { StoredAppSettings } from "./settings-file.ts";
