// caas/src/brain/index.js
// Shim de compatibilidad: reexporta el cerebro existente (../..) sin mover archivos.
// El runtime CaaS importa de aquí; la migración física es opcional (Fase 6).
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

async function load(rel) {
  const url = pathToFileURL(path.join(ROOT, rel)).href;
  return import(url);
}

/**
 * Carga diferida de los módulos del cerebro. Cada getter importa on-demand
 * para no pagar el coste de 114 módulos si el tenant no los usa.
 */
export const brain = {
  async systemCore() {
    const m = await load('src/core/SystemCore.js');
    return m.systemCore ?? m.default;
  },
  async selfCore() {
    const m = await load('src/core/SelfCore.js');
    return m.selfCore ?? m.default;
  },
  async memorySystem() {
    const m = await load('src/modules/MemorySystem.js');
    return m.memorySystem ?? m.default;
  },
  async languageSystem() {
    const m = await load('src/modules/LanguageSystem.js');
    return m.languageSystem ?? m.default;
  },
  async reasoningCoordinator() {
    const m = await load('src/core/ReasoningCoordinator.js');
    return m.reasoningCoordinator ?? m.default;
  },
  async causalWorldModel() {
    const m = await load('src/modules/CausalWorldModel.js');
    return m.causalWorldModel ?? m.default;
  },
  async autonomyModule() {
    const m = await load('src/modules/AutonomyModule.js');
    return m.autonomyModule ?? m.default;
  },
  async conversationManager() {
    const m = await load('src/conversation/ConversationManager.js');
    return m.conversationManager ?? m.default;
  },
  async intentClassifier() {
    const m = await load('src/conversation/IntentClassifier.js');
    return m.IntentClassifier ?? m.default;
  },
  async databaseManager() {
    const m = await load('src/core/DatabaseManager.js');
    return m.DatabaseManager ?? m.default;
  },
};

export default brain;
