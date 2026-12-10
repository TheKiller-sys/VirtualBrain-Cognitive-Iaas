import { IntentClassifier } from "../src/conversation/IntentClassifier.js";
import { fillSlots } from "../src/core/tools/SlotFiller.js";
const CASES=[
  {msg:"que tiempo hace en Bogota",tool:"get_weather",ex:a=>/bogot/i.test(a.city||"")},
  {msg:"el clima de Madrid",tool:"get_weather",ex:a=>/madrid/i.test(a.city||"")},
  {msg:"noticias de Colombia",tool:"get_news",ex:a=>a.country==="co"},
  {msg:"ultimas noticias",tool:"get_news",ex:a=>!!a.query||!!a.country},
  {msg:"busca en la web receta de arepas",tool:"web_search",ex:a=>/arepas/i.test(a.query||"")},
  {msg:"que tengo en el calendario manana",tool:"calendar_list_events",ex:a=>!!a.from&&!!a.to},
  {msg:"eventos de esta semana",tool:"calendar_list_events",ex:a=>!!a.from&&!!a.to},
];
let p=0,f=0;
for(const c of CASES){
  let an={};try{an=IntentClassifier.classify(c.msg)||{};}catch(_){}
  const r=fillSlots(c.tool,c.msg,an);
  if(r.ok&&c.ex(r.args)){p++;console.log(`✅ ${c.tool} <- "${c.msg}"`);}
  else{f++;console.log(`❌ ${c.tool} <- "${c.msg}"`,JSON.stringify(r));}
}
console.log(`\n${p}/${CASES.length} OK, ${f} fallos`);
process.exit(f===0?0:1);
