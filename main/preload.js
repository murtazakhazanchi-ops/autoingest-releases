// @ts-nocheck
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

// Patch 50: centralized listener tracking for clean teardown on reload
const _renderListeners = new Map();

function _register(channel, wrapped) {
  if (!_renderListeners.has(channel)) _renderListeners.set(channel, new Set());
  _renderListeners.get(channel).add(wrapped);
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
    _renderListeners.get(channel)?.delete(wrapped);
  };
}

window.addEventListener('beforeunload', () => {
  for (const [channel, listeners] of _renderListeners) {
    for (const l of listeners) ipcRenderer.removeListener(channel, l);
  }
  _renderListeners.clear();
});

// ── Generic low-level bridge (backwards compatibility) ────────────────────────
contextBridge.exposeInMainWorld('electronAPI', {
  sendMessage: (channel, data) => ipcRenderer.send(channel, data),
  invoke:      (channel, data) => ipcRenderer.invoke(channel, data),
  onMessage:   (channel, cb)   => ipcRenderer.on(channel, (_e, ...a) => cb(...a))
});

// ── Forward renderer-side errors to main process for crash reporting ──────────
// These listeners run in the preload context (full Node access) and relay
// window-level JS errors and unhandled rejections to crashReporter.js via IPC.
// Throttled to max 1 IPC send per event type per 5 seconds to reduce noise.
const _errThrottle      = {};
const ERROR_THROTTLE_MS = 5_000;

window.addEventListener('error', (e) => {
  const now = Date.now();
  if (_errThrottle.error && now - _errThrottle.error < ERROR_THROTTLE_MS) return;
  _errThrottle.error = now;
  ipcRenderer.send('renderer:error', {
    message: e.message  || 'Unknown error',
    source:  e.filename || '',
    lineno:  e.lineno   || 0,
    stack:   e.error && e.error.stack ? e.error.stack : '',
  });
});

window.addEventListener('unhandledrejection', (e) => {
  const now = Date.now();
  if (_errThrottle.rejection && now - _errThrottle.rejection < ERROR_THROTTLE_MS) return;
  _errThrottle.rejection = now;
  ipcRenderer.send('renderer:unhandledRejection', {
    reason: e.reason instanceof Error ? e.reason.message : String(e.reason || ''),
    stack:  e.reason instanceof Error ? (e.reason.stack || '') : '',
  });
});
contextBridge.exposeInMainWorld('api', {

  // ── App info ──
  getVersion: () => require('../package.json').version,
  platform:   process.platform,

  // ── Drives ──
  getDrives:       () => ipcRenderer.invoke('drives:get'),
  ejectDrive:      (mountpoint) => ipcRenderer.invoke('drive:eject', mountpoint),
  onDrivesUpdated:    (cb) => _register('drives:updated',    (_e, cards) => cb(cards)),
  onAllDrivesUpdated: (cb) => _register('drives:allUpdated', (_e, cards) => cb(cards)),

  // ── File browser ──
  getFiles: (drivePath, folderPath = null, requestId = null) =>
    ipcRenderer.invoke('files:get', { drivePath, folderPath, requestId }),
  getFolders:    (drivePath)   => ipcRenderer.invoke('folders:get',    { drivePath }),
  getFilesDirect: (folderPath) => ipcRenderer.invoke('files:getDirect', { folderPath }),
  onFilesBatch: (cb) => _register('files:batch', (_e, batch) => cb(batch)),

  // ── Destination ──
  getDefaultDest: () => ipcRenderer.invoke('dest:getDefault'),
  chooseDest:     () => ipcRenderer.invoke('dest:choose'),

  /**
   * Scans destination folder and returns { filename: sizeBytes } map.
   * Used for pre-import duplicate detection and file-grid indicators.
   * Returns {} if folder doesn't exist yet.
   *
   * @param {string} destPath
   * @returns {Promise<Object.<string, number>>}
   */
  scanDest: (destPath) => ipcRenderer.invoke('dest:scanFiles', destPath),

  // ── Import ──
  importFiles: (filePaths, destination, options = {}) =>
    ipcRenderer.invoke('files:import', { filePaths, destination, ...options }),

  /**
   * Event-based import using the fileJobs model (G2).
   * Each job routes its file to an individual archive destination:
   *   archiveRoot/Collection/Event/[SubEvent/]Photographer/[VIDEO/]filename
   *
   * @param {Array<{src: string, dest: string}>} fileJobs
   * @returns {Promise<{ copied, skipped, errors, ... }>}
   */
  importFileJobs: (fileJobs) =>
    ipcRenderer.invoke('files:importJobs', { fileJobs }),
  commitImportTransaction: (fileJobs, eventJsonPath, auditContext = {}) =>
    ipcRenderer.invoke('import:commitTransaction', { fileJobs, eventJsonPath, ...auditContext }),

  onImportProgress: (cb) => _register('import:progress', (_e, progress) => cb(progress)),

  pauseCopy:  () => ipcRenderer.send('copy:pause'),
  resumeCopy: () => ipcRenderer.send('copy:resume'),
  abortCopy:  (reason) => ipcRenderer.send('copy:abort', reason),

  /**
   * Returns a URL for a small cached thumbnail (max 160px, JPEG 50%).
   * Generated on first call, cached on disk for all subsequent calls.
   * Returns null if the source is unreadable.
   *
   * @param {string} srcPath  Absolute path of the source image
   * @returns {Promise<string|null>}
   */
  getThumb:      (srcPath) => ipcRenderer.invoke('thumb:get',               srcPath),
  getVideoThumb: (srcPath) => ipcRenderer.invoke('thumbnail:getVideoThumb', srcPath),

  // ── User / operator identity ──
  listUsers:      ()         => ipcRenderer.invoke('users:list'),
  createUser:     (profile)  => ipcRenderer.invoke('users:create',    profile),
  getActiveUser:  ()         => ipcRenderer.invoke('users:getActive'),
  setActiveUser:  (userId)   => ipcRenderer.invoke('users:setActive', userId),
  splashComplete: ()         => ipcRenderer.invoke('splash:complete'),

  /**
   * Send a user feedback report to Google Sheets via the main process.
   * Also used by the crash-recovery auto-open flow.
   *
   * @param {{ reporter, issueType, severity, description, includeLog }} opts
   * @returns {Promise<{ success: boolean, error?: string }>}
   */
  sendFeedback: (opts) => ipcRenderer.invoke('feedback:send', opts),

// ── Auto-update ──
  onUpdateAvailable: (cb) => _register('update:available', (_e, info) => cb(info)),
  onUpdateProgress:  (cb) => _register('update:progress',  (_e, info) => cb(info)),
  onUpdateReady:     (cb) => _register('update:ready',     (_e, info) => cb(info)),
  installUpdate:     ()   => ipcRenderer.send('update:install'),

  // ── Global import index ──
  getImportIndex: () => ipcRenderer.invoke('importIndex:get'),

  // ── Checksum verification ──
  runChecksumVerification: () => ipcRenderer.invoke('checksum:run'),
  cancelChecksum: () => ipcRenderer.send('checksum:cancel'),
  onChecksumProgress:      (cb) => _register('checksum:progress',      (_e, data) => cb(data)),
  onChecksumComplete:      (cb) => _register('checksum:complete',      (_e, data) => cb(data)),
  onSyncJobProgress:       (cb) => _register('sync:jobProgress',       (_e, data) => cb(data)),
  onSyncChecksumProgress:  (cb) => _register('sync:checksumProgress',  (_e, data) => cb(data)),

  // ── What's New ──
  getLastUpdateInfo: () => ipcRenderer.invoke('getLastUpdateInfo'),

  // ── Update state replay (Patch 45) ──
  getLastUpdateState: () => ipcRenderer.invoke('update:getLastState'),

  // ── Controlled lists ──
  getLists:    (name)                                  => ipcRenderer.invoke('lists:get',        name),
  addToList:   (name, value)                           => ipcRenderer.invoke('lists:add',        name, value),
  matchList:   (name, input)                           => ipcRenderer.invoke('lists:match',      name, input),
  learnAlias:  (name, canonicalId, label, typedInput)  => ipcRenderer.invoke('lists:learnAlias', name, canonicalId, label, typedInput),

  // ── Master folder operations ──
  chooseArchiveRoot:        ()                       => ipcRenderer.invoke('master:chooseArchiveRoot'),
  chooseExistingMaster:     (startPath)              => ipcRenderer.invoke('master:chooseExisting', startPath),
  validateMasterAccessible: (folderPath)             => ipcRenderer.invoke('master:validateAccessible', folderPath),
  checkMasterExists:        (basePath, folderName)   => ipcRenderer.invoke('master:checkExists', basePath, folderName),
  createMaster:             (basePath, folderName)   => ipcRenderer.invoke('master:create',      basePath, folderName),
  scanMasterEvents:         (masterPath)             => ipcRenderer.invoke('master:scanEvents',   masterPath),
  // Diagnostic-only, fire-and-forget (BUG-011 IPC-boundary investigation): lets renderer-side
  // scan-invoke markers land in the same app.log as the main-process [EventDiscoveryIPC] lines,
  // so one tester log shows both sides of the boundary. Never read back by any code path.
  diagLog:                  (msg)                    => ipcRenderer.send('diag:rendererLog', msg),
  parseEvent:               (folderName)             => ipcRenderer.invoke('master:parseEvent',   folderName),
  renameEvent:              (masterPath, oldName, newName) => ipcRenderer.invoke('master:renameEvent', masterPath, oldName, newName),

  // ── Settings (persisted preferences) ──
  getArchiveRootSetting:    ()                       => ipcRenderer.invoke('settings:getArchiveRoot'),
  setArchiveRootSetting:    (value)                  => ipcRenderer.invoke('settings:setArchiveRoot', value),
  getLastDestPath:          ()                       => ipcRenderer.invoke('settings:getLastDestPath'),
  setLastDestPath:          (p)                      => ipcRenderer.invoke('settings:setLastDestPath', p),
  getLastEvent:             ()                       => ipcRenderer.invoke('settings:getLastEvent'),
  setLastEvent:             (v)                      => ipcRenderer.invoke('settings:setLastEvent', v),
  verifyLastEvent:          (collectionPath, eventFolderPath) => ipcRenderer.invoke('settings:verifyLastEvent', collectionPath, eventFolderPath),
  resolveArchiveEventPath:  (rootPath, collectionName, eventFolderName) => ipcRenderer.invoke('settings:resolveArchiveEventPath', rootPath, collectionName, eventFolderName),
  countEventsThisWeek:      ()                       => ipcRenderer.invoke('archive:countEventsThisWeek'),
  getAutoMetadataEnabled:   ()                       => ipcRenderer.invoke('settings:getAutoMetadataEnabled'),
  setAutoMetadataEnabled:   (v)                      => ipcRenderer.invoke('settings:setAutoMetadataEnabled', v),
  getUpdateChannel:         ()                       => ipcRenderer.invoke('settings:getUpdateChannel'),
  setUpdateChannel:         (v)                      => ipcRenderer.invoke('settings:setUpdateChannel', v),

  // ── Archive Operations ──
  getArchiveOperationsStatus: ()    => ipcRenderer.invoke('archive:getOperationsStatus'),
  setNasRoot:                 (v)   => ipcRenderer.invoke('archive:setNasRoot', v),
  validateNasRoot:            (v)   => ipcRenderer.invoke('archive:validateNasRoot', v),
  setLocalStagingRoot:        (v)   => ipcRenderer.invoke('archive:setLocalStagingRoot', v),
  validateLocalStagingRoot:   (v)   => ipcRenderer.invoke('archive:validateLocalStagingRoot', v),
  setDefaultImportMode:       (v)   => ipcRenderer.invoke('archive:setDefaultImportMode', v),
  setMainArchiveRoot:         (v)   => ipcRenderer.invoke('archive:setMainArchiveRoot', v),
  validateMainArchiveRoot:    (v)   => ipcRenderer.invoke('archive:validateMainArchiveRoot', v),
  initArchiveRoot:            (v)   => ipcRenderer.invoke('archive:initArchiveRoot', v),
  getDeviceIdentity:          ()    => ipcRenderer.invoke('archive:getDeviceIdentity'),
  resolveEffectiveArchiveRoot: ()   => ipcRenderer.invoke('archive:resolveEffectiveRoot'),

  // ── Archive NAS Event List ──
  scanNasEvents:            ()            => ipcRenderer.invoke('archive:scanNasEvents'),
  refreshNasEvents:         ()            => ipcRenderer.invoke('archive:refreshNasEvents'),
  getCachedNasEvents:       ()            => ipcRenderer.invoke('archive:getCachedNasEvents'),
  clearNasEventCache:       ()            => ipcRenderer.invoke('archive:clearNasEventCache'),
  scanStagingCollections:   (stagingRoot) => ipcRenderer.invoke('archive:scanStagingCollections', stagingRoot),

  // ── Local mirror service ──
  previewLocalMirror:   (params) => ipcRenderer.invoke('archive:previewLocalMirror',   params),
  ensureLocalMirror:    (params) => ipcRenderer.invoke('archive:ensureLocalMirror',    params),
  getLocalMirrorStatus: (params) => ipcRenderer.invoke('archive:getLocalMirrorStatus', params),

  // ── Local sync manifest ──
  writeSyncManifest: (localEventPath, manifest) => ipcRenderer.invoke('archive:writeSyncManifest', { localEventPath, manifest }),
  readSyncManifest:  (localEventPath)            => ipcRenderer.invoke('archive:readSyncManifest',  { localEventPath }),
  appendSyncJob:     (localEventPath, job)       => ipcRenderer.invoke('archive:appendSyncJob',     { localEventPath, job }),

  // ── Durable sync queue ──
  refreshSyncQueue:    ()       => ipcRenderer.invoke('archive:refreshSyncQueue'),
  getSyncQueue:        ()       => ipcRenderer.invoke('archive:getSyncQueue'),
  getSyncQueueSummary: ()       => ipcRenderer.invoke('archive:getSyncQueueSummary'),
  readSyncJob:         (jobId)  => ipcRenderer.invoke('archive:readSyncJob', jobId),

  // ── Background archive sync ──
  syncJobNow:             (jobId)   => ipcRenderer.invoke('archive:syncJobNow',            jobId),
  syncAllReadyJobs:       ()        => ipcRenderer.invoke('archive:syncAllReadyJobs'),
  pauseJob:               (jobId)   => ipcRenderer.invoke('archive:pauseJob',              jobId),
  verifyJobChecksum:      (jobId)   => ipcRenderer.invoke('archive:verifyJobChecksum',     jobId),
  checkDirectArchiveLocks: (payload) => ipcRenderer.invoke('archive:checkDirectArchiveLocks', payload),
  clearSelfStaleLock:      (params)  => ipcRenderer.invoke('archive:clearSelfStaleLock',      params),

  // ── Sync slot coordination (advisory) ──
  requestSyncSlot: (jobId) => ipcRenderer.invoke('archive:requestSyncSlot', jobId),
  releaseSyncSlot: (jobId) => ipcRenderer.invoke('archive:releaseSyncSlot', jobId),
  cancelSyncSlot:  (jobId) => ipcRenderer.invoke('archive:cancelSyncSlot',  jobId),

  // ── Transfer Export ──
  chooseTransferRoot:                    ()                        => ipcRenderer.invoke('archive:chooseTransferRoot'),
  getTransferRoot:                       ()                        => ipcRenderer.invoke('archive:getTransferRoot'),
  getTransferExportTree:                 ()                        => ipcRenderer.invoke('archive:getTransferExportTree'),
  validateTransferRoot:                  (v)                       => ipcRenderer.invoke('archive:validateTransferRoot', v),
  previewTransferExport:                 (scope)                   => ipcRenderer.invoke('archive:previewTransferExport',              { scope }),
  scanBackupSync:                        (scope)                   => ipcRenderer.invoke('archive:scanBackupSync',                     { scope }),
  runTransferExport:                     (scope, operatorName)     => ipcRenderer.invoke('archive:runTransferExport',                  { scope, operatorName }),
  getTransferExportStatus:               ()                        => ipcRenderer.invoke('archive:getTransferExportStatus'),
  pauseTransferExport:                   ()                        => ipcRenderer.invoke('archive:pauseTransferExport'),
  resumeTransferExport:                  ()                        => ipcRenderer.invoke('archive:resumeTransferExport'),
  getTransferExportCheckpoint:           ()                        => ipcRenderer.invoke('archive:getTransferExportCheckpoint'),
  clearTransferExportCheckpoint:         ()                        => ipcRenderer.invoke('archive:clearTransferExportCheckpoint'),
  resumeTransferExportFromCheckpoint:    (operatorName)            => ipcRenderer.invoke('archive:resumeTransferExportFromCheckpoint', { operatorName }),
  verifyTransferExport:                  (scope)                   => ipcRenderer.invoke('archive:verifyTransferExport',               { scope }),
  renameFolderOnTransferDrive:           (destAbsPath, newName)    => ipcRenderer.invoke('archive:renameFolderOnTransferDrive',        { destAbsPath, newName }),
  chooseCustomSrcFolder:                 ()                        => ipcRenderer.invoke('archive:chooseCustomSrcFolder'),
  chooseCustomDestFolder:                ()                        => ipcRenderer.invoke('archive:chooseCustomDestFolder'),
  validateCustomExportSource:               ({ customSrcRoot, customDestRoot })                       => ipcRenderer.invoke('archive:validateCustomExportSource',               { customSrcRoot, customDestRoot }),
  getCustomTransferExportCheckpoint:     ({ customDestRoot })                                        => ipcRenderer.invoke('archive:getCustomTransferExportCheckpoint',        { customDestRoot }),
  clearCustomTransferExportCheckpoint:   ({ customDestRoot })                                        => ipcRenderer.invoke('archive:clearCustomTransferExportCheckpoint',      { customDestRoot }),
  resumeCustomTransferExportFromCheckpoint: ({ customSrcRoot, customDestRoot, operatorName })        => ipcRenderer.invoke('archive:resumeCustomTransferExportFromCheckpoint', { customSrcRoot, customDestRoot, operatorName }),

  // ── Transfer Import ──
  getTransferImportTree:                 (customDestRoot)          => ipcRenderer.invoke('archive:getTransferImportTree',              { customDestRoot }),
  getTransferImportFolderChildren:       (dirPath)                 => ipcRenderer.invoke('archive:getTransferImportFolderChildren', dirPath),
  checkTransferImportDestination:        (customDestRoot)          => ipcRenderer.invoke('archive:checkTransferImportDestination',      { customDestRoot }),
  chooseCustomImportDestFolder:          ()                        => ipcRenderer.invoke('archive:chooseCustomDestFolder'),
  previewTransferImport:                 (scope)                   => ipcRenderer.invoke('archive:previewTransferImport',              { scope }),
  scanImportSync:                        (scope)                   => ipcRenderer.invoke('archive:scanImportSync',                     { scope }),
  runTransferImport:                     (scope, operatorName)     => ipcRenderer.invoke('archive:runTransferImport',                  { scope, operatorName }),
  getTransferImportStatus:               ()                        => ipcRenderer.invoke('archive:getTransferImportStatus'),
  pauseTransferImport:                   ()                        => ipcRenderer.invoke('archive:pauseTransferImport'),
  resumeTransferImport:                  ()                        => ipcRenderer.invoke('archive:resumeTransferImport'),
  getTransferImportCheckpoint:           (customDestRoot)          => ipcRenderer.invoke('archive:getTransferImportCheckpoint',        { customDestRoot }),
  clearTransferImportCheckpoint:         (customDestRoot)          => ipcRenderer.invoke('archive:clearTransferImportCheckpoint',      { customDestRoot }),
  resumeTransferImportFromCheckpoint:    (operatorName, customDestRoot) => ipcRenderer.invoke('archive:resumeTransferImportFromCheckpoint', { operatorName, customDestRoot }),
  verifyTransferImport:                  (scope)                   => ipcRenderer.invoke('archive:verifyTransferImport',               { scope }),

  // ── Archive Diagnostics ──
  runDiagnostics:          (scope)    => ipcRenderer.invoke('archive:runDiagnostics',       { scope }),
  getDiagnosticsStatus:    ()         => ipcRenderer.invoke('archive:getDiagnosticsStatus'),
  getDiagnosticsReport:    ()         => ipcRenderer.invoke('archive:getDiagnosticsReport'),
  runAdoptionPreview:        (scope)  => ipcRenderer.invoke('archive:runAdoptionPreview',        { scope }),
  getAdoptionPreviewStatus:  ()       => ipcRenderer.invoke('archive:getAdoptionPreviewStatus'),
  getAdoptionPreviewReport:  ()       => ipcRenderer.invoke('archive:getAdoptionPreviewReport'),
  dryRunAdoptionCandidate:   (params) => ipcRenderer.invoke('archive:dryRunAdoptionCandidate',   params),
  adoptManualFolder:         (input)  => ipcRenderer.invoke('archive:adoptManualFolder',         input),
  releaseStaleLock:        (lockPath) => ipcRenderer.invoke('archive:releaseStaleLock',     { lockPath }),
  cleanupTempFile:         (tempPath) => ipcRenderer.invoke('archive:cleanupTempFile',      { tempPath }),
  markSyncIssueReviewed:   (ref)      => ipcRenderer.invoke('archive:markSyncIssueReviewed', ref),
  getSyncIssueReviews:     ()         => ipcRenderer.invoke('archive:getSyncIssueReviews'),
  generateConsistencyReport:   ()     => ipcRenderer.invoke('archive:generateConsistencyReport'),
  getConsistencyReport:        ()     => ipcRenderer.invoke('archive:getConsistencyReport'),
  generateCompletenessChecklist: ()   => ipcRenderer.invoke('archive:generateCompletenessChecklist'),
  getCompletenessChecklist:      ()   => ipcRenderer.invoke('archive:getCompletenessChecklist'),
  generateAuditTimeline:         ()   => ipcRenderer.invoke('archive:generateAuditTimeline'),
  getAuditTimeline:              ()   => ipcRenderer.invoke('archive:getAuditTimeline'),

  // ── Metadata Audit ──
  runMetadataAudit:        (scope)                        => ipcRenderer.invoke('archive:runMetadataAudit',        { scope }),
  resumeMetadataAudit:     (jobId)                         => ipcRenderer.invoke('archive:resumeMetadataAudit',     { jobId }),
  cancelMetadataAudit:     (jobId)                         => ipcRenderer.invoke('archive:cancelMetadataAudit',     { jobId }),
  getMetadataAuditStatus:  (jobId)                         => ipcRenderer.invoke('archive:getMetadataAuditStatus',  { jobId }),
  getMetadataAuditReport:  (jobId, offset, limit, statusFilter) => ipcRenderer.invoke('archive:getMetadataAuditReport', { jobId, offset, limit, statusFilter }),
  exportMetadataAuditReport: (jobId, format, exceptionsOnly) => ipcRenderer.invoke('archive:exportMetadataAuditReport', { jobId, format, exceptionsOnly }),
  chooseMetadataAuditFolder: ()                            => ipcRenderer.invoke('archive:chooseMetadataAuditFolder'),
  previewMetadataRepair:   (auditJobId)                    => ipcRenderer.invoke('archive:previewMetadataRepair',   { auditJobId }),
  runMetadataRepair:       (auditJobId)                    => ipcRenderer.invoke('archive:runMetadataRepair',       { auditJobId }),
  getMetadataRepairResult: (batchId)                       => ipcRenderer.invoke('archive:getMetadataRepairResult', { batchId }),

  // ── EXIF metadata service ──
  getMetadataStatus:      (batchId)            => ipcRenderer.invoke('metadata:getStatus',     batchId),
  retryMetadata:          (batchId)            => ipcRenderer.invoke('metadata:retry',          batchId),
  reapplyEventMetadata:   (eventFolderPath)    => ipcRenderer.invoke('metadata:reapplyEvent',   eventFolderPath),
  getMetadataLastRun:     (eventFolderPath)    => ipcRenderer.invoke('metadata:getLastRun',     eventFolderPath),
  getMetadataEventState:  (eventFolderPath)    => ipcRenderer.invoke('metadata:getEventState',  eventFolderPath),
  onMetadataProgress:     (cb) => _register('metadata:progress', (_e, progress) => cb(progress)),

  // ── Event JSON (disk-backed event persistence) ──
  writeEventJson:   (eventFolderPath, eventData) => ipcRenderer.invoke('event:write',         eventFolderPath, eventData),
  readEventJson:    (eventFolderPath)            => ipcRenderer.invoke('event:read',          eventFolderPath),
  updateEventJson:  (eventFolderPath, patch)     => ipcRenderer.invoke('event:update',        eventFolderPath, patch),
  appendImports:    (eventFolderPath, entries)   => ipcRenderer.invoke('event:appendImports', eventFolderPath, entries),

  // ── Directory operations ──
  ensureDir:       (dirPath)           => ipcRenderer.invoke('dir:ensure',       dirPath),
  findDirByPrefix: (basePath, prefix)  => ipcRenderer.invoke('dir:findByPrefix', basePath, prefix),
  dirExists:          (dirPath) => ipcRenderer.invoke('dir:exists',          dirPath),
  dirHasContent:      (dirPath) => ipcRenderer.invoke('dir:hasContent',      dirPath),
  dirInspectContent:  (dirPath) => ipcRenderer.invoke('dir:inspectContent',  dirPath),
  renameDir:       (oldPath, newPath)  => ipcRenderer.invoke('dir:rename',       oldPath, newPath),

  // ── Window controls ──
  minimize:       () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggleMaximize'),
  close:          () => ipcRenderer.invoke('window:close'),

  // ── Date engine ──
  getTodayDate:      ()                   => ipcRenderer.invoke('date:getToday'),
  convertToHijri:    (isoDate)            => ipcRenderer.invoke('date:toHijri',     isoDate),
  convertToGregorian:(hijri)              => ipcRenderer.invoke('date:toGregorian', hijri),
  getHijriCalendar:  (year, month)        => ipcRenderer.invoke('date:getCalendar', year, month),

  // ── Audit (read-only, on-demand) ──
  verifyEventIntegrity: (eventPath) => ipcRenderer.invoke('audit:verifyEvent', eventPath),

  // ── Source cleanup (post-import only) ──
  deleteFromSource: (files, sourceRoot) => ipcRenderer.invoke('files:deleteFromSource', files, sourceRoot),

  // ── Media preview ──
  getPreviewUrl: (srcPath) => ipcRenderer.invoke('files:getPreviewUrl',   srcPath),
  getRawPreview: (srcPath) => ipcRenderer.invoke('preview:getRawPreview', srcPath),

  // ── Metadata Sync ──
  metadataSyncScanPending:          (masterPath, opts) => ipcRenderer.invoke('metadataSync:scanPending',          masterPath, opts),
  metadataSyncStartScanPending:    (masterPath)       => ipcRenderer.invoke('metadataSync:startScanPending',    masterPath),
  metadataSyncGetScanPendingStatus: (jobId)           => ipcRenderer.invoke('metadataSync:getScanPendingStatus', jobId),
  metadataSyncSyncEvent:            (eventFolderPath) => ipcRenderer.invoke('metadataSync:syncEvent',            eventFolderPath),
  metadataSyncSyncStatus:         (eventFolderPath)  => ipcRenderer.invoke('metadataSync:syncStatus',         eventFolderPath),
  metadataSyncPreviewEvent:       (eventFolderPath)  => ipcRenderer.invoke('metadataSync:previewEvent',       eventFolderPath),
  metadataSyncScanEventFolder:    (eventFolderPath)  => ipcRenderer.invoke('metadataSync:scanEventFolder',    eventFolderPath),
  metadataSyncListEventsInMaster: (masterPath)       => ipcRenderer.invoke('metadataSync:listEventsInMaster', masterPath),
  metadataSyncChooseEventFolder:  ()                 => ipcRenderer.invoke('metadataSync:chooseEventFolder'),

  // ── Keyword Registry ──
  keywordsUpdateFromBridgeTxt: (filePath, apply) => ipcRenderer.invoke('keywords:updateFromBridgeTxt', filePath, apply),
  keywordsChooseBridgeTxt:     ()                => ipcRenderer.invoke('keywords:chooseBridgeTxt'),
  keywordsLoadRegistry:        ()                => ipcRenderer.invoke('keywords:loadRegistry'),
  keywordsRepairIds:           ()                => ipcRenderer.invoke('keywords:repairIds'),
  keywordsSaveCityCountry:     (cityLabel, countryLabel) => ipcRenderer.invoke('keywords:saveCityCountry', cityLabel, countryLabel),
  keywordsAddKeyword:          (params)                 => ipcRenderer.invoke('keywords:addKeyword',        params),

  // ── Photographer Registry (AI-RM-014 Q5c) — read-only ──
  photographerRegistryLoad:         ()       => ipcRenderer.invoke('photographerRegistry:load'),
  photographerRegistrySearch:       (opts)   => ipcRenderer.invoke('photographerRegistry:search', opts),
  photographerRegistryPhotographer: (handle) => ipcRenderer.invoke('photographerRegistry:photographer', handle),
  photographerRegistryCamera:       (handle) => ipcRenderer.invoke('photographerRegistry:camera', handle),
  photographerRegistryPrepare:      (request) => ipcRenderer.invoke('photographerRegistry:prepare', request),
  photographerRegistryCommit:       (token)  => ipcRenderer.invoke('photographerRegistry:commit', token),
  photographerRegistryCancel:       (token)  => ipcRenderer.invoke('photographerRegistry:cancel', token),
  photographerRegistryRenamePreview: (request) => ipcRenderer.invoke('photographerRegistry:renamePreview', request),

  // ── Offline Collection Registry ──
  prepareOffline:              (params) => ipcRenderer.invoke('collection:prepareOffline',       params),
  readCollectionLink:          (params) => ipcRenderer.invoke('collection:readLink',              params),
  matchCollectionToNas:        (params) => ipcRenderer.invoke('collection:matchToNas',           params),
  listProvisionalCollections:  ()       => ipcRenderer.invoke('collection:listProvisional'),
  writeProvisionalLink:        (params) => ipcRenderer.invoke('collection:writeProvisionalLink', params),

  // ── QMZ Sequence Manager ──
  qmzScanRoot:          (params) => ipcRenderer.invoke('qmz:scanRoot',          params),
  qmzInitRoot:          (params) => ipcRenderer.invoke('qmz:initRoot',          params),
  // Bug 2 perf fix, round 2: separate from qmzScanRoot — resolves real EXIF
  // capture dates for an already-scanned file list in the background.
  qmzResolveCaptureDates: (params) => ipcRenderer.invoke('qmz:resolveCaptureDates', params),
  // EQI-3.2 hotfix: original capture times for the Import Workspace / Sort Dump grid (never mtime).
  readCaptureTimes:     (files) => ipcRenderer.invoke('media:captureTimes', files),
  qmzCreateSequence:    (params) => ipcRenderer.invoke('qmz:createSequence',    params),
  qmzBulkCreate:        (params) => ipcRenderer.invoke('qmz:bulkCreate',        params),
  qmzEditSequence:      (params) => ipcRenderer.invoke('qmz:editSequence',      params),
  qmzRemoveSequence:    (params) => ipcRenderer.invoke('qmz:removeSequence',    params),
  qmzRemoveSequenceNikah: (params) => ipcRenderer.invoke('qmz:removeSequenceNikah', params),
  qmzMoveToSequence:    (params) => ipcRenderer.invoke('qmz:moveToSequence',    params),
  qmzMoveToUnsequenced: (params) => ipcRenderer.invoke('qmz:moveToUnsequenced', params),
  qmzQueueMetadata:     (params) => ipcRenderer.invoke('qmz:queueMetadata',     params),
  onQmzMetadataProgress: (cb)    => _register('qmz:metadata:progress', (_e, data) => cb(data)),
  // PDF-Assisted QMZ Workspace Folder Generation, Stage 3 — qmzImportProgramPdf takes no
  // arguments: the native file picker and the PDF path itself are entirely main-process-owned
  // (see main.js's own comment on this channel), never supplied by the renderer.
  qmzImportProgramPdf:      ()       => ipcRenderer.invoke('qmz:importProgramPdf'),
  qmzValidateSequenceInput: (params) => ipcRenderer.invoke('qmz:validateSequenceInput', params),
  // Stage 4 — Enroute (independent of PDF import) and the PDF-review-confirmed batch creation.
  qmzEnsureEnroute:         (params) => ipcRenderer.invoke('qmz:ensureEnroute',          params),
  qmzMoveToEnroute:         (params) => ipcRenderer.invoke('qmz:moveToEnroute',          params),
  qmzCreateReviewedSequences: (params) => ipcRenderer.invoke('qmz:createReviewedSequences', params),

  // ── Online Registry (advisory — prepare local shells from remote registry entries) ──
  registryGetAll:                ()       => ipcRenderer.invoke('registry:getAll'),
  prepareCollectionFromRegistry: (params) => ipcRenderer.invoke('collection:prepareFromRegistry', params),
  prepareEventFromRegistry:      (params) => ipcRenderer.invoke('event:prepareFromRegistry',      params),
  publishEventToRegistry:        (params) => ipcRenderer.invoke('event:publishRegistry',          params),
  onRealtimeRegistryEntry:       (cb)     => _register('realtime:registry:entry', (_e, ev) => cb(ev)),

  // ── Photographer Folder Sequencing ──
  getPhotographerFolders:      (params) => ipcRenderer.invoke('event:getPhotographerFolders',    params),
  applyPhotographerSequence:   (params) => ipcRenderer.invoke('event:applyPhotographerSequence', params),
  // AI-FEAT-064 EQI-3 Sort Dump — move an event's Dump media into its final folders.
  dumpSortStatus:              (eventPath) => ipcRenderer.invoke('dumpSort:status', { eventPath }),
  dumpSortPlan:                (eventPath, selection) => ipcRenderer.invoke('dumpSort:plan', { eventPath, selection }),
  dumpSortRun:                 (eventPath, selection, groups) => ipcRenderer.invoke('dumpSort:run', { eventPath, selection, groups }),
  dumpSortEmptyFolders:        (eventPath) => ipcRenderer.invoke('dumpSort:emptyFolders', { eventPath }),
  dumpSortDeleteEmptyFolder:   (eventPath, name) => ipcRenderer.invoke('dumpSort:deleteEmptyFolder', { eventPath, name }),
  onDumpSortProgress:          (cb) => _register('dumpSort:progress', (_e, p) => cb(p)),
  dumpSortMetadataState:       () => ipcRenderer.invoke('dumpSort:metadataState'),
  dumpSortResumeMetadata:      () => ipcRenderer.invoke('dumpSort:resumeMetadata'),
  onDumpSortMetadata:          (cb) => _register('dumpSort:metadata', (_e, st) => cb(st)),
  dumpSortSourceOwner:         (folderPath) => ipcRenderer.invoke('dumpSort:sourceOwner', { path: folderPath }),
  // EQI-3.2 Move Selection to Another Event (from the Sort Dump workspace)
  crossEventDestinations:      (eventPath) => ipcRenderer.invoke('crossEvent:destinations', { eventPath }),
  crossEventPlan:              (args) => ipcRenderer.invoke('crossEvent:plan', args),
  crossEventRun:               (args) => ipcRenderer.invoke('crossEvent:run', args),
  onCrossEventProgress:        (cb) => _register('crossEvent:progress', (_e, p) => cb(p)),
  // EQI-4 Safe Source Cleanup: review (read-only), run (verified files → recoverable Trash), audit history.
  sourceCleanupReview:         (args) => ipcRenderer.invoke('sourceCleanup:review', args),
  sourceCleanupRun:            (args) => ipcRenderer.invoke('sourceCleanup:run', args),
  sourceCleanupHistory:        () => ipcRenderer.invoke('sourceCleanup:history'),
  photographerSuggestForSource: (sourceRoot) => ipcRenderer.invoke('photographer:suggestForSource', { sourceRoot }),
  onSourceCleanupProgress:     (cb) => _register('sourceCleanup:progress', (_e, p) => cb(p)),

  // ── Team Live (advisory only — never writes authoritative files) ──
  reportTeamActivity: (data) => ipcRenderer.invoke('team:reportActivity', data),
  onTeamUpdate:          (cb) => _register('realtime:team:update',    (_e, data) => cb(data)),
  onSyncSlotGranted:     (cb) => _register('realtime:syncSlot:granted', (_e, data) => cb(data)),
  onSyncSlotUpdate:      (cb) => _register('realtime:syncSlot:update',  (_e, data) => cb(data)),
  getTeamLiveSnapshot:   ()   => ipcRenderer.invoke('realtime:getTeamLiveSnapshot'),
  getAppVersion:         ()   => ipcRenderer.invoke('app:getVersion'),

  // ── Realtime Operations (advisory only — never writes authoritative files) ──
  getRealtimeStatus:        ()          => ipcRenderer.invoke('realtime:getStatus'),
  getRealtimeSettings:      ()          => ipcRenderer.invoke('realtime:getSettings'),
  configureRealtime:        (cfg)       => ipcRenderer.invoke('realtime:configure', cfg),
  testRealtimeConnection:   (serverUrl, serverKey) => ipcRenderer.invoke('realtime:testConnection', { serverUrl, serverKey }),
  getRealtimeKnownNames:    ()          => ipcRenderer.invoke('realtime:getKnownNames'),
  onRealtimeStatus:         (cb)        => _register('realtime:statusChanged', (_e, s) => cb(s)),
  onRealtimeEvent:          (cb)        => _register('realtime:event',         (_e, ev) => cb(ev)),

  // ── MX Console control transport (AI-FEAT MX Console Phase 2) ──
  // Narrow, explicit channels ONLY — no generic invoke(channel, args) surface
  // for this feature. See docs/mxControlTransport.md and
  // services/mxControlService.js. The renderer never talks to the WebSocket
  // clients directly; it only reports its own state and answers command
  // requests the main process forwards to it.
  mxControlNotifyState:       (state)               => ipcRenderer.send('mx-control:state-changed', state),
  onMxControlExecuteCommand:  (cb)                   => _register('mx-control:execute-command', (_e, msg) => cb(msg)),
  mxControlSendCommandResult: (requestId, result)    => ipcRenderer.send('mx-control:command-result', { requestId, result }),

  // ── Companion handoff (AI-FEAT-061 Q2/Q4 — approved non-visual listener) ──
  // Main asks the workspace to open a camera card (optionally with a file selection)
  // after the menu-bar/tray companion's Review actions; the renderer acknowledges,
  // sends a heartbeat while the card opens, then answers once.
  // Fire-and-forget sends: harmless when the companion is disabled.
  companionWorkspaceReady:    ()                   => ipcRenderer.send('companion:workspaceReady'),
  onCompanionOpenSource:      (cb)                 => _register('companion:openSource', (_e, req) => cb(req)),
  companionOpenSourceProgress: (requestId)         => ipcRenderer.send('companion:openSourceProgress', { requestId }),
  companionOpenSourceResult:  (requestId, result)  => ipcRenderer.send('companion:openSourceResult', { requestId, result }),
  // AI-FEAT-064 EQI-1: Event Dump import / event picker requests from the companion (same
  // acknowledge → heartbeat → result protocol as companion:openSource), and the active-event
  // report the companion shows (names only are forwarded to the popup).
  onCompanionDumpImport:      (cb)                 => _register('companion:dumpImport', (_e, req) => cb(req)),
  onCompanionOpenEventPicker: (cb)                 => _register('companion:openEventPicker', (_e, req) => cb(req)),
  companionWorkspaceEvent:    (info)               => ipcRenderer.send('companion:workspaceEvent', info),
  // EQI-1.1: one-click event selection from the companion (main window stays in the background),
  // and a request to bring AutoIngest forward when a Dump import needs an operator decision.
  onCompanionSelectEvent:     (cb)                 => _register('companion:selectEvent', (_e, req) => cb(req)),
  companionRequestAttention:  ()                   => ipcRenderer.send('companion:attention'),
  // EQI-2: a multi-event Dump plan from the companion (same acknowledge → heartbeat → result
  // protocol), and its per-event start/end counts for the companion's progress view.
  onCompanionDumpPlanImport:  (cb)                 => _register('companion:dumpPlanImport', (_e, req) => cb(req)),
  companionDumpPlanEvent:     (info)               => ipcRenderer.send('companion:dumpPlanEvent', info),
  // EQI-2.1: the companion's own Event Creator window reports its single outcome (created event /
  // cancelled). Accepted by main only from that window (services/eventCreatorWindow.js).
  eventCreatorWindowResult:   (result)             => ipcRenderer.send('eventCreatorWindow:result', result),

});
