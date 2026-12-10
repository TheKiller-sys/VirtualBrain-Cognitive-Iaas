// src/conversation/IntentClassifier.js
// V6.0 — IntentClassifier con cobertura universal de intents + toolHints
//        + puente semántico a SAL.
//
// CAMBIOS V6.0:
//   - [NUEVO] 30+ intents nuevos para cubrir "todo tipo de preguntas":
//       pregunta_ubicacion, pregunta_clima, pregunta_hora_fecha,
//       pregunta_tiempo_real, pregunta_noticias, pregunta_deportes,
//       pregunta_precio_cripto, pregunta_cotizacion, pregunta_geografia,
//       pregunta_historia, pregunta_ciencia, pregunta_tecnica,
//       pregunta_codigo, pregunta_matematica, pregunta_definicion,
//       pregunta_traduccion, pregunta_recomendacion, pregunta_como_hacer,
//       pregunta_persona_publica, pregunta_empresa, pregunta_producto,
//       pregunta_receta, pregunta_vuelo, pregunta_distancia,
//       pregunta_agenda, pregunta_email, pregunta_calendario,
//       busqueda_web, peticion_resumen, peticion_calculo,
//       peticion_traduccion, peticion_busqueda_imagen,
//       peticion_codigo, peticion_agenda, peticion_email.
//   - [NUEVO] `analysis.toolHints`: array de nombres de tools que
//       probablemente resuelvan el mensaje. Se usa en ResponseGenerator
//       para forzar tool calling cuando `_isLocationQuery` no aplica.
//   - [NUEVO] `analysis.isQueryLike`: true si el mensaje "parece" una
//       consulta (pregunta, verbo de búsqueda, petición).
//   - [NUEVO] `analysis.requiresRealTimeData`: true si el intent
//       implica información cambiante (clima, precios, noticias, etc.).
//   - [NUEVO] Método público `getIntentCategories()` para que el
//       resto del sistema sepa la taxonomía.
//
// CAMBIOS V5.0 (conservados):
//   - SemanticIntentBridge, clusters semánticos, negación, learner.
//
// CAMBIOS V4.9 (conservados):
//   - Extracción de conceptos, entidades, respuesta fisiológica.

import { systemCore } from '../core/SystemCore.js';

// ============================================================
// TAXONOMÍA DE INTENTS
// ============================================================
// Organizados por categoría para que ResponseGenerator / LLMBridge
// puedan tomar decisiones informadas sobre si usar tools.
// ============================================================

const INTENT_PATTERNS = [
    // ============================================================
    // SOCIAL / CORTESÍA
    // ============================================================
    { intent: 'saludo', patterns: [/\b(hola|buenas|hey|qué tal|qué onda|buenos días|buenas tardes|buenas noches|saludos)\b/i], weight: 1.0 },
    { intent: 'despedida', patterns: [/\b(adiós|adios|chao|chau|hasta luego|nos vemos|me voy|hasta pronto|bye)\b/i], weight: 1.0 },
    { intent: 'agradecimiento', patterns: [/\b(gracias|te agradezco|muy amable|te lo agradezco)\b/i], weight: 1.0 },
    { intent: 'disculpa', patterns: [/\b(perdón|perdon|perdona|disculpa|lo siento)\b/i], weight: 0.9 },

    // ============================================================
    // META — preguntas sobre el propio sistema
    // ============================================================
    { intent: 'pregunta_estado', patterns: [
        /\b(c[oó]mo (est[aá]s|te sientes|te encuentras)|qu[eé] tal est[aá]s|c[oó]mo va todo)\b/i
    ], weight: 1.2 },
    { intent: 'pregunta_identidad', patterns: [
        /\b(qui[eé]n eres|qu[eé] eres|tu nombre|te llamas|c[oó]mo te llamas|eres (un|una|el|la) )\b/i
    ], weight: 1.2 },
    { intent: 'pregunta_capacidad', patterns: [
        /\b(qu[eé] puedes hacer|qu[eé] sabes hacer|para qu[eé] sirves|en qu[eé] me puedes ayudar|qu[eé] funciones tienes|qu[eé] herramientas|qu[eé] tools)\b/i
    ], weight: 1.2 },
    { intent: 'pregunta_opinion', patterns: [
        /\b(qu[eé] opinas|qu[eé] piensas|qu[eé] crees|tu opini[oó]n|qu[eé] te parece)\b/i
    ], weight: 1.1 },

    // ============================================================
    // [NUEVO V6.0] UBICACIÓN / CLIMA / HORA / GEOGRAFÍA
    // ============================================================
    { intent: 'pregunta_ubicacion', patterns: [
        /\b(d[oó]nde estoy|d[oó]nde me encuentro|d[oó]nde me ubico|en qu[eé] lugar estoy|en qu[eé] ciudad estoy|en qu[eé] pa[ií]s estoy)\b/i,
        /\b(mi ubicaci[oó]n|mi posici[oó]n|mi ciudad|mi pa[ií]s|mi zona|mi regi[oó]n|mi barrio|mi entorno|mi [aá]rea)\b/i,
        /\b(qu[eé] lugar es este|qu[eé] ciudad es esta|qu[eé] pa[ií]s es este)\b/i,
        /\b(estoy ubicado|estoy ubicada|estoy en)\b/i,
        /\b(c[oó]mo se llama (esta|la) (ciudad|lugar|calle|zona|regi[oó]n))\b/i,
        /\b(sabes d[oó]nde estoy|sabes d[oó]nde me encuentro|conoces mi ciudad|conoces mi zona|conoces mi entorno)\b/i,
    ], weight: 1.35 },
    { intent: 'pregunta_clima', patterns: [
        /\b(el clima|el tiempo|qu[eé] tiempo hace|qu[eé] tiempo va a hacer|qu[eé] temperatura|qu[eé] temperatura hace)\b/i,
        /\b(va a llover|va a nevar|va a hacer fr[ií]o|va a hacer calor|va a hacer sol)\b/i,
        /\b(hace fr[ií]o|hace calor|hace sol|est[aá] nublado|est[aá] lloviendo|est[aá] nevando)\b/i,
        /\b(cu[aá]ntos grados|el pron[oó]stico|la previsi[oó]n del tiempo)\b/i,
    ], weight: 1.3 },
    { intent: 'pregunta_hora_fecha', patterns: [
        /\b(qu[eé] hora es|qu[eé] hora son|la hora local|hora local|d[ií]me la hora)\b/i,
        /\b(qu[eé] d[ií]a es hoy|qu[eé] fecha es|en qu[eé] d[ií]a estamos|qu[eé] d[ií]a de la semana)\b/i,
        /\b(a qu[eé] d[ií]a estamos|cu[aá]l es la fecha)\b/i,
    ], weight: 1.25 },
    { intent: 'pregunta_geografia', patterns: [
        /\b(cu[aá]l es la capital de|d[oó]nde est[aá]|d[oó]nde queda|d[oó]nde se encuentra)\b/i,
        /\b(cu[aá]ntos habitantes (tiene|hay en)|poblaci[oó]n de|superficie de)\b/i,
        /\b(qu[eé] pa[ií]s|qu[eé] continente|en qu[eé] regi[oó]n)\b/i,
    ], weight: 1.15 },
    { intent: 'pregunta_distancia', patterns: [
        /\b(cu[aá]nto hay de|distancia (entre|de|a)|cu[aá]ntos km hay|cu[aá]ntos kil[oó]metros)\b/i,
        /\b(c[oó]mo llego a|c[oó]mo llegar a|c[oó]mo voy a|ruta (a|hasta|para))\b/i,
        /\b(cu[aá]nto se tarda (en|de|desde)|cu[aá]nto tiempo se tarda)\b/i,
    ], weight: 1.25 },

    // ============================================================
    // [NUEVO V6.0] TIEMPO REAL — datos que cambian
    // ============================================================
    { intent: 'pregunta_noticias', patterns: [
        /\b(noticias|qu[eé] pasa (en|con|hoy)|qu[eé] ha pasado|qu[eé] est[aá] pasando|novedades|actualidad)\b/i,
        /\b([uú]ltima hora|breaking news|titulares|lo [uú]ltimo de)\b/i,
        /\b(noticias (de|sobre|en)|qu[eé] se dice de|qu[eé] est[aá]n diciendo)\b/i,
    ], weight: 1.3 },
    { intent: 'pregunta_tiempo_real', patterns: [
        /\b(datos (actuales|en tiempo real|de hoy|actualizados)|informaci[oó]n (actual|reciente|de [uú]ltima hora))\b/i,
        /\b(c[oó]mo est[aá] (la bolsa|el d[oó]lar|el euro|el ibex|el bitcoin|el precio))\b/i,
        /\b(a cu[aá]nto est[aá]|cu[aá]nto cuesta (ahora|hoy|actualmente)|cu[aá]nto vale (ahora|hoy))\b/i,
    ], weight: 1.3 },
    { intent: 'pregunta_precio_cripto', patterns: [
        /\b(precio (del|de) (bitcoin|btc|ethereum|eth|solana|sol|doge|dogecoin|cardano|ada|xrp|ripple))\b/i,
        /\b(c[oó]mo est[aá] (el bitcoin|el eth|el btc|el eth))\b/i,
        /\b(cu[aá]nto vale (el bitcoin|el eth|un btc|un eth))\b/i,
        /\b(cotizaci[oó]n (del|de) (cripto|bitcoin|ethereum))\b/i,
    ], weight: 1.35 },
    { intent: 'pregunta_cotizacion', patterns: [
        /\b(cambio (euro|d[oó]lar|libra|peso|yen)|cotizaci[oó]n (del|de) (euro|d[oó]lar|libra|peso|yen))\b/i,
        /\b(a cu[aá]nto est[aá] el (euro|d[oó]lar|libra|peso|yen)|cu[aá]ntos (d[oó]lares|euros) son)\b/i,
        /\b(tipo de cambio|convertir (euros?|d[oó]lares?|libras?|pesos?))\b/i,
    ], weight: 1.3 },
    { intent: 'pregunta_deportes', patterns: [
        /\b(c[oó]mo (qued[oó]|va|sali[oó]) (el|la|los|las) (partido|liga|jornada|equipo|selecci[oó]n))\b/i,
        /\b(resultado (del|de|de la) (partido|liga|jornada))\b/i,
        /\b(pr[oó]ximo partido|cl[aá]sico|derbi|final de (la )?champions|final de (la )?copa)\b/i,
        /\b(clasificaci[oó]n de (la )?liga|tabla de posiciones|qui[eé]n va primero)\b/i,
    ], weight: 1.25 },

    // ============================================================
    // [NUEVO V6.0] CONOCIMIENTO — definiciones, historia, ciencia
    // ============================================================
    { intent: 'pregunta_definicion', patterns: [
        /\b(qu[eé] (es|significa) (un|una|el|la|los|las)?\s*[a-záéíóúñ])/i,
        /\b(qu[eé] quiere decir|significado de|definici[oó]n de|define)\b/i,
        /\b(a qu[eé] se refiere|qu[eé] se entiende por)\b/i,
    ], weight: 1.2 },
    { intent: 'pregunta_historia', patterns: [
        /\b(qui[eé]n (fue|era|invent[oó]|descubri[oó])|cu[aá]ndo (fue|pas[oó]|se invent[oó]))\b/i,
        /\b(en qu[eé] a[ñn]o|en qu[eé] siglo|historia de|origen de|fundaci[oó]n de)\b/i,
        /\b(guerra (de|del|mundial)|revoluci[oó]n (francesa|industrial|rusa))\b/i,
    ], weight: 1.1 },
    { intent: 'pregunta_ciencia', patterns: [
        /\b(qu[eé] es (la gravedad|el adn|un agujero negro|la relatividad|la fusi[oó]n|la fisi[oó]n))\b/i,
        /\b(c[oó]mo funciona (el|la|un|una) [a-záéíóúñ])/i,
        /\b(por qu[eé] (el cielo es azul|llueve|hay mareas|brilla el sol))\b/i,
        /\b(f[oó]rmula (de|qu[ií]mica)|ecuaci[oó]n (de|de la))\b/i,
    ], weight: 1.15 },
    { intent: 'pregunta_matematica', patterns: [
        /\b(cu[aá]nto es \d|calcula|resuelve|cu[aá]nto da|cu[aá]nto vale la (ecuaci[oó]n|operaci[oó]n))\b/i,
        /\b(ra[ií]z (cuadrada|de)|logaritmo|integral|derivada|matriz|determinante)\b/i,
        /\b([\d]+\s*[\+\-\*\/\^%]\s*[\d]+)\b/,
    ], weight: 1.25 },

    // ============================================================
    // [NUEVO V6.0] TECNOLOGÍA — código, técnico
    // ============================================================
    { intent: 'pregunta_codigo', patterns: [
        /\b(c[oó]digo|funci[oó]n|algoritmo|snippet|script|programa(ci[oó]n)?)\b/i,
        /\b(en (python|javascript|typescript|java|c\+\+|rust|go|ruby|php|swift|kotlin))\b/i,
        /\b(error|bug|excepci[oó]n|stack ?trace|compilaci[oó]n|debug)\b/i,
        /\b(regex|sql|query|endpoint|api|json|xml|html|css|react|vue|node)\b/i,
    ], weight: 1.3 },
    { intent: 'pregunta_tecnica', patterns: [
        /\b(servidor|cliente|base de datos|backend|frontend|deploy|hosting|docker|kubernetes)\b/i,
        /\b(red(es)?|protocolo|http|tcp|ip|dns|ssl|tls|cifrado|encriptaci[oó]n)\b/i,
        /\b(ram|cpu|gpu|disco|almacenamiento|memoria|procesador)\b/i,
    ], weight: 1.15 },

    // ============================================================
    // [NUEVO V6.0] BÚSQUEDAS Y PETICIONES EXPLÍCITAS
    // ============================================================
    { intent: 'busqueda_web', patterns: [
        /\b(busca(me)?|b[uú]scame|encuentra(me)?|investiga(me)?|averigua(me)?)\b/i,
        /\b(googlea|b[uú]scalo en (google|internet|la web)|consulta (en|por) (internet|la web))\b/i,
        /\b(quiero saber (sobre|de|acerca de)|informaci[oó]n (sobre|de|acerca de))\b/i,
        /\b(qui[eé]n es [A-ZÁÉÍÓÚÑ]|qu[eé] es [A-ZÁÉÍÓÚÑ]|qu[eé] pas[oó] con)\b/,
    ], weight: 1.3 },
    { intent: 'pregunta_persona_publica', patterns: [
        /\b(qui[eé]n es|qui[eé]n fue|qui[eé]n era)\s+[A-ZÁÉÍÓÚÑ][a-záéíóúñ]+/,
        /\b(biograf[ií]a de|vida de|obra de|qu[eé] hizo)\b/i,
    ], weight: 1.2 },
    { intent: 'pregunta_empresa', patterns: [
        /\b(qu[eé] es (la empresa|la compa[ñn][ií]a|el banco|la marca))\b/i,
        /\b(fundador(es)? de|qui[eé]n fund[oó]|cu[aá]ndo se fund[oó]|sede de|CEO de)\b/i,
        /\b(acciones de|valor de (la empresa|la marca))\b/i,
    ], weight: 1.15 },
    { intent: 'pregunta_producto', patterns: [
        /\b(opiniones (sobre|de)|rese[ñn]a(s)? de|review(s)? de|merece la pena)\b/i,
        /\b(comparativa (de|entre)|cu[aá]l es mejor|qu[eé] me recomiendas (para|entre))\b/i,
        /\b(precio de (un|una|el|la)|d[oó]nde comprar|d[oó]nde encontrar)\b/i,
    ], weight: 1.2 },
    { intent: 'pregunta_receta', patterns: [
        /\b(receta (de|para)|c[oó]mo se (hace|prepara|cocina)|c[oó]mo hacer (una|un))\b/i,
        /\b(ingredientes (de|para)|pasos (para|de) (cocinar|preparar))\b/i,
    ], weight: 1.15 },
    { intent: 'pregunta_vuelo', patterns: [
        /\b(vuelo(s)? (de|desde|a|hacia)|billete(s)? de avi[oó]n|pasaje(s)? de avi[oó]n)\b/i,
        /\b(precio (del|de) vuelo|cu[aá]nto cuesta volar|ruta a[eé]rea)\b/i,
        /\b(estado del vuelo|vuelo (retrasado|cancelado))\b/i,
    ], weight: 1.2 },

    // ============================================================
    // [NUEVO V6.0] PRODUCTIVIDAD — calendario, email, tareas
    // ============================================================
    { intent: 'pregunta_agenda', patterns: [
        /\b(qu[eé] tengo (hoy|ma[ñn]ana|esta semana|el lunes|el martes)|mi agenda|mis eventos|mi calendario)\b/i,
        /\b(pr[oó]xima reuni[oó]n|pr[oó]ximo evento|qu[eé] citas tengo|qu[eé] tengo pendiente)\b/i,
    ], weight: 1.3 },
    { intent: 'pregunta_email', patterns: [
        /\b(mis (emails?|correos?)|mi (inbox|bandeja de entrada)|tengo (emails?|correos?) (nuevos|sin leer))\b/i,
        /\b(qu[eé] me ha (llegado|escrito)|revisa (el correo|mi email)|busca en (el correo|gmail))\b/i,
    ], weight: 1.3 },
    { intent: 'peticion_email', patterns: [
        /\b(env[ií]a (un )?(email|correo)|escribe (un )?(email|correo)|manda (un )?(email|correo))\b/i,
        /\b(borrador (de|para) (email|correo)|redacta (un|el) (email|correo))\b/i,
    ], weight: 1.35 },
    { intent: 'peticion_agenda', patterns: [
        /\b(agenda|crea (un|el) evento|a[ñn][aá]deme (un|el) (evento|recordatorio)|reserva (una|la) (reuni[oó]n|cita))\b/i,
        /\b(recu[eé]rdame|pon (un )?recordatorio|apunta (en|a) la agenda)\b/i,
    ], weight: 1.35 },

    // ============================================================
    // [NUEVO V6.0] TRADUCCIÓN Y RESÚMENES
    // ============================================================
    { intent: 'peticion_traduccion', patterns: [
        /\b(traduce(me)?|c[oó]mo se dice|c[oó]mo se dice (en|al)|traducci[oó]n (de|al|en))\b/i,
        /\b(en (ingl[eé]s|franc[eé]s|alem[aá]n|italiano|portugu[eé]s|japon[eé]s|chino)|al (ingl[eé]s|franc[eé]s|alem[aá]n|italiano))\b/i,
    ], weight: 1.3 },
    { intent: 'peticion_resumen', patterns: [
        /\b(resume(me)?|haz(me)? un resumen|resumen (de|del|de la)|s[ií]ntesis de)\b/i,
        /\b(en pocas palabras|brevemente|en dos l[ií]neas|tl;?dr|demasiado largo no lo leo)\b/i,
    ], weight: 1.2 },

    // ============================================================
    // [NUEVO V6.0] RECOMENDACIONES
    // ============================================================
    { intent: 'pregunta_recomendacion', patterns: [
        /\b(qu[eé] me recomiendas|recomi[eé]ndame|sugi[eé]reme|qu[eé] me sugieres)\b/i,
        /\b(qu[eé] (libro|pel[ií]cula|serie|m[uú]sica|restaurante|bar|caf[eé]|hotel|destino|ciudad) me recomiendas)\b/i,
        /\b(quiero (algo|un|una) (para|que)|d[oó]nde puedo (comer|cenar|tomar|ir))\b/i,
    ], weight: 1.25 },

    // ============================================================
    // [NUEVO V6.0] CÓMO HACER — tutoriales
    // ============================================================
    { intent: 'pregunta_como_hacer', patterns: [
        /\b(c[oó]mo (se )?(hace|hacer|preparar|cocinar|arreglar|reparar|instalar|configurar|usar))\b/i,
        /\b(c[oó]mo puedo|c[oó]mo hago para|c[oó]mo se (puede|podr[ií]a))\b/i,
        /\b(pasos (para|de)|tutorial (de|para)|gu[ií]a (de|para))\b/i,
    ], weight: 1.2 },

    // ============================================================
    // EMOCIONAL
    // ============================================================
    { intent: 'expresion_tristeza', patterns: [
        /\b(estoy|me siento|ando|me encuentro)\b.*\b(triste|mal|deprimido|depre|baj[oó]n|sin [aá]nimo|desanimado|vac[ií]o|solo|sola)\b/i,
        /\b(llorar|llorando|quiero llorar|me dan ganas de llorar|no puedo m[aá]s)\b/i
    ], weight: 1.3 },
    { intent: 'expresion_ansiedad', patterns: [
        /\b(estoy|me siento|ando|me encuentro)\b.*\b(ansioso|ansiosa|nervioso|nerviosa|inquieto|inquieta|preocupado|preocupada|angustiado|angustiada)\b/i,
        /\b(no puedo dejar de pensar|me da ansiedad|me da miedo|tengo miedo)\b/i
    ], weight: 1.3 },
    { intent: 'expresion_ira', patterns: [
        /\b(estoy|me siento)\b.*\b(enfadado|enfadada|furioso|furiosa|enojado|enojada|molesto|molesta|irritado|irritada|harto|harta)\b/i,
        /\b(me saca de quicio|me cabrea|me da rabia|estoy que ardo)\b/i
    ], weight: 1.3 },
    { intent: 'expresion_alegria', patterns: [
        /\b(estoy|me siento|ando)\b.*\b(feliz|contento|contenta|alegre|genial|emocionado|emocionada|ilusionado|ilusionada|euf[oó]rico|euf[oó]rica)\b/i,
        /\b(me siento muy bien|estoy de maravilla|qu[eé] bien todo)\b/i
    ], weight: 1.3 },
    { intent: 'expresion_cansancio', patterns: [
        /\b(estoy|me siento|ando)\b.*\b(cansado|cansada|agotado|agotada|fatigado|fatigada|sin energ[ií]a|fundido|fundida|muerto de|muerta de)\b/i
    ], weight: 1.2 },
    { intent: 'expresion_confusion', patterns: [
        /\b(estoy|me siento)\b.*\b(confundido|confundida|perdido|perdida|desorientado|desorientada)\b/i,
        /\b(no s[eé] qu[eé] hacer|no s[eé] por d[oó]nde empezar|no entiendo nada)\b/i
    ], weight: 1.2 },

    // ============================================================
    // PETICIONES
    // ============================================================
    { intent: 'solicitud_ayuda', patterns: [
        /\b(ay[uú]dame|necesito ayuda|me puedes ayudar|puedes ayudarme|auxilio|socorro)\b/i
    ], weight: 1.4 },
    { intent: 'solicitud_consejo', patterns: [
        /\b(qu[eé] hago|qu[eé] deber[ií]a|me recomiendas|qu[eé] me aconsejas|consejo|alg[uú]n consejo|qu[eé] har[ií]as t[uú])\b/i
    ], weight: 1.3 },
    { intent: 'peticion_escucha', patterns: [
        /\b(necesito hablar|puedo contarte|te cuento algo|quiero contarte|puedo desahogarme)\b/i
    ], weight: 1.3 },
    { intent: 'peticion_calculo', patterns: [
        /\b(calcula(me)?|resuelve(me)?|cu[aá]nto es|cu[aá]nto da|haz la (cuenta|operaci[oó]n))\b/i,
        /\b(suma(me)?|resta(me)?|multiplica(me)?|divide(me)?|eleva(me)?)\b/i,
    ], weight: 1.3 },
    { intent: 'peticion_busqueda_imagen', patterns: [
        /\b(busca(me)? (una |unas |la |las )?(imagen|im[aá]genes|foto|fotos|picture|wallpaper))\b/i,
        /\b(ens[eé][ñn]ame (una |unas )?(imagen|foto)|quiero ver (una )?foto)\b/i,
    ], weight: 1.25 },

    // ============================================================
    // TEMAS
    // ============================================================
    { intent: 'tema_relaciones', patterns: [
        /\b(pareja|novio|novia|marido|esposo|esposa|amigo|amiga|familia|madre|padre|hermano|hermana|hijo|hija|relaci[oó]n)\b/i
    ], weight: 1.0 },
    { intent: 'tema_trabajo', patterns: [
        /\b(trabajo|empleo|jefe|jefa|oficina|compa[ñn]ero de trabajo|compa[ñn]era de trabajo|carrera|profesi[oó]n|proyecto|empresa)\b/i
    ], weight: 1.0 },
    { intent: 'tema_estudio', patterns: [
        /\b(estudiar|estudio|examen|universidad|colegio|instituto|tarea|tesis|materia|aprender)\b/i
    ], weight: 1.0 },
    { intent: 'tema_salud', patterns: [
        /\b(salud|enfermo|enferma|m[eé]dico|hospital|dolor|s[ií]ntoma|diagn[oó]stico|terapia|terapeuta)\b/i
    ], weight: 1.0 },
    { intent: 'tema_muerte', patterns: [
        /\b(morir|muerte|fallecer|falleci[oó]|duelo|luto|perd[ií] a)\b/i
    ], weight: 1.2 },
    { intent: 'filosofia', patterns: [
        /\b(sentido de la vida|por qu[eé] existimos|qu[eé] es la consciencia|libre albedr[ií]o|el alma|la muerte|qu[eé] hay despu[eé]s|el universo|qu[eé] somos)\b/i
    ], weight: 1.1 },
    { intent: 'decision', patterns: [
        /\b(deber[ií]a|debo|tengo que decidir|dos opciones|opci[oó]n a|opci[oó]n b|no s[eé] si|estoy entre)\b/i
    ], weight: 1.1 },
    { intent: 'peligro', patterns: [
        /\b(peligro|urgente|emergencia|ayuda urgente|me est[aá]n|me amenaza|me atacan)\b/i
    ], weight: 1.5 },
];

// ============================================================
// [NUEVO V6.0] INTENTS QUE REQUIEREN DATOS EN TIEMPO REAL
// ============================================================
const REAL_TIME_INTENTS = new Set([
    'pregunta_ubicacion',
    'pregunta_clima',
    'pregunta_hora_fecha',
    'pregunta_noticias',
    'pregunta_tiempo_real',
    'pregunta_precio_cripto',
    'pregunta_cotizacion',
    'pregunta_deportes',
    'pregunta_distancia',
    'pregunta_vuelo',
    'pregunta_agenda',
    'pregunta_email',
    'pregunta_empresa',
    'pregunta_producto',
    'busqueda_web',
    'pregunta_persona_publica',
]);

// ============================================================
// [NUEVO V6.0] INTENTS QUE SIEMPRE DEBERÍAN PROBAR TOOLS
// ============================================================
// Estos intents se benefician de tool calling incluso si el usuario
// no menciona explícitamente "busca" o "consulta".
// ============================================================
const TOOL_FRIENDLY_INTENTS = new Set([
    'pregunta_ubicacion',
    'pregunta_clima',
    'pregunta_hora_fecha',
    'pregunta_geografia',
    'pregunta_distancia',
    'pregunta_noticias',
    'pregunta_tiempo_real',
    'pregunta_precio_cripto',
    'pregunta_cotizacion',
    'pregunta_deportes',
    'pregunta_definicion',
    'pregunta_historia',
    'pregunta_ciencia',
    'pregunta_matematica',
    'pregunta_codigo',
    'pregunta_tecnica',
    'pregunta_persona_publica',
    'pregunta_empresa',
    'pregunta_producto',
    'pregunta_receta',
    'pregunta_vuelo',
    'pregunta_agenda',
    'pregunta_email',
    'pregunta_recomendacion',
    'pregunta_como_hacer',
    'busqueda_web',
    'peticion_traduccion',
    'peticion_resumen',
    'peticion_calculo',
    'peticion_busqueda_imagen',
    'peticion_email',
    'peticion_agenda',
]);

// ============================================================
// [NUEVO V6.0] MAPEO INTENT → TOOL HINTS
// ============================================================
// Cada intent sugiere qué tools conviene intentar. ResponseGenerator
// pasa esta lista al LLM para que decida si llamarlas.
// ============================================================
const INTENT_TOOL_HINTS = {
    pregunta_ubicacion:      ['mapbox_reverse', 'mapbox_geocode', 'get_weather'],
    pregunta_clima:          ['get_weather', 'web_search'],
    pregunta_hora_fecha:     ['get_current_time'],
    pregunta_geografia:      ['wikipedia_summary', 'web_search'],
    pregunta_distancia:      ['maps_route', 'maps_geocode', 'mapbox_geocode'],
    pregunta_noticias:       ['get_news', 'web_search', 'hackernews_top'],
    pregunta_tiempo_real:    ['web_search', 'get_news'],
    pregunta_precio_cripto:  ['crypto_price', 'web_search'],
    pregunta_cotizacion:     ['exchange_rate', 'web_search'],
    pregunta_deportes:       ['web_search', 'get_news'],
    pregunta_definicion:     ['wikipedia_summary', 'dictionary', 'web_search'],
    pregunta_historia:       ['wikipedia_summary', 'web_search'],
    pregunta_ciencia:        ['wikipedia_summary', 'web_search'],
    pregunta_matematica:     ['math_eval'],
    pregunta_codigo:         ['github_search', 'stackexchange_search', 'web_search'],
    pregunta_tecnica:        ['stackexchange_search', 'web_search'],
    pregunta_persona_publica:['wikipedia_summary', 'web_search'],
    pregunta_empresa:        ['wikipedia_summary', 'web_search'],
    pregunta_producto:       ['web_search', 'fetch_url'],
    pregunta_receta:         ['web_search', 'fetch_url'],
    pregunta_vuelo:          ['web_search'],
    pregunta_agenda:         ['calendar_list_events'],
    pregunta_email:          ['gmail_list_inbox', 'gmail_search'],
    pregunta_recomendacion:  ['web_search', 'mapbox_nearby'],
    pregunta_como_hacer:     ['web_search', 'fetch_url', 'stackexchange_search'],
    busqueda_web:            ['web_search', 'fetch_url'],
    peticion_traduccion:     ['translate'],
    peticion_resumen:        ['fetch_url', 'web_search'],
    peticion_calculo:        ['math_eval'],
    peticion_busqueda_imagen:['unsplash_search'],
    peticion_email:          ['email_send', 'gmail_create_draft'],
    peticion_agenda:         ['calendar_create_event', 'tasks_create'],
};

// ============================================================
// [NUEVO V6.0] PATRONES QUE INDICAN "ES UNA CONSULTA"
// ============================================================
const QUERY_MARKERS = [
    /\?/,
    /\b(qu[eé]|qui[eé]n|cu[aá]l|cu[aá]ndo|d[oó]nde|c[oó]mo|cu[aá]nto|por qu[eé]|para qu[eé])\b/i,
    /\b(busca(me)?|b[uú]scame|encuentra(me)?|investiga(me)?|averigua(me)?)\b/i,
    /\b(dime|cu[eé]ntame|expl[ií]came|dame|mu[eé]strame|ens[eé][ñn]ame)\b/i,
    /\b(necesito saber|quiero saber|me gustar[ií]a saber|sabes si|sabes cu[aá]ndo|sabes d[oó]nde)\b/i,
    /\b(calcula(me)?|resuelve(me)?|traduce(me)?|resume(me)?)\b/i,
];

// ============================================================
// CLUSTERS SEMÁNTICOS (conservados)
// ============================================================
const SEMANTIC_CLUSTERS = {
    tristeza: {
        core: ['triste', 'tristeza', 'melancolía', 'melancolia', 'depresión', 'depresion'],
        related: ['vacío', 'vacio', 'solo', 'sola', 'llorar', 'llorando', 'desanimado', 'desanimada'],
        phrases: ['no puedo más', 'no puedo mas', 'sin ganas', 'sin ánimo', 'sin animo'],
    },
    ansiedad: {
        core: ['ansioso', 'ansiosa', 'ansiedad', 'nervioso', 'nerviosa', 'angustia'],
        related: ['preocupado', 'preocupada', 'inquieto', 'inquieta', 'tenso', 'tensa'],
        phrases: ['no puedo dejar de pensar', 'me da miedo', 'me da ansiedad', 'no me puedo relajar'],
    },
    ira: {
        core: ['ira', 'furioso', 'furiosa', 'enfadado', 'enfadada', 'rabia'],
        related: ['enojado', 'enojada', 'molesto', 'molesta', 'harto', 'harta'],
        phrases: ['me saca de quicio', 'me cabrea', 'estoy que ardo'],
    },
    alegria: {
        core: ['alegría', 'alegria', 'feliz', 'felicidad', 'euforia'],
        related: ['contento', 'contenta', 'genial', 'emocionado', 'emocionada'],
        phrases: ['me siento bien', 'estoy de maravilla', 'todo va bien'],
    },
    miedo: {
        core: ['miedo', 'terror', 'pánico', 'panico'],
        related: ['asustado', 'asustada', 'aterrado', 'aterrada'],
        phrases: ['tengo miedo', 'me da terror', 'estoy asustado'],
    },
    confusion: {
        core: ['confusión', 'confusion', 'perdido', 'perdida'],
        related: ['desorientado', 'desorientada', 'despistado', 'despistada'],
        phrases: ['no sé qué hacer', 'no se que hacer', 'no entiendo nada'],
    },
};

const NEGATION_WORDS = ['no', 'nunca', 'jamás', 'jamas', 'tampoco', 'ni'];

const INTENSIFIERS = {
    'muy': 1.3, 'muchísimo': 1.5, 'muchisimo': 1.5, 'demasiado': 1.4,
    'súper': 1.3, 'super': 1.3, 're': 1.15, 'ultra': 1.4,
    'extremadamente': 1.5, 'terriblemente': 1.4, 'horriblemente': 1.4,
    'completamente': 1.3, 'totalmente': 1.3, 'absolutamente': 1.35
};

const ATTENUATORS = {
    'un poco': 0.7, 'algo': 0.8, 'ligeramente': 0.6, 'levemente': 0.6,
    'medianamente': 0.75, 'moderadamente': 0.8, 'apenas': 0.5,
    'casi': 0.7, 'a veces': 0.8
};

const CONCEPT_MAP = {
    'mamá': 'madre', 'mama': 'madre', 'madre': 'madre',
    'papá': 'padre', 'papa': 'padre', 'padre': 'padre',
    'hermano': 'hermano', 'hermana': 'hermana',
    'hijo': 'hijo', 'hija': 'hija',
    'pareja': 'pareja', 'novio': 'pareja', 'novia': 'pareja',
    'esposo': 'pareja', 'esposa': 'pareja',
    'marido': 'pareja', 'mujer': 'pareja',
    'triste': 'tristeza', 'tristeza': 'tristeza',
    'feliz': 'alegria', 'felicidad': 'alegria', 'alegre': 'alegria', 'alegria': 'alegria',
    'enojado': 'ira', 'enfadado': 'ira', 'ira': 'ira', 'furioso': 'ira',
    'asustado': 'miedo', 'miedo': 'miedo', 'aterrado': 'miedo',
    'trabajo': 'trabajo', 'empleo': 'trabajo', 'laboral': 'trabajo',
    'jefe': 'jefe', 'jefa': 'jefe', 'oficina': 'trabajo',
    'proyecto': 'proyecto', 'carrera': 'carrera', 'profesión': 'carrera',
    'médico': 'salud', 'medico': 'salud', 'doctor': 'salud', 'doctora': 'salud',
    'hospital': 'salud', 'enfermedad': 'salud', 'enfermo': 'salud', 'enferma': 'salud',
    'universidad': 'estudio', 'colegio': 'estudio', 'instituto': 'estudio',
    'examen': 'estudio', 'tesis': 'estudio', 'tarea': 'estudio',
    'duelo': 'duelo', 'luto': 'duelo', 'muerte': 'muerte', 'muerto': 'muerte',
};

const ENTITY_STOPWORDS = new Set([
    'el', 'la', 'los', 'las', 'un', 'una', 'unos', 'unas',
    'de', 'del', 'a', 'al', 'en', 'con', 'por', 'para', 'sin', 'sobre',
    'y', 'o', 'u', 'pero', 'sino', 'que', 'qué', 'quien', 'quién',
    'es', 'son', 'está', 'están', 'estoy', 'estás', 'estamos',
    'ser', 'estar', 'tener', 'hacer', 'voy', 'vas', 'va',
    'yo', 'tú', 'él', 'ella', 'nosotros', 'ustedes', 'ellos', 'ellas',
    'me', 'te', 'se', 'nos', 'os', 'mi', 'tu', 'su', 'mis', 'tus', 'sus',
    'muy', 'más', 'mas', 'menos', 'poco', 'mucho', 'tanto',
    'aquí', 'ahí', 'allí', 'allá', 'acá',
    'este', 'esta', 'esto', 'ese', 'esa', 'eso', 'aquel', 'aquella',
    'nuestro', 'vuestro',
    'ya', 'aún', 'aun', 'todavía', 'siempre', 'nunca', 'jamás',
    'bien', 'mal', 'así', 'tan', 'como', 'cuando', 'donde',
    'si', 'sí', 'no', 'ni', 'también', 'tampoco',
    'porque', 'pues', 'entonces', 'luego', 'ahora', 'después', 'antes',
    'hoy', 'ayer', 'mañana'
]);

const SENTIMENT_POSITIVE_WORDS = new Set([
    'bien', 'bueno', 'buena', 'feliz', 'contento', 'contenta', 'alegre',
    'genial', 'excelente', 'maravilloso', 'maravillosa', 'fantástico',
    'estupendo', 'increíble', 'amor', 'amoroso', 'gracias', 'gracioso',
    'mejor', 'mejorando', 'orgulloso', 'orgullosa', 'esperanza',
    'bonito', 'bonita', 'lindo', 'linda', 'hermoso', 'hermosa',
    'tranquilo', 'tranquila', 'calmado', 'calmada', 'paz',
    'éxito', 'logro', 'logré', 'gané', 'aprendí', 'crecí', 'avancé',
    'ilusionado', 'ilusionada', 'emocionado', 'emocionada',
    'optimista', 'positivo', 'positiva', 'agradable', 'cómodo'
]);

const SENTIMENT_NEGATIVE_WORDS = new Set([
    'mal', 'malo', 'mala', 'triste', 'tristeza', 'deprimido', 'deprimida',
    'ansioso', 'ansiosa', 'ansiedad', 'miedo', 'terror', 'pánico',
    'enfadado', 'enfadada', 'furioso', 'furiosa', 'ira', 'rabia',
    'enojado', 'enojada', 'molesto', 'molesta', 'harto', 'harta',
    'cansado', 'cansada', 'agotado', 'agotada', 'fatigado',
    'solo', 'sola', 'soledad', 'perdido', 'perdida',
    'dolor', 'duele', 'sufrir', 'sufro', 'sufrimiento',
    'error', 'fracaso', 'fracasé', 'perdí', 'fallé', 'fallo',
    'horrible', 'terrible', 'fatal', 'asqueroso', 'asquerosa',
    'enfermo', 'enferma', 'enfermedad', 'muerto', 'muerte', 'murió',
    'difícil', 'complicado', 'complicada', 'duro', 'dura',
    'problema', 'problemas', 'conflicto', 'pelea', 'discusión',
    'miente', 'mentira', 'traición', 'traicionó',
    'inútil', 'inservible', 'incompetente'
]);

const SENTIMENT_POSITIVE_PHRASES = ['me siento bien', 'estoy bien', 'todo bien', 'mucho mejor', 'me alegra'];
const SENTIMENT_NEGATIVE_PHRASES = [
    'no puedo', 'no sé', 'no se', 'no sirvo', 'no valgo', 'no aguanto',
    'no puedo más', 'no puedo mas', 'me siento mal', 'estoy harto', 'estoy harta', 'no tengo ganas'
];

// ============================================================
// SEMANTIC INTENT BRIDGE — puente a SAL (conservado)
// ============================================================
class SemanticIntentBridge {
    constructor() {
        this.symbolIntentVotes = new Map();
        this.maxTokensTracked = 5000;
        this.maxIntentsPerToken = 10;

        this.metrics = {
            learnedVotes: 0,
            queriedBoosts: 0,
            boostsThatFlippedIntent: 0,
            salNotAvailable: 0,
            salErrors: 0,
        };
    }

    learn(tokens, intent, confidence) {
        if (!intent || !Array.isArray(tokens) || tokens.length === 0) return;
        if (confidence < 0.5) return;

        const sal = this._getSAL();

        for (const token of tokens) {
            if (token.length < 4) continue;
            if (ENTITY_STOPWORDS.has(token)) continue;
            if (sal && !sal.findSymbol(token)) continue;

            let votes = this.symbolIntentVotes.get(token);
            if (!votes) {
                votes = new Map();
                this.symbolIntentVotes.set(token, votes);
            }

            const prev = votes.get(intent) || 0;
            const boost = confidence * 0.5;
            votes.set(intent, prev + boost);

            if (votes.size > this.maxIntentsPerToken) {
                const sorted = [...votes.entries()].sort((a, b) => b[1] - a[1]);
                this.symbolIntentVotes.set(token, new Map(sorted.slice(0, this.maxIntentsPerToken)));
            }

            this.metrics.learnedVotes++;
        }

        if (this.symbolIntentVotes.size > this.maxTokensTracked) {
            const sorted = [...this.symbolIntentVotes.entries()]
                .sort((a, b) => {
                    const aSum = [...a[1].values()].reduce((s, v) => s + v, 0);
                    const bSum = [...b[1].values()].reduce((s, v) => s + v, 0);
                    return bSum - aSum;
                })
                .slice(0, Math.floor(this.maxTokensTracked * 0.8));
            this.symbolIntentVotes = new Map(sorted);
        }
    }

    query(tokens) {
        if (!Array.isArray(tokens) || tokens.length === 0) return [];

        const sal = this._getSAL();
        if (!sal) {
            this.metrics.salNotAvailable++;
            return [];
        }

        const intentScores = new Map();
        const intentHits = new Map();

        for (const token of tokens) {
            if (token.length < 4) continue;
            if (ENTITY_STOPWORDS.has(token)) continue;
            if (!sal.findSymbol(token)) continue;

            const votes = this.symbolIntentVotes.get(token);
            if (!votes) continue;

            for (const [intent, score] of votes) {
                intentScores.set(intent, (intentScores.get(intent) || 0) + score);
                if (!intentHits.has(intent)) intentHits.set(intent, []);
                intentHits.get(intent).push(token);
            }
        }

        if (intentScores.size === 0) return [];

        return [...intentScores.entries()]
            .sort((a, b) => b[1] - a[1])
            .slice(0, 3)
            .map(([intent, score]) => ({
                intent,
                score: +score.toFixed(3),
                hits: (intentHits.get(intent) || []).slice(0, 3),
                source: 'semantic_bridge',
            }));
    }

    _getSAL() {
        try {
            return systemCore.modules.get('SAL') || null;
        } catch (err) {
            this.metrics.salErrors++;
            return null;
        }
    }

    getStats() {
        return {
            tokensTracked: this.symbolIntentVotes.size,
            metrics: { ...this.metrics },
            topTokens: [...this.symbolIntentVotes.entries()]
                .sort((a, b) => {
                    const aSum = [...a[1].values()].reduce((s, v) => s + v, 0);
                    const bSum = [...b[1].values()].reduce((s, v) => s + v, 0);
                    return bSum - aSum;
                })
                .slice(0, 10)
                .map(([token, votes]) => ({
                    token,
                    topIntent: [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] || null,
                    totalVotes: +[...votes.values()].reduce((s, v) => s + v, 0).toFixed(2),
                })),
        };
    }

    export() {
        return {
            symbolIntentVotes: Array.from(this.symbolIntentVotes.entries())
                .map(([token, votes]) => [token, Array.from(votes.entries())]),
            metrics: { ...this.metrics },
        };
    }

    import(data) {
        if (!data || typeof data !== 'object') return false;
        try {
            if (Array.isArray(data.symbolIntentVotes)) {
                this.symbolIntentVotes = new Map(
                    data.symbolIntentVotes.map(([token, entries]) => [token, new Map(entries)])
                );
            }
            if (data.metrics) this.metrics = { ...this.metrics, ...data.metrics };
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.symbolIntentVotes = new Map();
        this.metrics = {
            learnedVotes: 0,
            queriedBoosts: 0,
            boostsThatFlippedIntent: 0,
            salNotAvailable: 0,
            salErrors: 0,
        };
    }
}

// ============================================================
// INTENT LEARNER (conservado)
// ============================================================
class IntentLearner {
    constructor() {
        this.corrections = new Map();
        this.newPatterns = new Map();
    }

    correct(message, wrongIntent, correctIntent) {
        if (!message || !correctIntent) return;
        const normalized = this._normalize(message);
        const key = `${wrongIntent}→${correctIntent}`;

        const existing = this.corrections.get(key) || {
            message, normalized, wrongIntent, correctIntent, count: 0,
        };
        existing.count++;
        this.corrections.set(key, existing);

        if (existing.count >= 3) this._createPattern(existing);
    }

    _createPattern(correction) {
        const words = correction.normalized.match(/\b[a-záéíóúñü]{4,}\b/g) || [];
        if (words.length === 0) return;

        const pattern = words.map(w => this._escapeRegex(w)).join('|');
        const regex = new RegExp(`\\b(${pattern})\\b`, 'i');

        this.newPatterns.set(correction.correctIntent, {
            pattern: regex, weight: 1.3,
            createdAt: Date.now(),
            examples: [correction.message],
        });
    }

    apply(tokens, normalizedText) {
        const extra = [];
        for (const [intent, pattern] of this.newPatterns) {
            if (pattern.pattern.test(normalizedText)) {
                extra.push({
                    intent, weight: pattern.weight,
                    match: 'learned_pattern', learned: true,
                });
            }
        }
        return extra;
    }

    _normalize(text) {
        return text.toLowerCase()
            .replace(/[¡¿]/g, '')
            .replace(/[^a-záéíóúñü0-9\s?!.,;:]/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    _escapeRegex(s) {
        return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }

    getStats() {
        return { corrections: this.corrections.size, learnedPatterns: this.newPatterns.size };
    }

    export() {
        return {
            corrections: Array.from(this.corrections.entries()),
            newPatterns: Array.from(this.newPatterns.entries()).map(([k, v]) => [
                k, { ...v, pattern: v.pattern.source, flags: v.pattern.flags }
            ]),
        };
    }

    import(data) {
        if (!data) return false;
        try {
            if (Array.isArray(data.corrections)) {
                this.corrections = new Map(data.corrections);
            }
            if (Array.isArray(data.newPatterns)) {
                for (const [k, v] of data.newPatterns) {
                    this.newPatterns.set(k, {
                        ...v,
                        pattern: new RegExp(v.pattern, v.flags || 'i'),
                    });
                }
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    reset() {
        this.corrections = new Map();
        this.newPatterns = new Map();
    }
}

// ============================================================
// INTENT CLASSIFIER V6.0
// ============================================================
export class IntentClassifier {
    static _learner = new IntentLearner();
    static _bridge = new SemanticIntentBridge();

    static classify(message) {
        if (!message || typeof message !== 'string') return this._emptyAnalysis();

        const raw = message.trim();
        const normalized = this._normalize(raw);
        const tokens = this._tokenize(normalized);

        const metadata = {
            hasExclamation: /[!¡]/.test(raw),
            hasQuestion: /[?¿]/.test(raw),
            hasEllipsis: /\.{2,}|…/.test(raw),
            isAllCaps: raw.length > 3 && raw === raw.toUpperCase() && /[A-ZÁÉÍÓÚÑ]/.test(raw),
            wordCount: tokens.length,
            charCount: raw.length,
        };

        const negated = this._detectNegation(tokens);
        const questionType = this._detectQuestionType(normalized);
        const { score: rawSentiment, hits: sentimentHits } = this._analyzeSentiment(tokens, normalized);
        let intensity = this._computeIntensity(tokens, metadata, rawSentiment);
        let sentiment = negated ? -rawSentiment * 0.7 : rawSentiment;

        // ============================================================
        // MATCH DE PATRONES
        // ============================================================
        const matches = [];
        for (const ip of INTENT_PATTERNS) {
            for (const pattern of ip.patterns) {
                const m = raw.match(pattern);
                if (m) {
                    const localNegated = this._isLocalNegation(raw, m.index, m[0].length);
                    const effectiveWeight = ip.weight * (localNegated ? 0.3 : 1.0);
                    matches.push({
                        intent: ip.intent,
                        weight: effectiveWeight,
                        match: m[0],
                        localNegated,
                        source: 'regex',
                    });
                    break;
                }
            }
        }

        // ============================================================
        // MATCH SEMÁNTICO
        // ============================================================
        const semanticMatches = this._semanticMatch(normalized, tokens);
        if (semanticMatches.length > 0 && matches.length === 0) {
            const top = semanticMatches[0];
            matches.push({
                intent: this._intentForCluster(top.cluster),
                weight: top.score * 0.8,
                match: top.hits[0]?.word || top.hits[0]?.phrase,
                semantic: true,
                source: 'semantic_cluster',
            });
        }

        // ============================================================
        // LEARNED PATTERNS
        // ============================================================
        const learnedMatches = this._learner.apply(tokens, normalized);
        for (const m of learnedMatches) matches.push(m);

        // ============================================================
        // BRIDGE SEMÁNTICO (SAL)
        // ============================================================
        let bridgeBoostApplied = false;
        const topWeight = matches.length > 0
            ? Math.max(...matches.map(m => m.weight))
            : 0;

        if (topWeight < 1.2) {
            try {
                const boosts = this._bridge.query(tokens);
                if (boosts.length > 0) {
                    for (const b of boosts) {
                        matches.push({
                            intent: b.intent,
                            weight: Math.min(1.1, b.score * 0.6),
                            match: b.hits.join(','),
                            source: 'semantic_bridge',
                            bridgeScore: b.score,
                        });
                    }
                    bridgeBoostApplied = true;
                    this._bridge.metrics.queriedBoosts++;
                }
            } catch (_) {}
        }

        // ============================================================
        // BOOSTS POR METADATA
        // ============================================================
        if (metadata.hasQuestion) {
            for (const m of matches) {
                if (m.intent.startsWith('pregunta_') || m.intent === 'pregunta_ubicacion') {
                    m.weight *= 1.3;
                }
            }
        }
        if (metadata.hasExclamation) {
            for (const m of matches) {
                if (m.intent.startsWith('expresion_')) m.weight *= 1.2;
            }
        }

        matches.sort((a, b) => b.weight - a.weight);

        const primary = matches[0];
        const secondary = matches.slice(1, 5);

        // ============================================================
        // CONFIANZA
        // ============================================================
        let confidence = 0.3;
        if (primary) {
            const secondWeight = secondary[0]?.weight || 0;
            const gap = primary.weight - secondWeight;
            confidence = Math.min(0.95, 0.4 + gap * 0.3 + primary.weight * 0.15);

            if (primary.source === 'semantic_bridge' && !bridgeBoostApplied) {
                confidence *= 0.85;
            }
        }

        const { entities, concepts } = this._extractEntities(tokens);

        // ============================================================
        // INTENT FINAL
        // ============================================================
        let intent = primary?.intent || (metadata.hasQuestion ? 'pregunta_generica' : 'charla');

        // Si el mensaje claramente tiene forma de consulta pero no
        // matchea nada, intentar busqueda_web como intent genérico
        const isQueryLike = this._isQueryLike(raw, metadata);
        if (intent === 'pregunta_generica' && isQueryLike) {
            // Se queda en pregunta_generica, pero toolHints sugerirá búsqueda
        }

        // ============================================================
        // [NUEVO V6.0] TOOL HINTS
        // ============================================================
        const toolHints = this._detectToolHints(intent, entities, metadata, isQueryLike, tokens);
        const requiresRealTimeData = REAL_TIME_INTENTS.has(intent) || toolHints.length > 0;

        // ============================================================
        // RESPUESTA FISIOLÓGICA
        // ============================================================
        const physiologicalResponse = this._physiologicalResponse(intensity, intent, metadata);

        // ============================================================
        // APRENDIZAJE DEL BRIDGE
        // ============================================================
        if (confidence > 0.55 && intent !== 'charla' && intent !== 'pregunta_generica') {
            try {
                this._bridge.learn(tokens, intent, confidence);
            } catch (_) {}
        }

        if (bridgeBoostApplied && primary?.source === 'semantic_bridge') {
            this._bridge.metrics.boostsThatFlippedIntent++;
        }

        return {
            intent,
            secondaryIntents: secondary.map(s => s.intent),
            confidence,
            sentiment: Math.max(-1, Math.min(1, sentiment)),
            sentimentHits: sentimentHits.slice(0, 5),
            intensity: Math.max(0, Math.min(1, intensity)),
            negated,
            questionType,
            entities,
            concepts,
            tokens,
            raw,
            metadata,
            semanticClusters: semanticMatches.slice(0, 3).map(m => ({
                cluster: m.cluster, score: m.score, hits: m.hits.slice(0, 3),
            })),
            physiologicalResponse,

            // [NUEVO V6.0]
            isQueryLike,
            toolHints,
            requiresRealTimeData,
            isToolFriendlyIntent: TOOL_FRIENDLY_INTENTS.has(intent),

            semanticBridge: {
                applied: bridgeBoostApplied,
                primarySource: primary?.source || null,
            },
        };
    }

    static _emptyAnalysis() {
        return {
            intent: 'charla',
            secondaryIntents: [],
            confidence: 0.2,
            sentiment: 0,
            sentimentHits: [],
            intensity: 0.3,
            negated: false,
            questionType: null,
            entities: [],
            concepts: [],
            tokens: [],
            raw: '',
            metadata: {
                hasExclamation: false, hasQuestion: false, hasEllipsis: false,
                isAllCaps: false, wordCount: 0, charCount: 0,
            },
            semanticClusters: [],
            physiologicalResponse: { arousalIncrease: 0, alertness: 'normal', urgency: 'normal' },
            isQueryLike: false,
            toolHints: [],
            requiresRealTimeData: false,
            isToolFriendlyIntent: false,
            semanticBridge: { applied: false, primarySource: null },
        };
    }

    /**
     * [NUEVO V6.0] Devuelve true si el mensaje tiene forma de consulta
     * (interrogación, verbo de búsqueda, petición, etc.)
     */
    static _isQueryLike(raw, metadata) {
        if (metadata.hasQuestion) return true;
        for (const p of QUERY_MARKERS) {
            if (p.test(raw)) return true;
        }
        return false;
    }

    /**
     * [NUEVO V6.0] Devuelve una lista de tools que probablemente
     * resuelvan el mensaje, basada en el intent detectado + heurísticas.
     */
    static _detectToolHints(intent, entities, metadata, isQueryLike, tokens) {
        const hints = new Set();

        // Hints por intent
        const baseHints = INTENT_TOOL_HINTS[intent];
        if (Array.isArray(baseHints)) {
            for (const h of baseHints) hints.add(h);
        }

        // Heurísticas por contenido del mensaje
        const txt = (tokens || []).join(' ');
        if (/\b(bitcoin|btc|ethereum|eth|solana|crypto|cripto)\b/i.test(txt)) {
            hints.add('crypto_price');
        }
        if (/\b(d[oó]lar|euro|libra|peso|yen|cambio|cotizaci[oó]n)\b/i.test(txt)) {
            hints.add('exchange_rate');
        }
        if (/\b(clima|tiempo|temperatura|grados|lluvia|sol|nieve)\b/i.test(txt)) {
            hints.add('get_weather');
        }
        if (/\b(noticias|actualidad|[uú]ltima hora|novedades)\b/i.test(txt)) {
            hints.add('get_news');
        }
        if (/\b(d[oó]nde|cerca|cerca de|lugares|calles|restaurante|bar|caf[eé]|farmacia|gasolinera|supermercado)\b/i.test(txt)) {
            hints.add('mapbox_nearby');
            hints.add('mapbox_reverse');
        }
        if (/\b(c[oó]mo llego|c[oó]mo llegar|ruta|distancia|cu[aá]ntos km|cu[aá]ntos kil[oó]metros)\b/i.test(txt)) {
            hints.add('maps_route');
            hints.add('mapbox_geocode');
        }
        if (/\b(receta|c[oó]mo se (hace|prepara|cocina)|ingredientes)\b/i.test(txt)) {
            hints.add('web_search');
            hints.add('fetch_url');
        }
        if (/\b(qui[eé]n es|qui[eé]n fue|biograf[ií]a)\b/i.test(txt)) {
            hints.add('wikipedia_summary');
        }
        if (/\b(qu[eé] es|definici[oó]n|significa)\b/i.test(txt)) {
            hints.add('wikipedia_summary');
            hints.add('dictionary');
        }
        if (/\b(calcula|cu[aá]nto es|cu[aá]nto da|\d+\s*[\+\-\*\/\^%]\s*\d+)\b/i.test(txt)) {
            hints.add('math_eval');
        }
        if (/\b(c[oó]digo|python|javascript|typescript|java|rust|golang|error|bug|stack ?trace|funci[oó]n)\b/i.test(txt)) {
            hints.add('stackexchange_search');
            hints.add('github_search');
        }
        if (/\b(traduce|en ingl[eé]s|en franc[eé]s|en alem[aá]n|al ingl[eé]s|al franc[eé]s)\b/i.test(txt)) {
            hints.add('translate');
        }
        if (/\b(agenda|calendario|evento|reuni[oó]n|cita)\b/i.test(txt)) {
            hints.add('calendar_list_events');
        }
        if (/\b(email|correo|gmail|inbox|bandeja)\b/i.test(txt)) {
            hints.add('gmail_list_inbox');
        }
        if (/\b(imagen|foto|wallpaper|picture)\b/i.test(txt)) {
            hints.add('unsplash_search');
        }

        // Si parece consulta pero no hay hints → busqueda_web genérica
        if (isQueryLike && hints.size === 0 && metadata.wordCount > 2) {
            hints.add('web_search');
        }

        return Array.from(hints).slice(0, 6);
    }

    static _normalize(text) {
        return text.toLowerCase()
            .replace(/[¡¿]/g, '')
            .replace(/[^a-záéíóúñü0-9\s?!.,;:]/gi, ' ')
            .replace(/\s+/g, ' ')
            .trim();
    }

    static _tokenize(text) {
        return text.split(/\s+/).filter(t => t.length > 0);
    }

    static _detectNegation(tokens) {
        const head = tokens.slice(0, 3);
        return head.some(t => NEGATION_WORDS.includes(t));
    }

    static _isLocalNegation(text, matchIndex, matchLength) {
        const localStart = Math.max(0, matchIndex - 20);
        const localBefore = text.substring(localStart, matchIndex).toLowerCase();
        const localWords = localBefore.split(/\s+/).filter(w => w.length > 0);
        if (localWords.slice(-3).some(w => NEGATION_WORDS.includes(w))) return true;

        const sentenceStart = this._findSentenceStart(text, matchIndex);
        const sentence = text.substring(sentenceStart, matchIndex + matchLength).toLowerCase();
        const sentenceWords = sentence.split(/\s+/);
        if (sentenceWords.some(w => NEGATION_WORDS.includes(w))) {
            const beforeMatch = sentence.substring(0, sentence.length - matchLength);
            if (!/[,;]\s*(pero|sino|aunque)/i.test(beforeMatch)) return true;
        }

        const firstWords = text.toLowerCase().split(/\s+/).slice(0, 3);
        if (firstWords.some(w => NEGATION_WORDS.includes(w))) {
            const firstSentenceEnd = this._findSentenceEnd(text, 0);
            if (matchIndex < firstSentenceEnd) return true;
        }

        return false;
    }

    static _findSentenceStart(text, index) {
        for (let i = index - 1; i >= 0; i--) {
            if (/[.!?¿¡]/.test(text[i])) return i + 1;
        }
        return 0;
    }

    static _findSentenceEnd(text, index) {
        for (let i = index; i < text.length; i++) {
            if (/[.!?]/.test(text[i])) return i;
        }
        return text.length;
    }

    static _detectQuestionType(text) {
        if (/\b(c[oó]mo|de qu[eé] manera|de qu[eé] forma)\b/i.test(text)) return 'como';
        if (/\b(por qu[eé]|para qu[eé])\b/i.test(text)) return 'por_que';
        if (/\b(cu[aá]ndo)\b/i.test(text)) return 'cuando';
        if (/\b(d[oó]nde)\b/i.test(text)) return 'donde';
        if (/\b(qui[eé]n|qui[eé]nes)\b/i.test(text)) return 'quien';
        if (/\b(qu[eé]|cu[aá]l|cu[aá]les)\b/i.test(text)) return 'que';
        return null;
    }

    static _analyzeSentiment(tokens, normalizedText) {
        let sum = 0;
        const hits = [];
        for (const t of tokens) {
            if (SENTIMENT_POSITIVE_WORDS.has(t)) { sum += 1; hits.push({ word: t, polarity: 'pos' }); }
            else if (SENTIMENT_NEGATIVE_WORDS.has(t)) { sum -= 1; hits.push({ word: t, polarity: 'neg' }); }
        }
        const text = normalizedText || tokens.join(' ');
        for (const p of SENTIMENT_POSITIVE_PHRASES) {
            if (text.includes(p)) { sum += 1.5; hits.push({ word: p, polarity: 'pos', phrase: true }); }
        }
        for (const p of SENTIMENT_NEGATIVE_PHRASES) {
            if (text.includes(p)) { sum -= 1.5; hits.push({ word: p, polarity: 'neg', phrase: true }); }
        }
        const score = sum / Math.max(1, Math.sqrt(tokens.length));
        return { score: Math.max(-1, Math.min(1, score)), hits };
    }

    static _computeIntensity(tokens, metadata, sentimentScore) {
        let intensity = 0.4 + Math.abs(sentimentScore) * 0.3;
        for (const t of tokens) {
            if (INTENSIFIERS[t]) intensity *= INTENSIFIERS[t];
            if (ATTENUATORS[t]) intensity *= ATTENUATORS[t];
        }
        if (metadata.hasExclamation) intensity *= 1.25;
        if (metadata.isAllCaps) intensity *= 1.35;
        if (metadata.hasEllipsis) intensity *= 0.85;
        const repeated = this._detectRepeats(tokens);
        intensity *= (1 + repeated * 0.15);
        return Math.max(0, Math.min(1.5, intensity));
    }

    static _detectRepeats(tokens) {
        let count = 0;
        for (let i = 1; i < tokens.length; i++) {
            if (tokens[i] === tokens[i - 1] && tokens[i].length > 2) count++;
        }
        return count;
    }

    static _extractEntities(tokens) {
        const entities = [];
        const concepts = [];
        const seen = new Set();
        const seenConcepts = new Set();

        for (const t of tokens) {
            if (t.length < 4) continue;
            if (ENTITY_STOPWORDS.has(t)) continue;
            if (/^\d+$/.test(t)) continue;
            if (seen.has(t)) continue;
            seen.add(t);
            entities.push(t);

            const concept = CONCEPT_MAP[t];
            if (concept && !seenConcepts.has(concept)) {
                seenConcepts.add(concept);
                concepts.push({ concept, from: t });
            }
            if (entities.length >= 8) break;
        }
        return { entities, concepts };
    }

    static _semanticMatch(normalizedText, tokens) {
        const matches = [];
        for (const [clusterName, cluster] of Object.entries(SEMANTIC_CLUSTERS)) {
            let score = 0;
            const hits = [];
            for (const word of cluster.core || []) {
                if (tokens.includes(word)) { score += 1.0; hits.push({ word, type: 'core' }); }
            }
            for (const word of cluster.related || []) {
                if (tokens.includes(word)) { score += 0.5; hits.push({ word, type: 'related' }); }
            }
            for (const phrase of cluster.phrases || []) {
                if (normalizedText.includes(phrase)) { score += 1.5; hits.push({ phrase, type: 'phrase' }); }
            }
            if (score > 0) matches.push({ cluster: clusterName, score, hits });
        }
        return matches.sort((a, b) => b.score - a.score);
    }

    static _intentForCluster(cluster) {
        const map = {
            tristeza: 'expresion_tristeza',
            ansiedad: 'expresion_ansiedad',
            ira: 'expresion_ira',
            alegria: 'expresion_alegria',
            miedo: 'expresion_miedo',
            confusion: 'expresion_confusion',
        };
        return map[cluster] || 'charla';
    }

    static _physiologicalResponse(intensity, intent, metadata) {
        const response = { arousalIncrease: 0, alertness: 'normal', urgency: 'normal' };
        if (intensity > 0.8) { response.arousalIncrease = 0.3; response.alertness = 'high'; }
        else if (intensity > 0.6) { response.arousalIncrease = 0.15; response.alertness = 'elevated'; }
        if (metadata.hasExclamation && metadata.isAllCaps) {
            response.urgency = 'urgent';
            response.arousalIncrease += 0.2;
        }
        if (intent === 'solicitud_ayuda' || intent === 'peligro') {
            response.urgency = 'emergency';
            response.arousalIncrease = Math.max(0.5, response.arousalIncrease);
        }
        if (intent === 'expresion_tristeza' || intent === 'expresion_ansiedad') {
            response.alertness = 'empathic';
            response.arousalIncrease = Math.max(0.2, response.arousalIncrease);
        }
        return response;
    }

    static correct(message, wrongIntent, correctIntent) {
        this._learner.correct(message, wrongIntent, correctIntent);
    }

    static getLearnerStats() {
        return {
            ...this._learner.getStats(),
            bridge: this._bridge.getStats(),
        };
    }

    static getBridgeStats() { return this._bridge.getStats(); }

    static exportData() {
        return {
            learner: this._learner.export(),
            bridge: this._bridge.export(),
        };
    }

    static importData(data) {
        if (!data) return false;
        try {
            if (data.learner) this._learner.import(data.learner);
            if (data.bridge) this._bridge.import(data.bridge);
            return true;
        } catch (_) {
            return false;
        }
    }

    static resetLearner() {
        this._learner.reset();
        this._bridge.reset();
    }

    // ============================================================
    // [NUEVO V6.0] API PÚBLICA DE TAXONOMÍA
    // ============================================================
    static getIntentCategories() {
        return {
            social: ['saludo', 'despedida', 'agradecimiento', 'disculpa'],
            meta: ['pregunta_estado', 'pregunta_identidad', 'pregunta_capacidad', 'pregunta_opinion'],
            ubicacion: ['pregunta_ubicacion', 'pregunta_clima', 'pregunta_hora_fecha',
                        'pregunta_geografia', 'pregunta_distancia'],
            tiempo_real: ['pregunta_noticias', 'pregunta_tiempo_real', 'pregunta_precio_cripto',
                          'pregunta_cotizacion', 'pregunta_deportes'],
            conocimiento: ['pregunta_definicion', 'pregunta_historia', 'pregunta_ciencia',
                           'pregunta_matematica'],
            tecnologia: ['pregunta_codigo', 'pregunta_tecnica'],
            busqueda: ['busqueda_web', 'pregunta_persona_publica', 'pregunta_empresa',
                       'pregunta_producto', 'pregunta_receta', 'pregunta_vuelo'],
            productividad: ['pregunta_agenda', 'pregunta_email', 'peticion_email', 'peticion_agenda'],
            lenguaje: ['peticion_traduccion', 'peticion_resumen'],
            recomendacion: ['pregunta_recomendacion', 'pregunta_como_hacer'],
            emocional: ['expresion_tristeza', 'expresion_ansiedad', 'expresion_ira',
                        'expresion_alegria', 'expresion_cansancio', 'expresion_confusion'],
            peticiones: ['solicitud_ayuda', 'solicitud_consejo', 'peticion_escucha',
                         'peticion_calculo', 'peticion_busqueda_imagen'],
            temas: ['tema_relaciones', 'tema_trabajo', 'tema_estudio', 'tema_salud', 'tema_muerte'],
            otros: ['filosofia', 'decision', 'peligro', 'pregunta_generica', 'charla'],
        };
    }

    static getToolFriendlyIntents() {
        return Array.from(TOOL_FRIENDLY_INTENTS);
    }

    static getRealTimeIntents() {
        return Array.from(REAL_TIME_INTENTS);
    }

    static getIntentToolHints() {
        return { ...INTENT_TOOL_HINTS };
    }
}
