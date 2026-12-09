export interface SemverVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: readonly (number | string)[];
}

interface ParsedComparator {
  op: '>=' | '<=' | '>' | '<' | '=';
  version: SemverVersion;
  hasPrerelease: boolean;
}

const SEMVER_PATTERN =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

const COMPARATOR_PATTERN = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/;

function parsePrereleaseIdentifiers(raw: string): readonly (number | string)[] | null {
  const parts = raw.split('.');
  const parsed: (number | string)[] = [];

  for (const part of parts) {
    if (part.length === 0) {
      return null;
    }
    if (/^\d+$/.test(part)) {
      if (part.length > 1 && part.startsWith('0')) {
        return null;
      }
      parsed.push(Number(part));
    } else if (/^[0-9A-Za-z-]+$/.test(part)) {
      parsed.push(part);
    } else {
      return null;
    }
  }

  return parsed;
}

export function parseSemver(input: string): SemverVersion | null {
  const trimmed = input.trim();
  const match = SEMVER_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }

  const majorStr = match[1];
  const minorStr = match[2];
  const patchStr = match[3];
  const prereleaseRaw = match[4];

  if (majorStr === undefined || minorStr === undefined || patchStr === undefined) {
    return null;
  }

  let prerelease: readonly (number | string)[] = [];
  if (prereleaseRaw !== undefined) {
    const parsedPre = parsePrereleaseIdentifiers(prereleaseRaw);
    if (parsedPre === null) {
      return null;
    }
    prerelease = parsedPre;
  }

  return {
    major: Number(majorStr),
    minor: Number(minorStr),
    patch: Number(patchStr),
    prerelease,
  };
}

function compareIdentifiers(a: number | string, b: number | string): number {
  const aIsNum = typeof a === 'number';
  const bIsNum = typeof b === 'number';
  if (aIsNum && bIsNum) {
    return a - b;
  }
  if (aIsNum) {
    return -1;
  }
  if (bIsNum) {
    return 1;
  }
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareSemver(a: SemverVersion, b: SemverVersion): number {
  if (a.major !== b.major) {
    return a.major - b.major;
  }
  if (a.minor !== b.minor) {
    return a.minor - b.minor;
  }
  if (a.patch !== b.patch) {
    return a.patch - b.patch;
  }

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) {
    return 0;
  }
  if (aPre.length === 0) {
    return 1;
  }
  if (bPre.length === 0) {
    return -1;
  }

  const maxLen = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < maxLen; i += 1) {
    const aPart = aPre[i];
    const bPart = bPre[i];
    if (aPart === undefined) {
      return -1;
    }
    if (bPart === undefined) {
      return 1;
    }
    const cmp = compareIdentifiers(aPart, bPart);
    if (cmp !== 0) {
      return cmp;
    }
  }
  return 0;
}

function expandComparator(token: string): ParsedComparator[] {
  const match = COMPARATOR_PATTERN.exec(token.trim());
  if (!match) {
    throw new Error(`Invalid semver comparator: ${token}`);
  }

  const prefix = match[1] ?? '=';
  const versionRaw = match[2];
  if (versionRaw === undefined) {
    throw new Error(`Invalid semver comparator: ${token}`);
  }

  const version = parseSemver(versionRaw);
  if (version === null) {
    throw new Error(`Invalid semver version in range: ${token}`);
  }

  const hasPrerelease = version.prerelease.length > 0;

  if (prefix === '^') {
    let upperBound: SemverVersion;
    if (version.major > 0) {
      upperBound = { major: version.major + 1, minor: 0, patch: 0, prerelease: [0] };
    } else if (version.minor > 0) {
      upperBound = { major: 0, minor: version.minor + 1, patch: 0, prerelease: [0] };
    } else {
      upperBound = { major: 0, minor: 0, patch: version.patch + 1, prerelease: [0] };
    }
    return [
      { op: '>=', version, hasPrerelease },
      { op: '<', version: upperBound, hasPrerelease: false },
    ];
  }

  if (prefix === '~') {
    const upperBound: SemverVersion = {
      major: version.major,
      minor: version.minor + 1,
      patch: 0,
      prerelease: [0],
    };
    return [
      { op: '>=', version, hasPrerelease },
      { op: '<', version: upperBound, hasPrerelease: false },
    ];
  }

  return [
    {
      op: prefix as '>=' | '<=' | '>' | '<' | '=',
      version,
      hasPrerelease,
    },
  ];
}

function matchesComparator(candidate: SemverVersion, comp: ParsedComparator): boolean {
  const cmp = compareSemver(candidate, comp.version);
  switch (comp.op) {
    case '>=':
      return cmp >= 0;
    case '<=':
      return cmp <= 0;
    case '>':
      return cmp > 0;
    case '<':
      return cmp < 0;
    case '=':
      return cmp === 0;
  }
}

function matchesComparatorSet(candidate: SemverVersion, setStr: string): boolean {
  const tokens = setStr
    .trim()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) {
    return false;
  }

  const comparators = tokens.flatMap((token) => expandComparator(token));

  for (const comp of comparators) {
    if (!matchesComparator(candidate, comp)) {
      return false;
    }
  }

  // Follow npm semver semantics: a prerelease candidate only matches if at least one
  // comparator in the same set has a prerelease tag on the same [major, minor, patch].
  if (candidate.prerelease.length > 0) {
    const allowed = comparators.some(
      (comp) =>
        comp.hasPrerelease &&
        comp.version.major === candidate.major &&
        comp.version.minor === candidate.minor &&
        comp.version.patch === candidate.patch,
    );
    if (!allowed) {
      return false;
    }
  }

  return true;
}

export function satisfiesSemverRange(versionInput: string, range: string): boolean {
  const candidate = parseSemver(versionInput);
  if (candidate === null) {
    return false;
  }

  const comparatorSets = range.split('||');
  return comparatorSets.some((setStr) => matchesComparatorSet(candidate, setStr));
}
