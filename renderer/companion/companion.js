/**
 * companion.js — renderer for the menu-bar/tray companion popup (AI-FEAT-061 Q1/Q2/Q3,
 * AI-FEAT-064 EQI-1/EQI-1.1).
 * Renders the snapshot pushed by main; never computes status of its own: counts, buckets, the
 * selected date, the destination event, the photographer list and every refusal message come
 * from main. This file only formats them and sends the operator's choices back by opaque
 * sourceId / name. Text is set with textContent only.
 *
 * EQI-1.2: one focal point per block (the new-file count, the selected event, the photographer)
 * and camera-based photographer suggestions from main — shown as choices, never selected.
 *
 * EQI-1.1: one popup, two presentations (main sizes the window and keeps the state):
 *   compact  — card overview: what is on each card and what to do with it
 *   expanded — Event Dump for one card: event, photographer, destination, import, progress
 *
 * Rows are keyed by sourceId and updated in place, so a progress push or a poll never closes a
 * date menu, the photographer search or the event picker the operator has open.
 */

'use strict';

(function () {
  const api = window.companion;
  const $ = (id) => document.getElementById(id);
  const popup = document.querySelector('.popup');
  const heading = $('status-heading');
  const empty = $('empty-state');
  const list = $('card-list');
  const rowTemplate = $('card-row');
  /** @type {Map<string, HTMLElement>} */
  const rows = new Map();
  /** sourceIds whose camera list the operator expanded (presentation only). */
  const expandedCameras = new Set();
  const CAMERAS_SHOWN = 3;
  let snap = null;

  const dateFormat = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const UNCERTAIN_REASONS = {
    'no-capture-metadata': 'no capture date',
    'invalid-date': 'invalid date',
    'conflicting-tags': 'conflicting dates',
    'video-timezone-ambiguous': 'video time zone unknown',
    'pair-inconsistent': 'RAW/JPEG pair disagrees',
    'read-error': 'unreadable',
  };
  const DUMP_REASONS = {
    'no-event': 'Choose an event first.',
    'no-photographer': 'Choose the photographer first.',
    'nothing-new': 'No new photos to import for this date.',
    'busy': 'This card is already being imported — wait for its copy to finish.',
    'source-detached': 'The card was removed.',
    'source-changed': 'A different card is now in the reader — check the card and plan the import again.',
    'cleanup-running': 'Source Cleanup is working on this card — import when it has finished.',
    'cancelled': 'The queued import was cancelled.',
    'assessment-unavailable': 'The card changed — wait for the check to finish, then try again.',
    'event-changed': 'The event changed in AutoIngest — check the event and try again.',
    'event-unreadable': "This event's information could not be read. Open AutoIngest to check it.",
    'event-unavailable': 'That event could not be opened. Open AutoIngest to check it.',
    'staging-not-configured': 'Local staging is not set up — open AutoIngest → Archive Locations.',
    'archive-offline': 'The archive is offline — use Local First for this event in AutoIngest.',
    'archive-busy': 'The archive folder is busy on another computer. Try again shortly.',
    'workspace-not-opened': "AutoIngest's window did not open.",
    'workspace-closed': "AutoIngest's window was closed during the import.",
    'no-response': 'AutoIngest stopped responding.',
    'unknown-photographer': 'That photographer is not in the photographer list.',
    'not-listed': 'That event is no longer in the list — search again.',
    'scan-failed': 'The events could not be listed. Open AutoIngest to check the archive.',
  };

  function formatDate(iso) {
    const [y, m, d] = iso.split('-').map(Number);
    return dateFormat.format(new Date(Date.UTC(y, m - 1, d)));
  }

  const plural = (n, one, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

  function headingText(count) {
    if (count === 0) return 'No card connected';
    return count === 1 ? '1 card connected' : `${count} cards connected`;
  }

  /** Stage 1: the card's media by type, shown while its capture dates are still being read. */
  function countsText(a) {
    const c = a && a.typeCounts;
    if (!c) return '';
    const parts = [];
    if (c.raw) parts.push(`${c.raw.toLocaleString()} RAW`);
    if (c.photo) parts.push(`${c.photo.toLocaleString()} ${c.photo === 1 ? 'photo' : 'photos'}`);
    if (c.video) parts.push(`${c.video.toLocaleString()} ${c.video === 1 ? 'video' : 'videos'}`);
    return parts.length ? `${parts.join(' · ')} — ` : 'No photos or videos — ';
  }

  function progressText(a) {
    switch (a.state) {
      case 'pending': return 'Waiting to check capture dates…';
      case 'scanning': return 'Finding photos and videos…';
      case 'reading': return `${countsText(a)}Reading capture dates… ${a.progress.done.toLocaleString()} of ${a.progress.total.toLocaleString()}`;
      case 'identifying': return `Identifying cameras… ${a.identifyProgress.done.toLocaleString()} of ${a.identifyProgress.total.toLocaleString()}`;
      case 'paused': return `Paused while AutoIngest is importing… ${a.progress.done.toLocaleString()} of ${a.progress.total.toLocaleString()}`;
      default: return '';
    }
  }

  function optionLabel(o) {
    const when = o.relation === 'today' ? `Today · ${formatDate(o.date)}` : formatDate(o.date);
    const suffix = o.relation === 'later' ? ' (after today)' : '';
    return `${when}${suffix} — ${o.count.toLocaleString()}`;
  }

  /** Replaces a select's options only when they changed and the operator is not in it. */
  function syncSelect(select, items, value) {
    const signature = JSON.stringify(items);
    if (select.dataset.signature !== signature && document.activeElement !== select) {
      select.replaceChildren(...items.map(([v, label]) => {
        const opt = document.createElement('option');
        opt.value = v;
        opt.textContent = label;
        return opt;
      }));
      select.dataset.signature = signature;
    }
    if (document.activeElement !== select) select.value = value;
  }

  function breakdownText(b) {
    const parts = [];
    if (b.photo) parts.push(plural(b.photo, 'photo'));
    if (b.raw) parts.push(`${b.raw.toLocaleString()} RAW`);
    if (b.video) parts.push(plural(b.video, 'video'));
    if (b.pairs) parts.push(plural(b.pairs, 'RAW+JPEG pair'));
    return parts.join(' · ');
  }

  function notesText(s) {
    const notes = [];
    if (s.counts.uncertain) {
      const reasons = Object.entries(s.uncertainReasons).map(([r, n]) => `${UNCERTAIN_REASONS[r] || r} ${n.toLocaleString()}`);
      notes.push(`Date uncertain: ${reasons.join(', ')}. These are never counted under a date.`);
    }
    if (s.afterTodayCount) notes.push(`${plural(s.afterTodayCount, 'file is', 'files are')} dated after today — the camera clock may be ahead.`);
    if (s.selectedBreakdown.lowConfidence) {
      notes.push(`${plural(s.selectedBreakdown.lowConfidence, 'video has', 'videos have')} no time zone; the date is likely but not certain.`);
    }
    return notes.join(' ');
  }

  /** "89 already imported · 3 new from earlier dates" (file-level history from main). The new
   *  count itself is the card's large number, so it is not repeated here. */
  function importStatusText(d) {
    if (!d) return '';
    const c = d.counts;
    const parts = [];
    if (c.selectedImported) parts.push(`${c.selectedImported.toLocaleString()} already imported`);
    if (c.earlierNew) parts.push(`${c.earlierNew.toLocaleString()} new from earlier dates`);
    return parts.join(' · ');
  }

  /** The large NEW count (falls back to the date's count before import history is known). */
  function renderHero(el, n) {
    el.querySelector('strong').textContent = n.toLocaleString();
    el.dataset.zero = n === 0 ? 'yes' : '';
  }

  // EQI-1.2: camera → photographer recognition, from main (existing registry evidence only).
  const RECOG_UNKNOWN = {
    'registry-not-open': 'Camera recognition is not available yet',
    // CAM-001: the registry is opened at launch (Keychain work in a helper process).
    'registry-starting': 'Checking camera history — this updates by itself',
    'keychain-waiting': 'Waiting for Keychain access — if macOS asks, allow AutoIngest to use its key',
    'keychain-denied': 'Keychain access was not granted — camera recognition is off this session',
    'keychain-helper-failed': 'Could not read the camera key — retrying in the background',
    'no-registry': 'No camera history yet — it builds up as photos are imported',
    'registry-locked': 'Camera history is in use by another copy of AutoIngest',
    'learning-off': 'Photographer learning is switched off — no camera-based suggestions',
    'body-matching-unavailable': 'Camera bodies cannot be matched on this computer',
    'registry-unavailable': 'Photographer registry unavailable',
    'model-only': 'Camera body not identified — no photographer suggestion',
    'camera-conflict': 'Conflicting camera information — no photographer suggestion',
    'camera-not-recognised': 'Camera not recognised yet',
    'no-history-for-camera': 'No photographer history for this camera',
    'photographer-not-in-list': 'Suggested photographer is not in the photographer list',
    'no-camera-evidence': 'No camera information on this card',
  };
  /** One short line for the card overview; the expanded view explains in full. */
  function recognitionText(sug) {
    if (!sug || sug.reason === 'assessing') return '';
    const names = sug.candidates.map(c => c.name);
    switch (sug.status) {
      case 'confirmed': return `Camera confirmed: ${names[0]}`;
      case 'observed': return `Camera seen with ${names[0]} · unconfirmed`;
      case 'multiple': return `Camera shared by ${names.length} photographers`;
      default: return RECOG_SHORT[sug.reason] || 'Photographer not recognised from camera';
    }
  }
  /** Compact wording for the passing states (the expanded view explains in full). */
  const RECOG_SHORT = {
    'registry-starting': 'Checking camera history…',
    'keychain-waiting': 'Waiting for Keychain access…',
    'keychain-helper-failed': 'Camera key unavailable — retrying',
  };

  /** One line for the card overview (the expanded view shows the full progress). */
  function dumpResultText(op) {
    if (op.state === 'refused' || op.state === 'cancelled') return DUMP_REASONS[op.reason] || 'The import did not run.';
    if (op.state === 'pending' && op.stage === 'queued') return 'Queued — starts when the card being copied now has finished copying.';
    if (op.state === 'pending' && op.sourceReleased) return 'Imported and verified — metadata is being written in the background. The card can be ejected.';
    if (op.state === 'pending') return 'Event Dump import in progress…';
    const t = op.totals || { files: {} };
    const head = op.state === 'completed' ? 'Imported' : op.state === 'failed' ? 'Import failed' : 'Imported with issues';
    return `${head}: ${plural(t.files.copied || 0, 'file')} (${window.ImportProgress.bytes(t.copiedBytes || 0)})${t.files.skipped ? ` · ${t.files.skipped.toLocaleString()} skipped` : ''}${t.files.failed ? ` · ${t.files.failed.toLocaleString()} failed` : ''}.`;
  }

  // ── Compact: card rows ────────────────────────────────────────────────────

  function renderSummary(row, sourceId, s, handoffPending, d) {
    const dateSelect = row.querySelector('.date-select');
    syncSelect(dateSelect, s.options.map(o => [o.date, optionLabel(o)]), s.selection.date);
    dateSelect.onchange = () => { api.selectDate(sourceId, dateSelect.value, s.selection.untilTime); };

    const midnight = row.querySelector('.midnight-select');
    syncSelect(midnight, [['', 'No'], ...s.afterMidnightOptions.map(t => [t, `Until ${t}`])], s.selection.untilTime || '');
    midnight.onchange = () => { api.selectDate(sourceId, s.selection.date, midnight.value || null); };

    const isToday = s.selection.date === s.today;
    const day = isToday ? 'today' : `on ${formatDate(s.selection.date)}`;
    const extra = s.selection.untilTime ? ` and after midnight until ${s.selection.untilTime}` : '';
    row.querySelector('.selected-num').textContent = s.counts.selected.toLocaleString();
    row.querySelector('.selected-caption').textContent = `${s.counts.selected === 1 ? 'file' : 'files'} captured ${day}${extra}`;
    row.querySelector('.selected-breakdown').textContent = breakdownText(s.selectedBreakdown);
    row.querySelector('.import-status').textContent = importStatusText(d);
    renderHero(row.querySelector(".hero-count"), d ? d.counts.selectedNew : s.counts.selected);
    const recog = row.querySelector('.recog');
    const rt = recognitionText(d && d.suggestion);
    recog.hidden = !rt;
    recog.querySelector('.recog-text').textContent = rt;
    recog.dataset.status = d && d.suggestion ? d.suggestion.status : '';

    row.querySelector('.earlier-count').textContent = s.counts.earlier.toLocaleString();
    row.querySelector('.later-count').textContent = s.counts.later.toLocaleString();
    row.querySelector('.later-bucket').hidden = s.counts.later === 0;
    row.querySelector('.uncertain-count').textContent = s.counts.uncertain.toLocaleString();
    row.querySelector('.earlier-count').parentElement.hidden = s.counts.earlier === 0;
    row.querySelector('.uncertain-count').parentElement.hidden = s.counts.uncertain === 0;
    row.querySelector('.buckets').hidden = s.counts.earlier + s.counts.later + s.counts.uncertain === 0;

    const note = row.querySelector('.assess-note');
    note.textContent = notesText(s);
    note.hidden = !note.textContent;

    const suggestion = row.querySelector('.suggestion');
    suggestion.hidden = !s.suggestion;
    if (s.suggestion) {
      row.querySelector('.suggestion-text').textContent =
        `No files from today. Most files are from ${formatDate(s.suggestion.date)} (${s.suggestion.count.toLocaleString()}).`;
      const use = row.querySelector('.use-suggestion');
      use.textContent = `Show ${formatDate(s.suggestion.date)}`;
      use.onclick = () => { api.selectDate(sourceId, s.suggestion.date, null); };
    }

    const reviewSelected = row.querySelector('.review-selected');
    reviewSelected.disabled = handoffPending || s.counts.selected === 0;
    reviewSelected.onclick = () => { api.reviewSelected(sourceId); };
    const reviewEarlier = row.querySelector('.review-earlier');
    reviewEarlier.disabled = handoffPending || s.counts.earlier + s.counts.later + s.counts.uncertain === 0;
    reviewEarlier.onclick = () => { api.reviewEarlier(sourceId); };

    const dumpBtn = row.querySelector('.event-dump-btn');
    dumpBtn.disabled = !d;
    dumpBtn.onclick = () => { api.setView('expanded', sourceId); };
    // An Event Dump result stays visible in the overview after going back to it.
    const last = row.querySelector('.dump-last');
    const op = d && d.op;
    last.hidden = !op;
    last.textContent = op ? (op.state === 'pending' ? dumpResultText(op) : `Last Event Dump — ${dumpResultText(op)}`) : '';
    last.dataset.state = op ? op.state : '';
  }

  function cameraRow({ name, count, badge, status }) {
    const li = document.createElement('li');
    li.className = 'camera-row';
    li.dataset.status = status;
    const n = document.createElement('span');
    n.className = 'camera-name';
    n.textContent = name;
    n.title = name;
    const c = document.createElement('span');
    c.className = 'camera-count';
    c.textContent = status === 'pending' ? '' : plural(count, 'file');
    li.append(n, c);
    if (badge) {
      const b = document.createElement('span');
      b.className = 'camera-badge';
      b.textContent = badge;
      li.append(b);
    }
    return li;
  }

  function cameraItems(cams) {
    const items = cams.cameras.map(c => ({
      name: c.bodyLabel ? `${c.display} · Body ${c.bodyLabel}` : c.display,
      count: c.files,
      badge: c.status === 'body-identified' ? 'Body identified' : 'Body not identified',
      status: c.status,
    }));
    if (cams.unknownFiles) items.push({ name: 'Unknown camera', count: cams.unknownFiles, badge: null, status: 'unknown' });
    if (cams.conflictFiles) items.push({ name: 'Conflicting camera information', count: cams.conflictFiles, badge: 'Not assigned', status: 'conflict' });
    return items;
  }

  /** Q3: cameras on the card — names, counts and body status from main; never serials. */
  function renderCameras(row, sourceId, cams, identifying) {
    const box = row.querySelector('.cameras');
    box.hidden = !cams && !identifying;
    if (!cams) {
      if (identifying) {
        row.querySelector('.cameras-heading').textContent = 'Cameras';
        row.querySelector('.camera-list').replaceChildren(cameraRow({ name: 'Identifying cameras…', count: 0, badge: null, status: 'pending' }));
        row.querySelector('.cameras-more').hidden = true;
      }
      return;
    }
    const items = cameraItems(cams);
    const head = row.querySelector('.cameras-heading');
    head.textContent = cams.cameras.length === 1 ? 'Camera' : `Cameras (${cams.cameras.length})`;
    const expanded = expandedCameras.has(sourceId);
    const visible = expanded ? items : items.slice(0, CAMERAS_SHOWN);
    row.querySelector('.camera-list').replaceChildren(...visible.map(cameraRow));
    const more = row.querySelector('.cameras-more');
    more.hidden = items.length <= CAMERAS_SHOWN;
    more.textContent = expanded ? 'Show fewer' : `+${items.length - CAMERAS_SHOWN} more`;
    more.onclick = () => {
      if (expandedCameras.has(sourceId)) expandedCameras.delete(sourceId); else expandedCameras.add(sourceId);
      renderCameras(row, sourceId, cams);
    };
  }

  function renderAssessment(row, src) {
    const a = src.assessment;
    const progress = row.querySelector('.assess-progress');
    const result = row.querySelector('.assess-result');
    const error = row.querySelector('.assess-error');
    const notice = row.querySelector('.assess-notice');

    const working = !a || ['pending', 'scanning', 'reading', 'identifying', 'paused'].includes(a.state);
    progress.hidden = !working;
    if (working) {
      row.querySelector('.progress-text').textContent = a ? progressText(a) : 'Waiting to check capture dates…';
      const p = a && a.state === 'identifying' ? a.identifyProgress : a && a.progress;
      const pct = p && p.total ? Math.round((p.done / p.total) * 100) : 0;
      row.querySelector('.progress-bar').style.width = `${pct}%`;
    }
    error.hidden = !(a && a.state === 'error');
    error.textContent = a && a.state === 'error' ? (a.error || 'The card could not be read.') : '';
    result.hidden = !(a && a.summary);
    renderCameras(row, src.sourceId, a && a.cameras, !!(a && a.summary && a.state === 'identifying'));
    if (a && a.summary) renderSummary(row, src.sourceId, a.summary, !!a.handoffPending, a.dump);
    // Review handoff: pending / completed / refused / cancelled / failed, from main.
    notice.hidden = !(a && a.handoff);
    notice.textContent = a && a.handoff ? a.handoff.message : '';
    notice.dataset.state = a && a.handoff ? a.handoff.state : '';
  }

  // ── Card state, Eject Card and Source Cleanup (companion workflow stabilization) ──

  /** One honest state per card, from main's real source I/O and import stage. */
  function cardState(src) {
    const a = src.assessment || {};
    const op = a.dump && a.dump.op;
    const ej = a.eject;
    if (ej && ej.state === 'ejecting') return ['ejecting', 'Ejecting…'];
    const live = a.importOp || (op && op.state === 'pending' && !op.sourceReleased ? op : null);
    if (live && live.cancelling) return ['busy', 'Cancelling'];
    if (live && live.paused) return ['attention', 'Paused'];
    if (live && live.kind === 'multi') {
      if (live.stage === 'queued') return ['queued', live.queuePosition > 1 ? `Queued · #${live.queuePosition}` : 'Queued'];
      return live.stage === 'finalizing' ? ['verifying', 'Verifying Source Transfer'] : ['importing', 'Importing'];
    }
    if (op && op.state === 'pending' && !op.sourceReleased) {
      if (op.stage === 'queued') return ['queued', op.queuePosition > 1 ? `Queued · #${op.queuePosition}` : 'Queued'];
      if (op.stage === 'copying') return ['importing', 'Importing'];
      if (op.stage === 'finalizing') return ['verifying', 'Verifying Source Transfer'];
      if (op.stage === 'waiting-decision') return ['attention', 'Needs Attention'];
      return ['preparing', 'Preparing'];
    }
    if (a.sourceBusy) return ['importing', 'Importing'];   // e.g. a Divide Between Events import
    if (a.cleanup && a.cleanup.state === 'running') return ['busy', 'Cleaning Up'];
    if (op && (op.state === 'failed' || op.state === 'partial')) return ['attention', 'Needs Attention'];
    if (ej && ej.eligible && (op && op.sourceReleased)) return ['eject', op.state === 'pending' ? 'Metadata Queued · Ready to Eject' : 'Ready to Eject'];
    if (!a.summary) return ['preparing', 'Preparing'];
    return ['ready', 'Ready'];
  }

  function renderChip(chip, src) {
    const [state, text] = cardState(src);
    chip.hidden = false;
    chip.dataset.state = state;
    chip.textContent = text;
  }

  /** Eject Card button + its result line, for one card. */
  function renderEject(btn, msg, src) {
    const ej = (src.assessment || {}).eject || null;
    btn.hidden = !ej;
    if (!ej) { msg.hidden = true; return; }
    if (!ej.supported) {
      btn.disabled = true;
      btn.title = ej.message;
      msg.hidden = true;
      return;
    }
    btn.disabled = !ej.eligible || ej.state === 'ejecting';
    btn.textContent = ej.state === 'ejecting' ? 'Ejecting…' : 'Eject Card';
    btn.title = ej.eligible ? 'Eject this card safely (only this card)' : ej.message;
    const show = ej.state === 'busy' || ej.state === 'refused' || ej.state === 'failed';
    msg.hidden = !show;
    msg.textContent = show ? ej.message : '';
    msg.dataset.state = ej.state;
    btn.onclick = async () => {
      btn.disabled = true;
      const r = await api.ejectCard(src.sourceId);
      if (r && !r.ok) { msg.hidden = false; msg.textContent = r.message || 'Ejection Failed'; msg.dataset.state = r.state || 'failed'; }
    };
  }

  /** Inline Source Cleanup review for one card (the main window's EQI-4 engine; counts and reasons only). */
  const cleanupMethod = new Map();   // sourceId → 'trash' | 'delete' (the operator's choice in this review)
  // Confirmation boxes survive re-renders (the popup re-renders while other cards copy): sourceId → method → reviewId.
  const cleanupAck = new Map();
  const acked = (id, m, rid) => !!(cleanupAck.get(id) && cleanupAck.get(id)[m] === rid && rid);
  const setAck = (id, m, rid, on) => { const v = { ...(cleanupAck.get(id) || {}) }; v[m] = on ? rid : null; cleanupAck.set(id, v); };
  function renderCleanup(btn, host, src) {
    const c = (src.assessment || {}).cleanup;
    btn.hidden = !c;
    if (!c) { host.hidden = true; host.replaceChildren(); host.dataset.state = 'idle'; return; }   // closed: no stale state
    const id = src.sourceId;
    btn.disabled = c.state === 'reviewing' || c.state === 'running';
    btn.textContent = c.state === 'reviewing' ? 'Checking…' : 'Clean Up Source…';
    btn.onclick = () => { api.cleanupReview(id); };
    host.hidden = c.state === 'idle';
    if (host.hidden) { host.replaceChildren(); host.dataset.state = 'idle'; return; }
    const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
    const parts = [el('p', 'scx-title', 'Clean Up Source')];
    const close = () => { const b = el('button', 'btn btn-quiet btn-small', 'Close'); b.type = 'button'; b.onclick = () => api.cleanupClose(id); return b; };
    if (c.state === 'reviewing') {
      const p = c.progress && c.progress.total ? ` ${c.progress.done.toLocaleString()} of ${plural(c.progress.total, 'file')}` : '';
      parts.push(el('p', 'scx-line', `Verifying imported files against their archive copies…${p}`));
    } else if (c.state === 'refused') {
      for (const b of c.blockers) parts.push(el('p', 'scx-block', b));
      const row = el('div', 'scx-actions'); row.append(close()); parts.push(row);
    } else if (c.state === 'review') {
      const n = c.counts || { eligibleFiles: 0, eligibleAssets: 0, eligibleBytes: 0, excluded: 0, unimported: 0 };
      const size = window.ImportProgress.bytes(n.eligibleBytes);
      parts.push(el('p', 'scx-line scx-main', n.eligibleFiles
        ? `${plural(n.eligibleAssets, 'photo')} (${plural(n.eligibleFiles, 'file')}, ${size}) verified in the archive.`
        : 'Nothing on this card can be cleaned up yet.'));
      const bd = c.breakdown;
      const bdText = bd ? [['raw', 'RAW'], ['jpeg', 'JPEG'], ['xmp', 'XMP'], ['video', 'video']].filter(([k]) => bd[k]).map(([k, l]) => `${bd[k].toLocaleString()} ${l}`).join(' · ') : '';
      if (n.eligibleFiles && bdText) parts.push(el('p', 'scx-line', bdText));
      const stays = [];
      if (n.excluded) stays.push(`${plural(n.excluded, 'imported file')} kept`);
      if (n.unimported) stays.push(`${plural(n.unimported, 'file')} not imported by AutoIngest — kept`);
      if (stays.length) parts.push(el('p', 'scx-line', stays.join(' · ')));
      if (c.reasons && c.reasons.length) {
        const ul = el('ul', 'scx-reasons');
        for (const r of c.reasons) ul.append(el('li', null, `${r.count.toLocaleString()} · ${r.reason}`));
        parts.push(ul);
      }
      for (const b of c.blockers) parts.push(el('p', 'scx-block', b));
      const can = n.eligibleFiles > 0 && !c.blockers.length;
      const row = el('div', 'scx-actions');
      if (!can) { row.append(close()); parts.push(row); host.dataset.state = c.state; host.replaceChildren(...parts); return; }
      const trashOk = !c.trash || c.trash.ok;
      const delOk = !!(c.remove && c.remove.ok);
      // Move to Trash is the default; Delete Permanently must be chosen deliberately (never preselected).
      let method = cleanupMethod.get(id) || (trashOk ? 'trash' : null);
      if (method === 'delete' && !delOk) method = trashOk ? 'trash' : null;
      const choices = el('div', 'scx-methods');
      choices.setAttribute('role', 'radiogroup');
      choices.setAttribute('aria-label', 'Cleanup method');
      const option = (value, title, body, ok, why) => {
        const lab = el('label', `scx-method scx-method-${value}`);
        lab.dataset.selected = method === value ? 'yes' : '';
        const radio = document.createElement('input');
        radio.type = 'radio'; radio.name = `scx-method-${id}`; radio.value = value; radio.checked = method === value; radio.disabled = !ok;
        radio.onchange = () => { cleanupMethod.set(id, value); cleanupAck.delete(id); renderCleanup(btn, host, src); };
        const text = el('span', 'scx-method-text');
        text.append(el('span', 'scx-method-title', title), el('span', 'scx-method-body', ok ? body : why));
        lab.append(radio, text);
        if (!ok) lab.dataset.disabled = 'yes';
        return lab;
      };
      choices.append(
        option('trash', 'Move to Trash (Recommended)', 'Recoverable with Finder → Put Back. The files keep using card space until the card\'s Trash is emptied.', trashOk, (c.trash && c.trash.reason) || 'The Trash is not available on this card.'),
        option('delete', 'Delete Permanently', 'Frees the card space now. Cannot be restored with Trash or Put Back.', delOk, (c.remove && c.remove.reason) || 'Not available for this card.'));
      parts.push(choices);
      if (method === 'trash') {
        const lab = el('label', 'scx-confirm');
        const box = document.createElement('input'); box.type = 'checkbox';
        box.checked = acked(id, 'trash', c.reviewKey);
        lab.append(box, document.createTextNode(' Move these files to the card\'s Trash (recoverable with Put Back)'));
        parts.push(lab);
        const go = el('button', 'btn btn-primary btn-small', `Move ${plural(n.eligibleFiles, 'File', 'Files')} to Trash`); go.type = 'button';
        go.disabled = !box.checked;
        box.onchange = () => { setAck(id, 'trash', c.reviewKey, box.checked); go.disabled = !box.checked; };
        go.onclick = () => { go.disabled = true; cleanupMethod.delete(id); cleanupAck.delete(id); api.cleanupRun(id, 'trash'); };
        row.append(close(), go);
      } else if (method === 'delete') {
        // The irreversible confirmation: everything the operator needs to decide, then an unchecked box and
        // the destructive button. No timer, no automatic confirmation.
        const box = el('div', 'scx-danger');
        box.setAttribute('role', 'alertdialog');
        box.setAttribute('aria-label', 'Permanently delete imported source files');
        box.append(el('p', 'scx-danger-title', 'Permanently Delete Imported Source Files?'));
        const dl = el('dl', 'scx-danger-facts');
        const fact = (k, v) => { dl.append(el('dt', null, k), el('dd', null, v)); };
        fact('Card', c.label || src.label || 'Memory card');
        fact('Files', `${n.eligibleFiles.toLocaleString()} (${size})`);
        if (bdText) fact('Types', bdText);
        fact('Excluded', n.excluded || n.unimported ? `${plural(n.excluded + n.unimported, 'file')} kept on the card (reasons above)` : 'None');
        box.append(dl);
        box.append(el('p', 'scx-line', 'Every file listed has a verified copy in the archive (complete content check). Each file is checked again just before it is deleted; anything that no longer matches is kept.'));
        box.append(el('p', 'scx-danger-warn', 'These files cannot be restored using Trash or Put Back, and AutoIngest cannot recover them.'));
        const lab = el('label', 'scx-confirm');
        const ack = document.createElement('input'); ack.type = 'checkbox';
        ack.checked = acked(id, 'delete', c.reviewKey);
        lab.append(ack, document.createTextNode(' I understand these files will be permanently deleted from this card'));
        box.append(lab);
        parts.push(box);
        const go = el('button', 'btn btn-danger btn-small', 'Delete Permanently'); go.type = 'button';
        go.disabled = !ack.checked;
        ack.onchange = () => { setAck(id, 'delete', c.reviewKey, ack.checked); go.disabled = !ack.checked; };
        go.onclick = () => { if (!ack.checked) return; go.disabled = true; cleanupMethod.delete(id); cleanupAck.delete(id); api.cleanupRun(id, 'delete', true); };
        const back = el('button', 'btn btn-quiet btn-small', 'Cancel'); back.type = 'button';
        back.onclick = () => { cleanupMethod.delete(id); cleanupAck.delete(id); api.cleanupClose(id); };
        row.append(back, go);
      } else row.append(close());
      parts.push(row);
    } else if (c.state === 'running') {
      const p = c.progress || { done: 0, total: 0 };
      const del = c.method === 'delete';
      const bytes = window.ImportProgress.bytes;
      parts.push(el('p', 'scx-line scx-main', p.status === 'confirming'
        ? 'Confirming the last files in the card\'s Trash…'
        : `${del ? 'Permanently deleting' : 'Moving to the card\'s Trash'} — ${p.done.toLocaleString()} of ${plural(p.total, 'file')}`));
      const facts = [];
      if (p.bytesTotal) facts.push(`${bytes(p.bytes || 0)} of ${bytes(p.bytesTotal)}`);
      if (p.elapsedMs != null) facts.push(`${Math.max(1, Math.round(p.elapsedMs / 1000))} s`);
      if (p.kept) facts.push(`${p.kept.toLocaleString()} kept`);
      if (p.failed) facts.push(`${p.failed.toLocaleString()} failed`);
      if (p.unconfirmed) facts.push(`${p.unconfirmed.toLocaleString()} not confirmed yet`);
      if (facts.length) parts.push(el('p', 'scx-line', facts.join(' · ')));
    } else if (c.state === 'done') {
      // Each disposition separately (RC.15.1) — a file that left the card is never reported as "0 moved", and is
      // never reported as moved unless it was found in the Trash.
      const m = c.summary || {};
      const del = c.method === 'delete';
      const bytes = window.ImportProgress.bytes;
      const secs = c.elapsedMs ? ` in ${Math.max(1, Math.round(c.elapsedMs / 1000))} s` : '';
      if (del) parts.push(el('p', 'scx-line scx-main', m.deleted
        ? `Successfully deleted permanently: ${plural(m.deleted, 'file')} (${bytes(m.deletedBytes || m.bytes || 0)} freed on the card)${secs}.`
        : 'No file was permanently deleted.'));
      else if (m.trashed) parts.push(el('p', 'scx-line scx-main', `Moved to the card's Trash and confirmed: ${plural(m.trashed, 'file')} (${bytes(m.trashedBytes || m.bytes || 0)})${secs}.`));
      else if (!m.unconfirmed) parts.push(el('p', 'scx-line scx-main', 'No file was moved to the Trash.'));
      if (m.unconfirmed) {
        parts.push(el('p', 'scx-block', `${plural(m.unconfirmed, 'file')} left the card but could not be confirmed in its Trash. AutoIngest did not move or delete them again.`));
        parts.push(el('p', 'scx-line', 'Open the card\'s Trash in Finder (Put Back restores a file), or Check again. Do not erase the card until they are accounted for.'));
      }
      if (m.failed) {
        const fails = Array.isArray(c.failures) ? c.failures : [];
        if (!fails.length) parts.push(el('p', 'scx-block', `${plural(m.failed, 'file')} could not be ${del ? 'deleted' : 'moved'} — still on the card.`));
        for (const k of fails) parts.push(el('p', 'scx-block', `${plural(k.count, 'file')} could not be ${del ? 'deleted' : 'moved'} — still on the card (${String(k.reason).replace(/\.$/, '')}).`));
      }
      if (m.notRemoved) {
        // the exact reason(s) each file stayed (RC.14 hotfix) — e.g. its archive copy is still receiving metadata
        const kept = Array.isArray(c.kept) ? c.kept : [];
        if (!kept.length) parts.push(el('p', 'scx-line', `${plural(m.notRemoved, 'file')} kept on the card.`));
        for (const k of kept) parts.push(el('p', 'scx-line', `${plural(k.count, 'file')} kept on the card — ${String(k.reason).replace(/\.$/, '')}.`));
      }
      if (m.attention) parts.push(el('p', 'scx-block', `${plural(m.attention, 'file')} need attention — check the card in Finder.`));
      parts.push(el('p', 'scx-line', del
        ? 'Permanently deleted files cannot be restored by AutoIngest, Trash or Put Back. Their verified copies are in the archive.'
        : 'Finder → the card\'s Trash → Put Back restores a file. Empty the Trash to free the space.'));
      const row = el('div', 'scx-actions');
      if (c.canCheckAgain) {
        const again = el('button', 'btn btn-small', c.checking ? 'Checking…' : 'Check again');
        again.type = 'button'; again.disabled = !!c.checking;
        again.onclick = () => { again.disabled = true; api.cleanupCheckAgain(id); };
        row.append(again);
      }
      row.append(close()); parts.push(row);
    }
    host.dataset.state = c.state;
    host.replaceChildren(...parts);
  }

  /**
   * Bottom metadata status bar (below Quit AutoIngest): ONE compact line from the one metadata queue.
   * Click → the existing Metadata Management. The chevron lists menu-bar imports, queued cards and recent
   * ejections. A failure stays "Requires Attention" until Metadata Management is opened.
   */
  const bgOpen = { v: false };
  function metadataLine(m, items) {
    const pendingOps = items.filter(b => b.state === 'pending');
    const failedOps = items.filter(b => b.state === 'completed-with-errors' || b.state === 'failed' || b.state === 'partial');
    // The metadata queue's own failed batches — stays until the operator opens Metadata Management from this bar
    // (a later successful batch never clears it). Each job's own outcome stays listed in the details.
    const attention = m ? m.attention > 0 : failedOps.length > 0;
    if (m && m.active > 0) {
      // A batch writing without its crash-recovery record: say so until it finishes (it then stays Requires Attention).
      const extra = [m.queued ? `${plural(m.queued, 'batch', 'batches')} queued` : '', m.unprotected ? 'recovery record not saved — keep AutoIngest open' : '', attention ? 'Requires Attention' : ''].filter(Boolean);
      return { text: `Metadata: Writing — ${m.done.toLocaleString()}/${m.total.toLocaleString()}${extra.length ? ` · ${extra.join(' · ')}` : ''}`, state: attention || m.unprotected ? 'attention' : 'writing' };
    }
    if (m && m.queued > 0) return { text: `Metadata: ${plural(m.queued, 'batch', 'batches')} queued${attention ? ' · Requires Attention' : ''}`, state: attention ? 'attention' : 'queued' };
    if (pendingOps.length) return { text: 'Metadata: Finishing…', state: 'writing' };
    if (m && m.interrupted && m.interrupted.length) return { text: 'Metadata: Requires Attention — an earlier import may be incomplete', state: 'attention' };
    if (attention) return { text: 'Metadata: Requires Attention', state: 'attention' };
    if ((m && m.ran) || items.length) return { text: 'Metadata: Complete', state: 'done' };
    return null;
  }
  function renderBackground(snapshot) {
    const bg = $('bg');
    const items = snapshot.background || [];
    const queue = snapshot.queue || [];
    const ejects = snapshot.ejectNotices || [];
    const line = metadataLine(snapshot.metadata || null, items);
    bg.hidden = !line && !queue.length && !ejects.length;
    if (bg.hidden) return;
    const head = [line ? line.text : 'Metadata: Idle'];
    if (queue.length) head.push(`${plural(queue.length, 'card')} queued`);
    $('bg-text').textContent = head.join(' · ');
    bg.dataset.state = line ? line.state : 'done';
    $('bg-bar').onclick = () => { api.openMetadataManagement(); };
    const more = $('bg-more');
    const interrupted = (snapshot.metadata && snapshot.metadata.interrupted) || [];
    const markerNotSaved = (snapshot.metadata && snapshot.metadata.markerNotSaved) || [];
    const hasDetails = items.length + queue.length + ejects.length + interrupted.length + markerNotSaved.length > 0;
    more.hidden = !hasDetails;
    more.setAttribute('aria-expanded', bgOpen.v && hasDetails ? 'true' : 'false');
    more.onclick = () => { bgOpen.v = !bgOpen.v; renderBackground(snap); };
    const ul = $('bg-list');
    ul.hidden = !(bgOpen.v && hasDetails);
    const li = (text, state) => { const e = document.createElement('li'); e.textContent = text; e.dataset.state = state; return e; };
    const META_DONE = { completed: 'metadata written', 'completed-with-errors': 'metadata needs attention — see Metadata Audit', partial: 'partly imported — open AutoIngest', failed: 'import failed — open AutoIngest', cancelled: 'cancelled' };
    // An earlier session's batch that wrote without a recovery record and did not finish cleanly: stays until the
    // operator dismisses it here (opening Metadata Management or a later successful batch does not clear it).
    // Dismissing records only that the notice was read — never that an audit passed.
    const interruptedItem = (n) => {
      const why = n.outcome === 'failed'
        ? `${plural(n.failed || 0, 'file')} failed and it had no recovery record, so they will not be retried by itself`
        : 'AutoIngest quit before it finished and it had no recovery record';
      const e = li(`${n.eventId || 'An earlier import'} — metadata may be incomplete: ${why}. Run Metadata Audit for this event before dismissing. `, 'attention');
      const btn = document.createElement('button');
      btn.type = 'button'; btn.className = 'bg-dismiss'; btn.textContent = 'Dismiss notice';
      btn.onclick = async (ev) => { ev.stopPropagation(); btn.disabled = true; const r = await api.dismissRecoveryNotice(n.batchId); if (!r || !r.ok) btn.disabled = false; };
      e.appendChild(btn);
      return e;
    };
    ul.replaceChildren(
      ...interrupted.map(interruptedItem),
      ...markerNotSaved.map(n => li(`${n.eventId || 'This import'} — the restart notice for this import could not be saved to disk, so if AutoIngest quits before its metadata finishes the next launch cannot report it. ${n.finished ? 'If AutoIngest quit since, run' : 'Keep AutoIngest open; if it quits, run'} Metadata Audit for this event.`, 'attention')),
      ...items.map(b => li(`${b.sourceLabel} → ${b.events.map(e => e.eventId).join(', ')} · ${b.state === 'pending' ? `metadata ${b.metadata.done.toLocaleString()}/${b.metadata.total.toLocaleString()}` : (META_DONE[b.state] || b.state)}${b.recoveryUnprotected ? ' · recovery record was not saved' : ''}`, b.recoveryUnprotected ? 'attention' : b.state)),
      ...queue.map(q => li(`${q.sourceLabel} · queued #${q.position} → ${q.events.join(', ')}`, 'queued')),
      ...ejects.map(e => li(`${e.label} — ${e.message}`, 'ejected')));
  }

  /** Pause / Resume / Cancel — always ONE card's import. */
  function controlImport(sourceId, action) {
    const fn = action === 'pause' ? api.importPause : action === 'resume' ? api.importResume : api.importCancel;
    return fn(sourceId);
  }

  /** This card's own copy (parallel imports): progress and its controls, in the card list. */
  function renderCardImport(host, src) {
    const op = (src.assessment || {}).importOp || null;
    window.ImportProgress.render(host, op, {
      compact: true,
      onDecide: (choice) => api.importDecision(src.sourceId, choice),
      onControl: (action) => controlImport(src.sourceId, action),
    });
  }

  function rowFor(src) {
    let row = rows.get(src.sourceId);
    if (!row) {
      row = rowTemplate.content.firstElementChild.cloneNode(true);
      row.dataset.sourceId = src.sourceId;
      rows.set(src.sourceId, row);
    }
    row.querySelector('.card-label').textContent = src.label;
    row.querySelector('.card-disambiguator').textContent = src.labelCollision && src.disambiguator ? src.disambiguator : '';
    renderChip(row.querySelector('.card-chip'), src);
    renderCardImport(row.querySelector('.card-ip'), src);
    renderEject(row.querySelector('.eject-btn'), row.querySelector('.eject-msg'), src);
    renderCleanup(row.querySelector('.cleanup-btn'), row.querySelector('.scx'), src);
    renderAssessment(row, src);
    return row;
  }

  function renderCompact(sources) {
    heading.textContent = headingText(sources.length);
    empty.hidden = sources.length !== 0;
    list.hidden = sources.length === 0;
    const live = new Set(sources.map(s => s.sourceId));
    for (const [id, row] of rows) {
      if (!live.has(id)) { row.remove(); rows.delete(id); expandedCameras.delete(id); }
    }
    const ordered = sources.map(rowFor);
    // Re-append only when the order actually changed, keeping focus inside a row.
    if (ordered.some((row, i) => list.children[i] !== row) || list.children.length !== ordered.length) {
      list.replaceChildren(...ordered);
    }
  }

  // ── Expanded: Event Dump for one card ─────────────────────────────────────

  const xp = {
    phInput: $('xp-ph-input'), phList: $('xp-ph-list'),
    picker: $('xp-picker'), pickerSearch: $('xp-picker-search'), pickerList: $('xp-picker-list'),
    pickerEvents: null, pickerChoice: null,
  };

  function currentSource() {
    const v = snap && snap.view;
    if (!v || (v.mode !== 'expanded' && v.mode !== 'divide')) return null;
    return (snap.sources || []).find(s => s.sourceId === v.sourceId) || null;
  }

  // The shared photographer combobox (photographerCombo.js) — the same one Divide Between Events uses.
  const xpCombo = window.PhotographerCombo.attachPhotographerCombo({
    input: xp.phInput, list: xp.phList, idPrefix: 'ph-opt',
    getNames: () => ((snap && snap.dump) || { photographers: [] }).photographers,
    onChoose: (name) => {
      const src = currentSource();
      if (src) api.setDumpOptions(src.sourceId, { photographer: name });
    },
  });
  function closePhotographerList() { xpCombo.close(); }

  function choosePhotographer(name) {
    const src = currentSource();
    if (!src) return;
    closePhotographerList();
    xp.phInput.value = name;
    api.setDumpOptions(src.sourceId, { photographer: name });
  }

  // One-click event picker (companion-owned).
  async function openEventPicker() {
    xp.picker.hidden = false;
    xp.pickerChoice = null;
    $('xp-picker-use').disabled = true;
    xp.pickerSearch.value = '';
    setPickerNote('Loading events…');
    xp.pickerList.replaceChildren();
    const res = await api.listEvents();
    if (!res || !res.ok) {
      setPickerNote(DUMP_REASONS[res && res.reason] || 'The events could not be listed.');
      return;
    }
    xp.pickerEvents = res;
    setPickerNote(res.events.length ? '' : 'No events in this collection yet — use Create New Event.');
    renderPickerList();
    xp.pickerSearch.focus();
  }

  function setPickerNote(text) {
    const n = $('xp-picker-note');
    n.textContent = text;
    n.hidden = !text;
  }

  function renderPickerList() {
    const res = xp.pickerEvents;
    if (!res) return;
    const q = xp.pickerSearch.value.trim().toLowerCase();
    const items = res.events.filter(e => !q || e.folderName.toLowerCase().includes(q)).map(e => {
      const li = document.createElement('li');
      li.className = 'picker-item';
      li.dataset.folder = e.folderName;
      li.setAttribute('role', 'option');
      li.tabIndex = 0;
      const name = document.createElement('span');
      name.className = 'picker-name';
      name.textContent = e.folderName;
      li.append(name);
      if (e.folderName === res.active) {
        const tag = document.createElement('span');
        tag.className = 'picker-tag';
        tag.textContent = 'Current';
        li.append(tag);
      }
      const selected = xp.pickerChoice === e.folderName;
      li.setAttribute('aria-selected', selected ? 'true' : 'false');
      const pick = () => { xp.pickerChoice = e.folderName; $('xp-picker-use').disabled = false; renderPickerList(); };
      li.addEventListener('click', pick);
      li.addEventListener('keydown', (k) => { if (k.key === 'Enter' || k.key === ' ') { k.preventDefault(); pick(); } });
      li.addEventListener('dblclick', () => { pick(); useChosenEvent(); });
      return li;
    });
    xp.pickerList.replaceChildren(...items);
  }

  function closeEventPicker() {
    xp.picker.hidden = true;
    xp.pickerEvents = null;
    xp.pickerChoice = null;
  }

  async function useChosenEvent() {
    if (!xp.pickerChoice) return;
    $('xp-picker-use').disabled = true;
    setPickerNote('Selecting…');
    const res = await api.chooseEvent(xp.pickerChoice);
    if (res && res.state === 'completed') { closeEventPicker(); return; }
    setPickerNote(DUMP_REASONS[res && res.reason] || 'That event could not be selected.');
    $('xp-picker-use').disabled = false;
  }

  xp.pickerSearch.addEventListener('input', renderPickerList);
  xp.pickerSearch.addEventListener('keydown', (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeEventPicker(); } });
  $('xp-picker-cancel').addEventListener('click', closeEventPicker);
  $('xp-picker-use').addEventListener('click', useChosenEvent);
  $('xp-change-event').addEventListener('click', openEventPicker);
  $('xp-new-event').addEventListener('click', () => { api.openEventPicker('new'); });

  const txt = (t) => document.createTextNode(t);
  const strong = (t) => { const b = document.createElement('strong'); b.textContent = t; return b; };
  const span = (cls, t) => { const e = document.createElement('span'); e.className = cls; e.textContent = t; return e; };

  /** The canonical name as-is; "<date> _NN-" styled apart. textContent stays the exact name. */
  function renderEventName(el, ev) {
    if (!ev) { el.replaceChildren(txt('No event selected')); el.dataset.empty = 'yes'; return; }
    el.dataset.empty = '';
    const m = /^(\d{4}-\d{2}-\d{2})( _)(\d+)(-)([\s\S]*)$/.exec(ev.eventName);
    if (!m) { el.replaceChildren(txt(ev.eventName)); return; }
    el.replaceChildren(span('ev-date', m[1]), txt(m[2]), span('ev-seq', m[3]), txt(m[4]), span('ev-rest', m[5]));
  }

  function renderEventTags(el, ev) {
    const tags = [];
    if (ev) {
      const m = /^(\d{4}-\d{2}-\d{2}) _(\d+)-/.exec(ev.eventName);
      if (m) tags.push(['date', m[1]], ['seq', `Event ${m[2]}`]);
      for (const t of ev.types || []) tags.push(['type', t]);
      for (const p of ev.places || []) tags.push(['place', p]);
      if (ev.componentCount > 1) tags.push(['meta', `${ev.componentCount} components`]);
      if (ev.pendingSync) tags.push(['meta', 'Local copy · sync pending']);
    }
    el.replaceChildren(...tags.map(([kind, label]) => { const li = document.createElement('li'); li.dataset.kind = kind; li.textContent = label; return li; }));
    el.hidden = !tags.length;
  }

  /** Camera-based suggestion: offered as buttons — never selected without the operator. */
  function renderCameraSuggestion(sug, chosen, lock) {
    const box = $('xp-ph-camera');
    const choices = $('xp-ph-camera-choices');
    const show = !!sug && sug.reason !== 'assessing';
    box.hidden = !show;
    if (!show) { choices.replaceChildren(); return; }
    box.dataset.status = sug.status;
    const names = sug.candidates.map(c => c.name);
    const text = sug.status === 'confirmed' ? `Camera confirmed for ${names[0]}. Confirm the photographer before importing.`
      : sug.status === 'observed' ? `This camera was used by ${names[0]} before (not confirmed). Check before choosing.`
      : sug.status === 'multiple' ? 'This camera is used by several photographers — choose the right one.'
      : `${RECOG_UNKNOWN[sug.reason] || 'Photographer not recognised from the camera'}. Search the list below.`;
    $('xp-ph-camera-text').textContent = text;
    choices.replaceChildren(...sug.candidates.map(c => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = `btn ${c.name === chosen ? 'btn-secondary' : sug.status === 'confirmed' ? 'btn-primary' : 'btn-secondary'} ph-choice`;
      b.textContent = c.name === chosen ? `✓ ${c.name}` : `Use ${c.name}`;
      b.setAttribute('aria-pressed', c.name === chosen ? 'true' : 'false');
      b.disabled = lock;
      b.onclick = () => choosePhotographer(c.name);
      return b;
    }));
  }

  /** "1448-05-14 _02 · Ziyafat" — the event as a short reference (the full name is shown above). */
  function shortEvent(ev) {
    const m = /^(\d{4}-\d{2}-\d{2} _\d+)-/.exec(ev.eventName);
    if (!m) return ev.eventName;
    const first = (ev.types && ev.types[0]) || ev.eventName.slice(m[0].length).split('-')[0];
    return `${m[1]} · ${first}${ev.types && ev.types.length > 1 ? ' …' : ''}`;
  }

  /** Event / Dump / Photographer, readable; the full canonical path under "Full path". */
  function renderDestination(ev, chosen) {
    const dest = $('xp-dest');
    if (!ev) { dest.replaceChildren(txt('Choose an event to see where the files will go.')); $('xp-dest-full').textContent = ''; return; }
    const sep = () => span('seg-sep', '/');
    const ph = span('seg-ph', chosen || '<photographer>');
    ph.dataset.empty = chosen ? '' : 'yes';
    dest.replaceChildren(span('seg-event', shortEvent(ev)), txt(' '), sep(), txt(' '), span('seg-dump', 'Dump'), txt(' '), sep(), txt(' '), ph);
    dest.title = `${ev.eventName} / Dump / ${chosen || '<photographer>'}`;
    $('xp-dest-full').textContent = `${ev.collectionName} / ${ev.eventName} / Dump / ${chosen || '<photographer>'}`;
  }

  function renderExpanded(src) {
    const a = src.assessment || {};
    const s = a.summary;
    const d = a.dump;
    const g = (snap && snap.dump) || { event: null, photographers: [], lastPhotographer: null };
    $('brand-sub').textContent = 'Event Dump';
    $('xp-card-label').textContent = src.label;
    const cams = a.cameras ? cameraItems(a.cameras).map(c => c.name) : [];
    $('xp-card-meta').textContent = cams.length ? cams.join(' · ') : 'Memory card';

    if (s) {
      const dateSel = $('xp-date');
      syncSelect(dateSel, s.options.map(o => [o.date, optionLabel(o)]), s.selection.date);
      dateSel.onchange = () => { api.selectDate(src.sourceId, dateSel.value, s.selection.untilTime); };
      const day = s.selection.date === s.today ? 'today' : `on ${formatDate(s.selection.date)}`;
      // The new count is the large number beside the card; this line says what it counts.
      $('xp-counts').textContent = `${plural(s.counts.selected, 'file')} captured ${day}${breakdownText(s.selectedBreakdown) ? ` · ${breakdownText(s.selectedBreakdown)}` : ''}`;
      renderHero($("xp-new-num").parentElement, d ? d.counts.selectedNew : s.counts.selected);
      const sub = [];
      if (d && d.counts.selectedImported) sub.push(`${d.counts.selectedImported.toLocaleString()} already imported`);
      if (s.counts.uncertain) sub.push(`${s.counts.uncertain.toLocaleString()} without a reliable date stay on the card`);
      $('xp-counts-sub').textContent = sub.join(' · ');
    }
    // Only THIS card's own source transfer (or a dialog) locks its controls. Another card's import, and
    // metadata written in the background after this card was released, never do.
    const ownTransfer = !!(d && d.op && d.op.state === 'pending' && !d.op.sourceReleased);
    const lock = !!(a.handoffPending || ownTransfer || g.creatorOpen);
    renderEject($('xp-eject'), $('xp-eject-msg'), src);
    renderCleanup($('xp-cleanup'), $('xp-scx'), src);
    $('xp-earlier-row').hidden = !d || d.counts.earlierNew === 0;
    if (d) {
      const earlier = $('xp-earlier');
      earlier.checked = !!d.includeEarlier;
      earlier.disabled = lock;
      earlier.onchange = () => { api.setDumpOptions(src.sourceId, { includeEarlier: earlier.checked }); };
      $('xp-earlier-text').textContent = `Also import ${plural(d.counts.earlierNew, 'new file')} from earlier dates`;
    }

    // Selected event — the complete canonical name, unchanged and wrapping (never truncated);
    // only its date and sequence are styled apart. Types and place come from the event's data.
    renderEventName($('xp-event-name'), g.event);
    renderEventTags($('xp-event-tags'), g.event);
    $('xp-event-coll').textContent = g.event ? `Collection ${g.event.collectionName}` : '';
    $('xp-change-event').textContent = g.event ? 'Change Event' : 'Choose Event';
    // Change / Create event never redirects a running or queued import (each import holds its own plan).
    $('xp-change-event').disabled = !!(a.handoffPending || g.creatorOpen);
    $('xp-new-event').disabled = !!(a.handoffPending || g.creatorOpen);

    // Photographer — the confirmed choice lives in main; typing never replaces it.
    const chosen = (d && d.photographer) || null;
    if (document.activeElement !== xp.phInput && xp.phList.hidden) xp.phInput.value = chosen || '';
    xp.phInput.disabled = lock;
    $('xp-combo').closest('.xp-ph').dataset.chosen = chosen ? 'yes' : '';
    const phState = $('xp-ph-state');
    phState.textContent = chosen ? `✓ ${chosen}` : 'Not chosen yet';
    phState.dataset.empty = chosen ? '' : 'yes';
    renderCameraSuggestion(d && d.suggestion, chosen, lock);
    const last = $('xp-ph-last');
    last.hidden = !g.lastPhotographer || chosen === g.lastPhotographer || !g.photographers.includes(g.lastPhotographer)
      || !!(d && d.suggestion && d.suggestion.candidates.some(c => c.name === g.lastPhotographer));
    if (!last.hidden) {
      const use = $('xp-ph-use-last');
      use.textContent = g.lastPhotographer;
      use.disabled = lock;
      use.onclick = () => choosePhotographer(g.lastPhotographer);
    }

    renderDestination(g.event, chosen);

    // Pinned action. EQI-2.1: while an import runs, the structured progress replaces the button.
    const op = d && d.op;
    const pending = ownTransfer;
    const btn = $('xp-import');
    const ready = !!(d && d.ready && g.event && d.photographer && d.counts.toImport > 0);
    btn.hidden = pending;
    btn.disabled = lock || !ready;
    // Another card is copying: this one is queued and starts by itself when that copy has finished.
    btn.dataset.queue = g.busy ? 'yes' : '';
    btn.textContent = d && d.counts.toImport > 0 ? `${g.busy ? 'Queue' : 'Import'} ${plural(d.counts.toImport, 'File', 'Files')} to Dump` : 'Import to Dump';
    btn.title = !g.event ? DUMP_REASONS['no-event'] : !(d && d.photographer) ? DUMP_REASONS['no-photographer'] : '';
    btn.onclick = () => { api.dumpImport(src.sourceId); };
    // EQI-2: the optional division — an outlined secondary action under the one-step import.
    const divideRow = $('xp-divide-row');
    divideRow.hidden = pending;
    const divide = $('xp-divide');
    divide.disabled = lock || !(d && d.ready) || !g.event;
    divide.title = !g.event ? 'Choose an event first — its collection holds the events you divide into' : 'Assign time ranges or selected photos of this card to several events';
    divide.onclick = async () => {
      const r = await api.setView('divide', src.sourceId);
      if (r && r.ok === false) { const res = $('xp-result'); res.hidden = false; res.dataset.state = 'refused'; res.textContent = DUMP_REASONS[r.reason] || 'The division could not be opened.'; }
    };
    const readyLine = $('xp-ready');
    readyLine.dataset.ready = ready ? 'yes' : '';
    readyLine.replaceChildren(...(ready
      ? [txt('Ready: '), strong(plural(d.counts.toImport, 'file')), txt(' · '), strong(window.ImportProgress.bytes(d.bytesToImport || 0)), txt(' as '), strong(d.photographer), txt(` → ${shortEvent(g.event)} / Dump`)]
      : [txt(!g.event ? 'Choose the event to import into.' : !(d && d.photographer) ? 'Choose and confirm the photographer.' : 'No new files to import for this date.')]));
    readyLine.hidden = pending;
    window.ImportProgress.render($('xp-ip'), op && op.state !== 'refused' ? op : null, {
      onDecide: (choice) => api.importDecision(src.sourceId, choice),
      onControl: (action) => controlImport(src.sourceId, action),
    });
    const res = $('xp-result');
    const refused = !!(op && op.state === 'refused');
    res.hidden = !refused;
    res.textContent = refused ? dumpResultText(op) : '';
    res.dataset.state = refused ? 'refused' : '';
  }

  function render(snapshot) {
    if (!snapshot || !Array.isArray(snapshot.sources)) return;
    snap = snapshot;
    const src = currentSource();
    const view = src ? snapshot.view.mode : 'compact';
    popup.dataset.view = view;
    for (const el of document.querySelectorAll('.view-compact')) el.hidden = view !== 'compact';
    for (const el of document.querySelectorAll('.view-expanded')) el.hidden = view !== 'expanded';
    for (const el of document.querySelectorAll('.view-divide')) el.hidden = view !== 'divide';
    renderBackground(snapshot);
    renderCompact(snapshot.sources);
    if (view !== 'divide') window.CompanionDivide.hide();
    if (src && view === 'expanded') renderExpanded(src);
    else if (src && view === 'divide') { closeEventPicker(); closePhotographerList(); window.CompanionDivide.render(src, snapshot); }
    else { $('brand-sub').textContent = 'Card companion'; closeEventPicker(); closePhotographerList(); }
  }

  $('back-btn').addEventListener('click', () => { closeEventPicker(); closePhotographerList(); api.setView('compact'); });
  $('open-btn').addEventListener('click', () => api.openAutoIngest());
  $('quit-btn').addEventListener('click', () => api.quit());
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !e.defaultPrevented) api.hide(); });

  api.onSnapshot(render);
  api.getSnapshot().then(render);
  $('open-btn').focus();
}());
