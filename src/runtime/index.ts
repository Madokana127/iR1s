export {
  BotRuntime,
  createShutdownGuardedMediaStore,
  formatVerboseSessionLog,
  redactErrorTextForLog,
  redactNicknameForLog,
  redactOpenIdsInText,
  redactUserIdForLog,
  truncateTextForLog,
  type CreateRuntimeOptions,
  type MediaRuntimeTestOptions,
  type QqbotRuntimeTestOptions,
} from './runtime.js';
export type { ShadowComparisonReport } from '../core/shadow-comparison.js';
export type { PersonaSnapshot } from '../core/persona-state.js';
