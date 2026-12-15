/**
 * companionPreload.js — preload for the menu-bar/tray companion popup ONLY
 * (AI-FEAT-061 Q1). Deliberately separate from main/preload.js: the popup gets
 * none of the main window's API, and the main window gets none of this one.
 *
 * Nothing here accepts a path or arbitrary payload: a card is addressed only by its
 * opaque sourceId. Main validates the sender and every field of each companion:* call
 * (services/companionService.js).
 */

'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('companion', {
  getSnapshot:    () => ipcRenderer.invoke('companion:getSnapshot'),
  openAutoIngest: () => ipcRenderer.invoke('companion:openAutoIngest'),
  hide:           () => ipcRenderer.invoke('companion:hide'),
  quit:           () => ipcRenderer.invoke('companion:quit'),
  // Q2 — capture-date assessment
  selectDate:     (sourceId, date, untilTime = null) => ipcRenderer.invoke('companion:selectDate', { sourceId, date, untilTime }),
  reviewSelected: (sourceId) => ipcRenderer.invoke('companion:reviewSelected', { sourceId }),
  reviewEarlier:  (sourceId) => ipcRenderer.invoke('companion:reviewEarlier', { sourceId }),
  // AI-FEAT-064 EQI-1 — Event Dump Quick Import (names only; main resolves everything else)
  setDumpOptions:  (sourceId, options) => ipcRenderer.invoke('companion:setDumpOptions', { sourceId, ...options }),
  dumpImport:      (sourceId) => ipcRenderer.invoke('companion:dumpImport', { sourceId }),
  openEventPicker: (mode) => ipcRenderer.invoke('companion:openEventPicker', { mode }),
  // EQI-1.1 — adaptive popup (compact card overview ↔ expanded Event Dump) and one-click event change
  setView:         (mode, sourceId = null) => ipcRenderer.invoke('companion:setView', mode === 'expanded' || mode === 'divide' ? { mode, sourceId } : { mode }),
  listEvents:      () => ipcRenderer.invoke('companion:listEvents'),
  chooseEvent:     (folderName) => ipcRenderer.invoke('companion:chooseEvent', { folderName }),
  // EQI-2 — Divide Photos Between Events (opaque ids, names, dates and times only)
  divide:          (sourceId, cmd, args = {}) => ipcRenderer.invoke('companion:divideCommand', { ...args, sourceId, cmd }),
  divideEvents:    (sourceId) => ipcRenderer.invoke('companion:divideEvents', { sourceId }),
  divideAssets:    (sourceId, date) => ipcRenderer.invoke('companion:divideAssets', { sourceId, date }),
  divideThumbs:    (sourceId, ids) => ipcRenderer.invoke('companion:divideThumbs', { sourceId, ids }),
  divideReview:    (sourceId) => ipcRenderer.invoke('companion:divideReview', { sourceId }),
  divideImport:    (sourceId) => ipcRenderer.invoke('companion:divideImport', { sourceId }),
  // EQI-2.1 — the operator's answer to an import decision (busy archive folder): 'recheck' | 'clear' | 'cancel'
  importDecision:  (sourceId, choice) => ipcRenderer.invoke('companion:importDecision', { sourceId, choice }),
  // Companion workflow stabilization — Eject Card (this card only), Source Cleanup (EQI-4 engine), queue.
  ejectCard:       (sourceId) => ipcRenderer.invoke('companion:ejectCard', { sourceId }),
  cleanupReview:   (sourceId) => ipcRenderer.invoke('companion:cleanupReview', { sourceId }),
  // method 'trash' (default) | 'delete' — 'delete' only with confirmDelete === true from the explicit confirmation.
  cleanupRun:      (sourceId, method = 'trash', confirmDelete = false) => ipcRenderer.invoke('companion:cleanupRun',
    method === 'delete' ? { sourceId, confirm: true, method, confirmDelete: confirmDelete === true } : { sourceId, confirm: true, method: 'trash' }),
  cleanupClose:    (sourceId) => ipcRenderer.invoke('companion:cleanupClose', { sourceId }),
  cleanupCheckAgain: (sourceId) => ipcRenderer.invoke('companion:cleanupCheckAgain', { sourceId }),
  cancelQueued:    (sourceId) => ipcRenderer.invoke('companion:cancelQueued', { sourceId }),
  // Parallel imports — this card's copy only.
  importPause:     (sourceId) => ipcRenderer.invoke('companion:importPause', { sourceId }),
  importResume:    (sourceId) => ipcRenderer.invoke('companion:importResume', { sourceId }),
  importCancel:    (sourceId) => ipcRenderer.invoke('companion:importCancel', { sourceId }),
  // The bottom metadata status bar → the existing Metadata Management (opens AutoIngest).
  openMetadataManagement: () => ipcRenderer.invoke('companion:openMetadataManagement'),
  // An earlier session's metadata batch interrupted without its recovery record: dismissed after checking it.
  dismissRecoveryNotice: (batchId) => ipcRenderer.invoke('companion:dismissRecoveryNotice', { batchId }),
  /** @param {(snapshot: object) => void} cb @returns {() => void} unsubscribe */
  onSnapshot: (cb) => {
    const listener = (_e, snapshot) => cb(snapshot);
    ipcRenderer.on('companion:snapshot', listener);
    return () => ipcRenderer.removeListener('companion:snapshot', listener);
  },
});
