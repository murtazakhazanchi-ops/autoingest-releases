'use strict';

/**
 * metadataExpectationService.js — the only place metadata expectations are computed.
 *
 * Pure and synchronous: never touches the filesystem, never calls ExifTool. Callers
 * (Standard Import, QMZ, Reapply, Transfer verification, Audit) are responsible for
 * reading event.json and pre-extracting its fields into the evidence object — the
 * resolver only decides what should exist, never how to obtain it from disk.
 *
 * Evidence hierarchy (strongest wins; a tie/contradiction between equally-strong
 * sources returns status:'ambiguous', never an inferred guess):
 *   0. Explicit per-file Tag Refinement override (group.fileTagRefinements, keyed by
 *      normalized absolute source path) — a per-file override of the Event Type /
 *      Additional Keyword categories, layered on top of an already-resolved component.
 *      Applies to multi-component groups AND to the single import payload group
 *      (id:0) a single-component event builds. Independent of, and checked ahead of,
 *      tier 1. No entry = "inherit the pipeline default" (tiers 1/3), NOT "all tags":
 *      a single-component event with 2+ Event Types deliberately defaults to none.
 *   1. Explicit per-file metadataGroups assignment ("metadata grouping mode").
 *   2. Explicit QMZ context (qmzComponent) — a directly-known, already-resolved
 *      component for the file being processed right now.
 *   3. event.json diskComponents, selected via group.subEventId <-> component.folderName.
 *      Default keywords derived here include every configured Additional Keyword label
 *      on the component, not just Event Types — see _buildKeywords.
 *   4. Photographer has its own short ladder: per-file override (evidence.photographer,
 *      set by the caller from a per-file source) > unresolved.
 *   5. Generic filesystem structure — not implemented here; no current caller needs it,
 *      and adding it would reintroduce the guessing this module exists to eliminate.
 */

const path = require('path');
const { defaultEventTypeTokens } = require('../renderer/refinableTags');

const METADATA_CONTRACT_VERSION = 1;
const RESOLVER_VERSION = 1;

const COPYRIGHT = '© Aljamea-tus-Saifiyah';

/**
 * Event Dump policy (RC.15.1). Media in <event>/Dump/ is unsorted: it may belong to any component of this event,
 * or to another event altogether. Only four descriptive fields are assigned there — Description (the event name),
 * City, Country (the event's own) and Creator (the confirmed photographer). Component-derived metadata (Event Type
 * and Additional Keyword tags, location keywords, Sublocation) and the event's Hijri date are NOT assigned; values
 * AutoIngest manages (this event's component vocabulary) are removed if present (a photo imported before this
 * policy, or moved here from another event's Dump), while unrelated keywords already on the file are kept.
 * Expectations under this policy carry policy:'event-dump' and policyVersion, so audits and journals can tell
 * which policy a write followed. Sort Dump makes the final component's metadata authoritative.
 */
const DUMP_POLICY = 'event-dump';
const DUMP_POLICY_VERSION = 1;

const _text = (v) => (typeof v === 'string' ? v.trim() : '');
const _cityOf = (c) => _text(c && typeof c.city === 'object' && c.city ? c.city.label : c && c.city);

/**
 * The event's own City and Country — never a component's location. City: the event-level city (event.json
 * globalCity) or, failing that, the one city all components share. Country: the one country of the components in
 * that city, or the one country all components share. Disagreement → '' (not written, never guessed).
 * @returns {{ city: string, country: string }}
 */
function eventPlace(diskComponents, eventCity) {
  const comps = Array.isArray(diskComponents) ? diskComponents.filter(Boolean) : [];
  const one = (vals) => { const u = [...new Set(vals.filter(Boolean))]; return u.length === 1 ? u[0] : ''; };
  const city = _text(eventCity) || one(comps.map(_cityOf));
  const inCity = city ? comps.filter(c => _cityOf(c).toLowerCase() === city.toLowerCase()) : [];
  const country = one(inCity.map(c => _text(c.country))) || one(comps.map(c => _text(c.country)));
  return { city, country };
}

/**
 * Every keyword / Sublocation value AutoIngest itself derives from an event's components — what a component write
 * could have put on a photo. Used to take premature or foreign component metadata off Dump media without touching
 * keywords AutoIngest never manages.
 * @returns {{ keywords: string[], locations: string[] }}
 */
function managedVocabulary(diskComponents) {
  const { splitTypeTokens } = require('../renderer/refinableTags');
  const kw = [], locs = [];
  for (const c of (Array.isArray(diskComponents) ? diskComponents : [])) {
    if (!c) continue;
    const types = Array.isArray(c.types) ? c.types.map(_text) : [];
    kw.push(...types, ...splitTypeTokens(types), ..._additionalKeywordLabels(c));
    const loc = _text(c.location);
    if (loc) { kw.push(loc); locs.push(loc); }
    kw.push(_cityOf(c), _text(c.country));
  }
  const uniq = (a) => { const seen = new Set(); return a.filter(v => { const k = v.toLowerCase(); if (!v || seen.has(k)) return false; seen.add(k); return true; }); };
  return { keywords: uniq(kw), locations: uniq(locs) };
}

function _dumpExpectation(evidence, evidenceSource) {
  const place = eventPlace(evidence.diskComponents, evidence.eventCity);
  const vocab = managedVocabulary(evidence.diskComponents);
  const extra = Array.isArray(evidence.extraManagedKeywords) ? evidence.extraManagedKeywords.map(_text).filter(Boolean) : [];
  const extraLocs = Array.isArray(evidence.extraManagedLocations) ? evidence.extraManagedLocations.map(_text).filter(Boolean) : [];
  const uniq = (a) => { const seen = new Set(); return a.filter(v => { const k = v.toLowerCase(); if (seen.has(k)) return false; seen.add(k); return true; }); };
  return {
    status: 'resolved',
    metadataContractVersion: METADATA_CONTRACT_VERSION,
    resolverVersion: RESOLVER_VERSION,
    policy: DUMP_POLICY,
    policyVersion: DUMP_POLICY_VERSION,
    photographer: evidence.photographer || null,
    photographerUnresolved: !!evidence.photographerUnresolved,
    component: { location: '', city: place.city, country: place.country, types: [], folderName: null },
    keywords: [],
    managedKeywords: uniq([...vocab.keywords, ...extra]),
    managedLocations: uniq([...vocab.locations, ...extraLocs]),
    hijriDate: null,
    eventDescription: evidence.eventDescription || null,
    copyright: COPYRIGHT,
    ambiguityReason: null,
    evidenceSource: [...evidenceSource, 'scope:event-dump'],
  };
}

function _emptyFields() {
  return {
    photographer: null, photographerUnresolved: false, component: null, keywords: [],
    hijriDate: null, eventDescription: null, copyright: COPYRIGHT,
  };
}

// component: disk-format component object ({ location, city, country, types, folderName }) or null.
function _resolveComponentFromGroups(filePath, groups, diskComponents) {
  if (!Array.isArray(groups) || !Array.isArray(diskComponents)) return { component: null, group: null };
  const srcNorm = path.normalize(filePath);
  for (const group of groups) {
    const files = Array.isArray(group.files) ? group.files : [];
    if (!files.some(f => path.normalize(f) === srcNorm)) continue;
    if (!group.subEventId) return { component: diskComponents[0] || null, group };
    return { component: diskComponents.find(c => c.folderName === group.subEventId) || null, group };
  }
  return { component: null, group: null };
}

// Every configured Additional Keyword label on a component — the default (non-refined)
// contribution of this category to keywords. useInFolderName/folderPlacement are a
// separate, untouched concern (folder naming, see renderer/folderNameHelper.js) — only
// .label feeds metadata.
function _additionalKeywordLabels(component) {
  if (!component || !Array.isArray(component.additionalKeywords)) return [];
  return component.additionalKeywords
    .map(k => (k && typeof k.label === 'string') ? k.label.trim() : '')
    .filter(Boolean);
}

/**
 * @param {{
 *   component:object|null, isMulti:boolean, explicitTags?:string[],
 *   eventTypeOverride?:string[], additionalKeywordOverride?:string[],
 * }} args
 * @returns {string[]}
 */
function _buildKeywords({ component, isMulti, explicitTags, eventTypeOverride, additionalKeywordOverride }) {
  const kw = [];
  if (component) {
    const location = (typeof component.location === 'string' ? component.location : '') || '';
    const city     = (typeof component.city     === 'string' ? component.city     : '') || '';
    const country  = (typeof component.country  === 'string' ? component.country  : '') || '';

    // Event Type tags — Tag Refinement override wins over the legacy metadataGroups
    // override, which wins over the derived type-split default. The default/legacy
    // branches live in renderer/refinableTags.js (defaultEventTypeTokens) so the Tag
    // Refinement panel's notion of "what an untouched file inherits" is the very same
    // function that decides what is written here — including the deliberate rule that a
    // single-component event with 0 or 2+ split tags suppresses Event Types as ambiguous.
    if (Array.isArray(eventTypeOverride)) {
      kw.push(...eventTypeOverride);
    } else {
      kw.push(...defaultEventTypeTokens({ typeLabels: component.types, isMulti, explicitTags }));
    }

    // Additional Keyword tags — a separate refinable category, independent of the
    // Event Type branch above (the legacy metadataGroups override never touches this
    // category, so it always falls through to the component's full configured list
    // unless a Tag Refinement override explicitly narrows it).
    kw.push(...(Array.isArray(additionalKeywordOverride) ? additionalKeywordOverride : _additionalKeywordLabels(component)));

    if (location) kw.push(location);
    if (city)     kw.push(city);
    if (country)  kw.push(country);
  }

  const seen = new Set();
  return kw.filter(k => {
    const key = (k || '').trim().toLowerCase();
    if (!key || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * @param {{
 *   filePath: string,
 *   photographer?: string|null,
 *   photographerUnresolved?: boolean,   // true = don't guess; writer must preserve existing attribution
 *   hijriDate?: string|null,
 *   eventDescription?: string|null,
 *   groups?: object[],            // standard/reapply evidence (tier 1 + 3)
 *   diskComponents?: object[],
 *   qmzComponent?: object|null,   // QMZ evidence (tier 2) — presence of this key (even null)
 *   qmzExplicitTags?: string[],   // signals QMZ-shaped evidence, mutually exclusive with groups/diskComponents
 *   scope?: 'dump',               // the file is in the event's Dump (Event Dump policy — see DUMP_POLICY)
 *   eventCity?: string|null,      // event.json globalCity (Dump policy City)
 *   extraManagedKeywords?: string[], extraManagedLocations?: string[],   // a cross-event move's source vocabulary
 * }} evidence
 * @returns {{
 *   status: 'resolved'|'ambiguous',
 *   metadataContractVersion: number, resolverVersion: number,
 *   photographer: string|null, component: object|null, keywords: string[],
 *   hijriDate: string|null, eventDescription: string|null, copyright: string,
 *   ambiguityReason: string|null, evidenceSource: string[],
 * }}
 */
function resolveExpectedMetadata(evidence) {
  const { filePath, photographer, hijriDate, eventDescription } = evidence;
  const evidenceSource = [];

  let component, isMulti, explicitTags, eventTypeOverride, additionalKeywordOverride;

  if (Object.prototype.hasOwnProperty.call(evidence, 'qmzComponent')) {
    // Tier 2 — explicit QMZ context. QMZ already knows exactly which component
    // applies; it is not routed through the groups/diskComponents matcher.
    component = evidence.qmzComponent || null;
    isMulti = false;
    explicitTags = Array.isArray(evidence.qmzExplicitTags) ? evidence.qmzExplicitTags : undefined;
    evidenceSource.push('qmz:explicit-component');
    if (!component) {
      return {
        status: 'ambiguous', ambiguityReason: 'qmz-component-unresolved',
        ..._emptyFields(), metadataContractVersion: METADATA_CONTRACT_VERSION, resolverVersion: RESOLVER_VERSION,
        evidenceSource,
      };
    }
  } else {
    // Event Dump (RC.15.1): unsorted media belongs to no component yet — the four-field Dump policy, never a
    // component (not even a single-component event's only component) and never the event's Hijri date.
    if (evidence.scope === 'dump') {
      const g = Array.isArray(evidence.groups) ? evidence.groups.find(x => Array.isArray(x.files) && x.files.some(f => path.normalize(f) === path.normalize(filePath))) : null;
      if (g && typeof g.intentIntegrityError === 'string' && g.intentIntegrityError) {
        return {
          status: 'ambiguous', ambiguityReason: g.intentIntegrityError,
          ..._emptyFields(), metadataContractVersion: METADATA_CONTRACT_VERSION, resolverVersion: RESOLVER_VERSION,
          evidenceSource: [...evidenceSource, 'scope:event-dump', 'intent:integrity-error'],
        };
      }
      return _dumpExpectation(evidence, evidenceSource);
    }

    // Tier 1 + Tier 3 — metadataGroups / event.json diskComponents.
    const diskComponents = Array.isArray(evidence.diskComponents) ? evidence.diskComponents : [];
    isMulti = diskComponents.length > 1;
    const resolved = _resolveComponentFromGroups(filePath, evidence.groups, diskComponents);
    component = resolved.component;
    const group = resolved.group;

    if (!component && !isMulti && diskComponents.length > 0) {
      // Defensive fallback: a single-component event must always resolve to its one
      // component even if group reconstruction failed to match this file explicitly.
      component = diskComponents[0];
      evidenceSource.push('fallback:base-component');
    } else if (component) {
      evidenceSource.push(group && group.subEventId ? 'event.json:diskComponents(matched)' : 'event.json:diskComponents(default)');
    }

    if (!component) {
      return {
        status: 'ambiguous',
        ambiguityReason: isMulti ? 'component-unresolved-multi-event' : 'no-components-in-event',
        ..._emptyFields(), metadataContractVersion: METADATA_CONTRACT_VERSION, resolverVersion: RESOLVER_VERSION,
        evidenceSource,
      };
    }

    // Fail closed: a group whose persisted intent record (tagRefinements / metadataGroups) is
    // malformed or conflicting must never be silently reinterpreted as Default — destructive
    // workflows (Repair, Reapply) would otherwise restore removed tags. Set only by
    // eventEvidenceReconstruction; the renderer's import payload never carries it.
    if (group && typeof group.intentIntegrityError === 'string' && group.intentIntegrityError) {
      return {
        status: 'ambiguous', ambiguityReason: group.intentIntegrityError,
        ..._emptyFields(), metadataContractVersion: METADATA_CONTRACT_VERSION, resolverVersion: RESOLVER_VERSION,
        evidenceSource: [...evidenceSource, 'intent:integrity-error'],
      };
    }

    // Tier 0 — per-file Tag Refinement override. Lives on the already-resolved group
    // (group.fileTagRefinements, keyed by normalized absolute source path) rather than
    // as a separate evidence field — it is a finer-grained layer on top of the same
    // group→component match, not an independent evidence source. Absent (or no entry
    // for this file) means inherit the pipeline default.
    const fileOverride = (group && group.fileTagRefinements && typeof group.fileTagRefinements === 'object')
      ? group.fileTagRefinements[path.normalize(filePath)]
      : undefined;
    if (fileOverride) {
      eventTypeOverride = Array.isArray(fileOverride.eventTypes) ? fileOverride.eventTypes : undefined;
      additionalKeywordOverride = Array.isArray(fileOverride.additionalKeywords) ? fileOverride.additionalKeywords : undefined;
      evidenceSource.push('tagRefinements:explicit-override');
    }

    explicitTags = Array.isArray(group?.metadataTags) ? group.metadataTags : undefined;
    if (explicitTags !== undefined) evidenceSource.push('metadataGroups:explicit-tags');
  }

  const keywords = _buildKeywords({ component, isMulti, explicitTags, eventTypeOverride, additionalKeywordOverride });

  return {
    status: 'resolved',
    metadataContractVersion: METADATA_CONTRACT_VERSION,
    resolverVersion: RESOLVER_VERSION,
    photographer: photographer || null,
    // True only when the caller explicitly signaled "no reliable photographer could be
    // resolved for this file" (e.g. a file sitting directly inside a QMZ sequence
    // container with no photographer sub-folder) — as opposed to "photographer is simply
    // absent/empty for this event", which is the ordinary, pre-existing null case. The
    // writer (exifService._buildTags) must skip Creator/Artist/By-line entirely rather
    // than clearing them when this is true, to preserve existing attribution instead of
    // guessing or erasing it.
    photographerUnresolved: !!evidence.photographerUnresolved,
    component: component
      ? {
          location: component.location || '', city: component.city || '', country: component.country || '',
          types: Array.isArray(component.types) ? component.types : [], folderName: component.folderName || null,
        }
      : null,
    keywords,
    hijriDate: hijriDate || null,
    eventDescription: eventDescription || null,
    copyright: COPYRIGHT,
    ambiguityReason: null,
    evidenceSource,
  };
}

module.exports = {
  resolveExpectedMetadata, eventPlace, managedVocabulary,
  METADATA_CONTRACT_VERSION, RESOLVER_VERSION, DUMP_POLICY, DUMP_POLICY_VERSION,
};
