// src/core/tools/formatToolResult.js — V1.0.0
const MAX=4000;
export function formatToolResult(d){
  if(!d||!d.used)return '';
  if(d.needClarification)return `[ACLARACION NECESARIA]\n${d.needClarification}\n[FIN ACLARACION]`;
  if(d.pending)return `[ACCION PENDIENTE]\nTool: ${d.tool}\nID: ${d.actionId}\nPreview: ${typeof d.preview==='string'?d.preview:JSON.stringify(d.preview)}\n[FIN]`;
  if(!d.ok)return `[RESULTADO TOOL: ${d.tool}]\nError: ${d.error||'desconocido'}\n[FIN RESULTADO]`;
  let p;try{p=JSON.stringify(d.result?.data??d.result,null,2);}catch(_){p=String(d.result?.data??d.result);}
  if(p.length>MAX)p=p.slice(0,MAX)+'\n...(truncado)';
  const src=d.result?._source||'desconocida',tr=d.result?.trustTier||'unknown';
  return `[RESULTADO TOOL: ${d.tool} | fuente: ${src} | confianza: ${tr}]\n${p}\n[FIN RESULTADO]`;
}
