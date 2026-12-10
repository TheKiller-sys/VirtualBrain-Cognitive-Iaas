// src/core/tools/SlotFiller.js — V1.0.0
const COUNTRY_ALIASES={'colombia':'co','mexico':'mx','argentina':'ar','chile':'cl','peru':'pe','venezuela':'ve','ecuador':'ec','bolivia':'bo','uruguay':'uy','paraguay':'py','espana':'es','usa':'us','brasil':'br','canada':'ca','reino unido':'gb','francia':'fr','alemania':'de','italia':'it','portugal':'pt','japon':'jp','china':'cn','india':'in','rusia':'ru','australia':'au'};
const STOP=new Set(['el','la','los','las','un','una','de','del','en','para','por','con','sin','y','o','que','como','cuando','donde','hoy','manana','ayer','clima','tiempo','temperatura','grados','lluvia','sol','nieve','hace','esta','va','ser','noticias','noticia','hora','busca','buscar','dime']);
function clean(s){return String(s||'').replace(/\s+/g,' ').trim();}
function city(txt){
  const m=txt.match(/\b(?:en|de|para|cerca de|desde)\s+([A-Z][a-zA-Z\u00C0-\u017F]+(?:\s+[A-Z][a-zA-Z\u00C0-\u017F]+){0,2})/);
  if(m&&m[1])return m[1].trim();
  for(const w of txt.split(/\s+/)){const c=w.replace(/[^a-zA-Z\u00C0-\u017F]/g,'');if(!c)continue;if(STOP.has(c.toLowerCase()))continue;if(/^[A-Z]/.test(c)&&c.length>=3)return c;}
  return null;
}
function country(txt){const l=txt.toLowerCase();for(const[a,c]of Object.entries(COUNTRY_ALIASES)){if(l.includes(a))return c;}return null;}
function query(txt){let q=clean(txt);q=q.replace(/^(busca|buscar|encuentra|dime|que es|quien es|como)\s+/i,'');return q.replace(/[?¿!¡]+/g,'').trim();}
function rango(txt){
  const t=txt.toLowerCase();const s=new Date();s.setHours(0,0,0,0);
  if(/\bhoy\b/.test(t)){const e=new Date(s);e.setHours(23,59,59,999);return{from:s.toISOString(),to:e.toISOString()};}
  if(/\bmanana\b/.test(t)){const a=new Date(s);a.setDate(a.getDate()+1);const e=new Date(a);e.setHours(23,59,59,999);return{from:a.toISOString(),to:e.toISOString()};}
  const e=new Date(s);e.setDate(e.getDate()+7);e.setHours(23,59,59,999);return{from:s.toISOString(),to:e.toISOString()};
}
const FILLERS={
  get_weather(t,a){var c=null;if(a&&Array.isArray(a.entities)){var BAD=new Set(["tiempo","clima","temperatura","grados","lluvia","sol","nieve","calor","frio","hace","esta","va","ser","que","como","cuando","donde"]);for(var i=a.entities.length-1;i>=0;i--){var e=a.entities[i];if(typeof e==="string"&&e.length>=2&&!BAD.has(e.toLowerCase())&&!STOP.has(e.toLowerCase())){c=e;break;}}}if(!c){var m=t.match(/\b(?:en|de|para|cerca de|desde)\s+([A-Za-z\u00C0-\u017F]{3,})/i);if(m)c=m[1];}if(!c)return{ok:false,needClarification:"¿De que ciudad quieres el clima?"};return{ok:true,args:{city:c}};},
  get_news(t){const c=country(t),q=query(t);if(c)return{ok:true,args:{country:c}};if(q&&q.length>=3)return{ok:true,args:{query:q}};return{ok:false,needClarification:'¿De que pais o tema quieres las noticias?'};},
  web_search(t){const q=query(t);if(!q||q.length<3)return{ok:false,needClarification:'¿Que quieres que busque en la web?'};return{ok:true,args:{query:q}};},
  calendar_list_events(t){return{ok:true,args:rango(t)};},
  notion_query(){const id=process.env.NOTION_DATABASE_ID||process.env.NOTION_DEFAULT_DATABASE_ID;if(!id)return{ok:false,needClarification:'Notion no configurado.'};return{ok:true,args:{database_id:id}};},
};
export function fillSlots(n,t,a=null){const f=FILLERS[n];if(!f)return{ok:true,args:{query:query(t)}};try{return f(clean(t),a);}catch(e){return{ok:false,needClarification:'Error: '+e.message};}}
export function supportedTools(){return Object.keys(FILLERS);}
