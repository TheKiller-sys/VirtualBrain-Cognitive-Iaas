// Ejemplo 4: entrenamiento de lenguaje + símbolos.
// OJO: SAL necesita 3 observaciones previas para proponer un símbolo.
import { Cerebro } from '../src/index.js';

const brain = new Cerebro({
  apiKey: process.env.CEREBRO_API_KEY,
  baseUrl: process.env.CEREBRO_BASE_URL || 'http://localhost:3000',
});

// Entrenar con corpus (una línea = una unidad de aprendizaje)
const corpus = [
  'el gato duerme en el sofá',
  'el gato come pescado',
  'el gato duerme en la cama',
  'el perro duerme en el sofá',
].join('\n');

console.log('training:', await brain.training.corpus(corpus, { format: 'lines' }));
console.log('stats:', await brain.language.stats());

// Símbolos: 3 observaciones del mismo dominio antes de esperar candidatos
for (let i = 0; i < 3; i++) {
  await brain.symbols.extract('el gato duerme en el sofá', {
    domain: 'language',
    register: true,
  });
}

console.log('símbolos:', await brain.symbols.list());

// Reglas causales desde SAL (el CWM filtra sourceDomain==='language')
console.log('reglas:', await brain.rules.extract({ source: 'sal' }));
