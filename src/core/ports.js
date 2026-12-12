// Ports: the shapes the app layer depends on. Types only, no behavior, so the
// core can be read without a single import of pi, HTTP or the filesystem.

/**
 * @typedef {Object} EngineState
 * @property {string|null} sessionFile
 * @property {string|null} [sessionId]
 * @property {object|null} [model]
 */

/**
 * @typedef {Object} PromptResult
 * @property {"started"|"queued"|"handled"} disposition
 */

/**
 * The agent engine port. One implementation today: adapters/pi-engine.js.
 * @typedef {Object} AgentEngine
 * @property {() => Promise<EngineState>} start
 * @property {(text: string) => Promise<PromptResult>} prompt
 * @property {(text: string) => Promise<PromptResult>} steer
 * @property {() => Promise<{steering: string[], followUp: string[]}>} clearQueue
 * @property {() => Array<object>} listSessions
 * @property {(limit?: number) => Promise<{sessions: Array<object>, total: number}>} [listSessionsPage]
 * @property {(file: string) => Promise<{cancelled: boolean}>} switchSession
 * @property {() => Promise<object>} sessionStats
 * @property {(customInstructions?: string) => Promise<object>} compact
 * @property {() => Promise<{cancelled: boolean}>} newSession
 * @property {() => Promise<void>} abort
 * @property {() => Promise<Array<object>>} history
 * @property {() => {model: object|null, thinkingLevel: string|null}} selectionSnapshot
 * @property {() => Promise<Array<object>>} availableModels
 * @property {() => Promise<string[]>} availableThinkingLevels
 * @property {(provider: string, modelId: string) => Promise<object>} setModel
 * @property {(level: string) => Promise<object>} setThinkingLevel
 * @property {(listener: (event: object) => void) => (() => void)} onEvent
 * @property {() => Promise<void>} stop
 */

export {};
