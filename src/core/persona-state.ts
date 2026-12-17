import { createHash } from 'node:crypto';
import { loadPersona, PersonaLoadError, type Persona, type PersonaInterest } from './persona.js';

export interface PersonaSnapshot {
  readonly persona: Persona;
  readonly version: string;
  readonly loadedAt: number;
}

export interface PersonaRefreshResult {
  readonly changed: boolean;
  readonly snapshot: PersonaSnapshot;
  readonly error?: unknown;
}

export type PersonaRefreshErrorCategory =
  'file_not_found' | 'permission_denied' | 'invalid_content' | 'other';

export const PERSONA_REFRESH_ERROR_CATEGORY_LABELS: Readonly<
  Record<PersonaRefreshErrorCategory, string>
> = {
  file_not_found: '文件不存在',
  permission_denied: '无权限',
  invalid_content: '解析或校验失败',
  other: '其他',
};

const FILE_NOT_FOUND_ERROR_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);
const PERMISSION_DENIED_ERROR_CODES: ReadonlySet<string> = new Set(['EACCES', 'EPERM']);

function readErrorCode(error: object): string | undefined {
  const code = (error as { readonly code?: unknown }).code;
  return typeof code === 'string' ? code.toUpperCase() : undefined;
}

/**
 * Maps a persona refresh failure to a fixed diagnostic category without exposing the raw error,
 * file path or persona content.
 */
export function classifyPersonaRefreshError(error: unknown): PersonaRefreshErrorCategory {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let sawPersonaLoadError = false;
  let sawOtherCode = false;
  for (let depth = 0; depth < 16; depth += 1) {
    if (typeof current !== 'object' || current === null || seen.has(current)) {
      break;
    }
    seen.add(current);
    if (
      current instanceof PersonaLoadError ||
      (current as { readonly name?: unknown }).name === 'PersonaLoadError'
    ) {
      sawPersonaLoadError = true;
    }
    const code = readErrorCode(current);
    if (code !== undefined) {
      if (FILE_NOT_FOUND_ERROR_CODES.has(code)) {
        return 'file_not_found';
      }
      if (PERMISSION_DENIED_ERROR_CODES.has(code)) {
        return 'permission_denied';
      }
      sawOtherCode = true;
    }
    const cause = (current as { readonly cause?: unknown }).cause;
    if (cause === undefined || cause === current) {
      break;
    }
    current = cause;
  }
  return sawPersonaLoadError && !sawOtherCode ? 'invalid_content' : 'other';
}

export interface PersonaRefreshSuccessInfo {
  readonly changed: boolean;
}

export interface PersonaStateOptions {
  readonly initialPersona: Persona;
  readonly filePath?: string | null;
  readonly now: () => number;
  readonly loadFile?: (filePath: string) => Promise<Persona>;
  /** Optional diagnostics hook for successful refreshes; must not alter refresh behavior. */
  readonly onRefreshSuccess?: (info: PersonaRefreshSuccessInfo) => void;
}

function cloneInterests(interests: readonly PersonaInterest[] | undefined): PersonaInterest[] {
  return (interests ?? []).map((interest) => ({
    label: interest.label,
    keywords: [...interest.keywords],
  }));
}

export function computePersonaVersion(persona: Persona): string {
  const payload = {
    name: persona.name,
    personality: persona.personality,
    style: persona.style,
    examples: [...persona.examples],
    taboos: [...persona.taboos],
    interests: cloneInterests(persona.interests),
  };
  const digest = createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
  return `sha256:${digest}`;
}

export class PersonaState {
  private currentSnapshot: PersonaSnapshot;
  private readonly filePath: string | null;
  private readonly now: () => number;
  private readonly loadFile: (filePath: string) => Promise<Persona>;
  private readonly onRefreshSuccess: ((info: PersonaRefreshSuccessInfo) => void) | undefined;
  private refreshQueue: Promise<unknown> = Promise.resolve();

  constructor(options: PersonaStateOptions) {
    const trimmedPath = options.filePath?.trim();
    this.filePath = trimmedPath !== undefined && trimmedPath.length > 0 ? trimmedPath : null;
    this.now = options.now;
    this.loadFile = options.loadFile ?? ((filePath) => loadPersona({ filePath }));
    this.onRefreshSuccess = options.onRefreshSuccess;
    this.currentSnapshot = {
      persona: options.initialPersona,
      version: computePersonaVersion(options.initialPersona),
      loadedAt: this.now(),
    };
  }

  get persona(): Persona {
    return this.currentSnapshot.persona;
  }

  get version(): string {
    return this.currentSnapshot.version;
  }

  get loadedAt(): number {
    return this.currentSnapshot.loadedAt;
  }

  get snapshot(): PersonaSnapshot {
    return this.currentSnapshot;
  }

  get sourcePath(): string | null {
    return this.filePath;
  }

  refresh(): Promise<PersonaRefreshResult> {
    if (this.filePath === null) {
      return Promise.resolve({ changed: false, snapshot: this.currentSnapshot });
    }
    const task = this.refreshQueue.then(() => this.performRefresh());
    this.refreshQueue = task.catch(() => undefined);
    return task;
  }

  private async performRefresh(): Promise<PersonaRefreshResult> {
    const filePath = this.filePath;
    if (filePath === null) {
      return { changed: false, snapshot: this.currentSnapshot };
    }
    try {
      const loaded = await this.loadFile(filePath);
      const nextVersion = computePersonaVersion(loaded);
      if (nextVersion === this.currentSnapshot.version) {
        this.notifyRefreshSuccess(false);
        return { changed: false, snapshot: this.currentSnapshot };
      }
      this.currentSnapshot = {
        persona: loaded,
        version: nextVersion,
        loadedAt: this.now(),
      };
      this.notifyRefreshSuccess(true);
      return { changed: true, snapshot: this.currentSnapshot };
    } catch (error: unknown) {
      return { changed: false, snapshot: this.currentSnapshot, error };
    }
  }

  private notifyRefreshSuccess(changed: boolean): void {
    try {
      this.onRefreshSuccess?.({ changed });
    } catch {
      // Diagnostic callbacks must never change persona refresh behavior or results.
    }
  }
}
