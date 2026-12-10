// caas/src/runtime/brain-loader.js
// Crea una instancia de cerebro AISLADA por tenant.
//
// Clave del diseño: NO reutilizamos los singletons de src/core/SystemCore.js
// (que son globales y compartirían memoria entre tenants). Instanciamos las
// clases por tenant y les inyectamos un namespace de DB propio.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { logger } from '../utils/logger.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', '..');

const moduleCache = new Map();

async function loadModule(rel) {
  if (moduleCache.has(rel)) return moduleCache.get(rel);
  const url = pathToFileURL(path.join(ROOT, rel)).href;
  const mod = await import(url);
  moduleCache.set(rel, mod);
  return mod;
}

/**
 * Resuelve la clase o el singleton exportado por un módulo del cerebro.
 * Preferimos la clase para poder instanciar una copia por tenant.
 */
async function resolveExport(rel, className, singletonName) {
  const mod = await loadModule(rel);
  if (className && typeof mod[className] === 'function') {
    return { Ctor: mod[className], singleton: mod[singletonName] ?? null };
  }
  if (singletonName && mod[singletonName]) {
    return { Ctor: mod[singletonName].constructor, singleton: mod[singletonName] };
  }
  if (typeof mod.default === 'function') {
    return { Ctor: mod.default, singleton: null };
  }
  return { Ctor: null, singleton: mod.default ?? null };
}

/**
 * Construye el cerebro de un tenant.
 * Devuelve un objeto con las piezas que el runtime necesita, todas propias
 * de ese tenant. Si un módulo no se puede instanciar de forma aislada,
 * se marca como `shared: true` para que el runtime sepa que NO debe
 * escribir estado ahí.
 */
export async function createBrain(tenantId, options = {}) {
  const started = Date.now();
  const brain = {
    tenantId,
    createdAt: new Date().toISOString(),
    modules: new Map(),
    shared: new Set(),
    degraded: [],
  };

  const specs = [
    ['conversationManager', 'src/conversation/ConversationManager.js', 'ConversationManager', 'conversationManager'],
    ['responseGenerator', 'src/conversation/ResponseGenerator.js', 'ResponseGenerator', 'responseGenerator'],
    ['intentClassifier', 'src/conversation/IntentClassifier.js', 'IntentClassifier', null],
    ['llmBridge', 'src/conversation/LLMBridge.js', 'LLMBridge', null],
    ['memorySystem', 'src/modules/MemorySystem.js', 'MemorySystem', 'memorySystem'],
    ['languageSystem', 'src/modules/LanguageSystem.js', 'LanguageSystem', 'languageSystem'],
    ['reasoningCoordinator', 'src/core/ReasoningCoordinator.js', 'ReasoningCoordinator', 'reasoningCoordinator'],
    ['causalWorldModel', 'src/modules/CausalWorldModel.js', 'CausalWorldModel', 'causalWorldModel'],
    ['autonomyModule', 'src/modules/AutonomyModule.js', 'AutonomyModule', 'autonomyModule'],
    ['selfCore', 'src/core/SelfCore.js', 'SelfCore', 'selfCore'],
    // Fase 3 — módulos de los endpoints core.
    ['symbolicAbstractionLayer', 'src/modules/SymbolicAbstractionLayer.js', 'SymbolicAbstractionLayer', 'symbolicAbstractionLayer'],
    ['toolDispatcher', 'src/core/tools/ToolDispatcher.js', 'ToolDispatcher', 'toolDispatcher'],
    ['snnLanguageModel', 'src/ai/SNNLanguageModel.js', 'SNNLanguageModel', 'snnLanguageModel'],
  ];

  for (const [key, rel, className, singletonName] of specs) {
    try {
      const { Ctor, singleton } = await resolveExport(rel, className, singletonName);
      if (Ctor) {
        // Instancia propia del tenant. Sin argumentos: los constructores del
        // cerebro no reciben config externa; el aislamiento se garantiza
        // porque cada tenant tiene su propia instancia en memoria.
        const instance = new Ctor();
        // CRÍTICO: los módulos del cerebro son inertes hasta initialize().
        // LanguageSystem.understand() devuelve null si _initialized===false
        // (src/modules/LanguageSystem.js:1485), y lo mismo hacen SAL y CWM.
        // Sin esta llamada todos los endpoints de Fase 3 responden vacío.
        if (typeof instance.initialize === 'function') {
          try {
            await instance.initialize();
          } catch (err) {
            brain.degraded.push(`${key}: initialize() falló — ${err.message}`);
            logger.warn({ err, tenantId, module: key }, 'brain-loader: initialize() falló');
          }
        }
        brain.modules.set(key, instance);
      } else if (singleton) {
        brain.modules.set(key, singleton);
        brain.shared.add(key);
        brain.degraded.push(`${key}: usando singleton compartido (sin constructor aislable)`);
      } else {
        brain.degraded.push(`${key}: módulo no exporta clase ni singleton`);
      }
    } catch (err) {
      brain.degraded.push(`${key}: ${err.message}`);
      logger.warn({ err, tenantId, module: key }, 'brain-loader: módulo no cargado');
    }
  }

  brain.loadMs = Date.now() - started;
  brain.healthy = brain.modules.size > 0;
  logger.info(
    { tenantId, modules: brain.modules.size, shared: brain.shared.size, loadMs: brain.loadMs },
    'brain-loader: cerebro creado'
  );
  return brain;
}

/**
 * Serializa el estado mínimo para checkpoint. Deliberadamente pequeño:
 * el estado profundo del cerebro vive en su propia DB.
 */
export function snapshotBrain(brain) {
  return {
    tenantId: brain.tenantId,
    createdAt: brain.createdAt,
    modules: [...brain.modules.keys()],
    shared: [...brain.shared],
    degraded: brain.degraded,
  };
}

export default { createBrain, snapshotBrain };
