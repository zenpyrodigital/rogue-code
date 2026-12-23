import type { LicenseInfo } from './types.js';

export const NO_LICENSE: LicenseInfo = { id: 'none', tier: 'blocked', note: 'No license file, so all rights are reserved' };

/** Terms that restrict use even when they sit on top of an open source license. */
const RESTRICTED: [RegExp, string][] = [
  [/commons clause/i, 'Commons Clause'],
  [/business source license/i, 'BUSL'],
  [/elastic license/i, 'Elastic License'],
  [/server side public license/i, 'SSPL'],
  [/sustainable use license/i, 'Sustainable Use License'],
  [/functional source license/i, 'FSL'],
  [/polyform/i, 'PolyForm'],
  [/non-?commercial/i, 'Non-commercial'],
];

const MIT_BODY = /permission is hereby granted, free of charge, to any person obtaining a copy[\s\S]*without restriction[\s\S]*the software is provided "?as is"?/i;

/**
 * Classify from the license text itself. GitHub's label is not trusted: it misses extra terms.
 * Anything not recognised with confidence is blocked, never guessed.
 */
export function classifyLicense(raw: string): LicenseInfo {
  const text = raw.replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
  if (!text) return NO_LICENSE;
  const head = text.slice(0, 400);

  // The GPL family is checked first: its own text mentions other licenses.
  if (/GNU AFFERO GENERAL PUBLIC LICENSE/i.test(head)) return gnu(text, 'AGPL-3.0');
  if (/GNU (LESSER|LIBRARY) GENERAL PUBLIC LICENSE/i.test(head)) return gnu(text, 'LGPL');
  if (/GNU GENERAL PUBLIC LICENSE/i.test(head)) return gnu(text, /version 2/i.test(head) ? 'GPL-2.0' : 'GPL-3.0');

  // "for any purpose, commercial or non-commercial" (Unlicense, SQLite) is a grant, not a limit.
  const limits = text.replace(/\bcommercial (or|and) non-?commercial\b/gi, '');
  for (const [re, id] of RESTRICTED) {
    if (re.test(limits)) return { id, tier: 'blocked', note: `${id} terms restrict how it can be used` };
  }
  if (/Mozilla Public License,? (Version|v\.?) ?2\.0/i.test(head)) return { id: 'MPL-2.0', tier: 'copyleft', note: 'Changed files must stay MPL' };
  if (/Eclipse Public License/i.test(head)) return { id: 'EPL', tier: 'copyleft', note: 'Changed files must stay EPL' };

  if (/^\W*Apache License\W+Version 2\.0/i.test(text) && /END OF TERMS AND CONDITIONS|accepting any such warranty or additional liability/i.test(text)) {
    return plain(text, 'Apache-2.0', 12_500);
  }
  if (MIT_BODY.test(text)) return plain(text, 'MIT', 2_000);
  if (/permission to use, copy, modify, and\/?(or)? distribute this software for any purpose/i.test(text)) return plain(text, 'ISC', 1_500);
  if (/redistribution and use in source and binary forms/i.test(text)) {
    return plain(text, /neither the name/i.test(text) ? 'BSD-3-Clause' : 'BSD-2-Clause', 2_600);
  }
  if (/this is free and unencumbered software released into the public domain/i.test(text)) return plain(text, 'Unlicense', 2_000);
  if (/anyone is free to copy, modify, publish, use, compile, sell, or distribute the original SQLite code/i.test(text)) return plain(text, 'SQLite public domain', 3_000);
  if (/CC0 1\.0 Universal/i.test(head)) return plain(text, 'CC0-1.0', 9_000);
  return { id: 'unrecognised', tier: 'blocked', note: 'License text not recognised' };
}

function gnu(text: string, id: string): LicenseInfo {
  if (/commons clause/i.test(text)) return { id: `${id} + Commons Clause`, tier: 'blocked', note: 'Commons Clause restricts selling it' };
  return { id, tier: 'copyleft', note: id === 'LGPL' ? 'Changes to it must stay LGPL' : 'Your whole app may have to be released under it' };
}

/** A permissive license that is much longer than the standard text carries extra terms: ask. */
function plain(text: string, id: string, max: number): LicenseInfo {
  return text.length <= max
    ? { id, tier: 'permissive' }
    : { id: `${id} + extra terms`, tier: 'copyleft', note: 'Longer than the standard text, so read it before accepting' };
}

const LICENSE_FILE = /^(licen[cs]e|copying|unlicense)([.\-_].*)?$/i;

/** License files at the root of a repo, or in the closest folder above `path`: `ee/LICENSE` beats `LICENSE`. */
export function nearestLicenses(paths: Iterable<string>, path = ''): string[] {
  const byDir = new Map<string, string[]>();
  for (const p of paths) {
    const cut = p.lastIndexOf('/');
    if (!LICENSE_FILE.test(p.slice(cut + 1)) || /\.(js|ts|tsx|py|go|json)$/i.test(p)) continue;
    const dir = cut < 0 ? '' : p.slice(0, cut);
    byDir.set(dir, [...(byDir.get(dir) ?? []), p]);
  }
  let dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
  for (;;) {
    const hit = byDir.get(dir);
    if (hit) return hit.sort();
    if (!dir) return [];
    dir = dir.includes('/') ? dir.slice(0, dir.lastIndexOf('/')) : '';
  }
}

const ORDER = { permissive: 0, copyleft: 1, blocked: 2 } as const;

/**
 * Combine several license files in one folder. Dual MIT/Apache is a choice between permissive terms;
 * for any other mix the strictest one applies.
 */
export function combine(list: LicenseInfo[]): LicenseInfo {
  if (list.length === 0) return NO_LICENSE;
  const strictest = [...list].sort((a, b) => ORDER[b.tier] - ORDER[a.tier])[0]!;
  return strictest.tier === 'permissive' ? { id: [...new Set(list.map((l) => l.id))].join(' / '), tier: 'permissive' } : strictest;
}

const PERMISSIVE_IDS = /^(MIT|MIT-0|ISC|0BSD|BSD-[23]-Clause|Apache-2\.0|Unlicense|CC0-1\.0|Zlib|BlueOak-1\.0\.0|Python-2\.0|PSF-2\.0|HPND|MIT-CMU|BSL-1\.0|CC-BY-[34]\.0)$/i;

/** Tier of an SPDX expression, as found in file headers and package manifests. */
export function spdxTier(expr: string): LicenseTierOrUnknown {
  const alts = expr.replace(/[()]/g, ' ').split(/\s+OR\s+/i).map((alt) => {
    const ids = alt.trim().split(/\s+AND\s+/i).map((s) => s.trim().replace(/\s+WITH\s+\S+$/i, ''));
    if (ids.every((id) => PERMISSIVE_IDS.test(id))) return 'permissive' as const;
    if (ids.every((id) => PERMISSIVE_IDS.test(id) || /^(A|L)?GPL-|^MPL-|^EPL-/i.test(id))) return 'copyleft' as const;
    return 'unknown' as const;
  });
  return alts.includes('permissive') ? 'permissive' : alts.includes('copyleft') ? 'copyleft' : 'unknown';
}
export type LicenseTierOrUnknown = 'permissive' | 'copyleft' | 'unknown';

/** A file's own SPDX header overrides the folder's license when it is stricter. */
export function headerLicense(content: string): LicenseInfo | null {
  const id = /SPDX-License-Identifier:\s*([^\r\n*]+)/.exec(content.slice(0, 3000))?.[1]?.replace(/(-->|\*\/).*$/, '').trim();
  if (!id) return null;
  const tier = spdxTier(id);
  return { id, tier: tier === 'unknown' ? 'blocked' : tier };
}
