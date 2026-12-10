// src/core/tools/ToolDispatcher.js — V1.0.0
import { systemCore } from '../SystemCore.js';
import { eventBus } from '../EventBus.js';
import { fillSlots } from './SlotFiller.js';
class ToolDispatcher{
  constructor(){this._init=true;this._recent=[];this._stats={dispatched:0,succeeded:0,failed:0,clarifications:0,byTool:{}};}
  initialize(){this._init=true;return true;}
  update(){}updateSlow(){}
  _cc(){try{return systemCore?.modules?.get?.('apiControlCenter')||null;}catch(_){return null;}}
  _ok(t){return t&&t.configured!==false&&t.circuitOpen!==true;}
  _rec(e){this._recent.push(e);if(this._recent.length>100)this._recent.shift();this._stats.byTool[e.tool]=(this._stats.byTool[e.tool]||0)+1;}
  getRecent(n=20){return this._recent.slice(-n).reverse();}
  getState(){return{initialized:this._init,stats:{...this._stats,byTool:{...this._stats.byTool}},recentCount:this._recent.length};}
}
export const toolDispatcher=new ToolDispatcher();
export default toolDispatcher;

ToolDispatcher.prototype.tryDispatch = async function(txt,an,ctx={}){
  if(!txt||typeof txt!=='string')return{used:false};
  if(!an||!Array.isArray(an.toolHints)||an.toolHints.length===0)return{used:false};
  const cc=this._cc();
  if(!cc||typeof cc.execute!=='function')return{used:false,error:'apiCC_no_disponible'};
  let av=[];try{av=cc.listAvailableTools()||[];}catch(_){}
  const m=new Map(av.map(t=>[t.name,t]));
  const cands=[];
  for(const h of an.toolHints){const t=m.get(h);if(t&&this._ok(t))cands.push(t);if(cands.length>=2)break;}
  if(!cands.length)return{used:false,reason:'no_hint',hints:an.toolHints};
  for(const tool of cands){
    const f=fillSlots(tool.name,txt,an);
    if(!f.ok){
      if(f.needClarification){
        this._stats.clarifications++;
        eventBus.emit('tool_clarification_needed',{tool:tool.name,question:f.needClarification,sessionId:ctx.sessionId||null});
        this._rec({at:Date.now(),tool:tool.name,status:'clarification'});
        return{used:true,ok:false,needClarification:f.needClarification,tool:tool.name};
      }
      continue;
    }
    const t0=Date.now();let r;
    try{r=await cc.execute(tool.name,f.args,{sessionId:ctx.sessionId||null});}catch(e){r={ok:false,error:e.message,data:null};}
    const d=Date.now()-t0;
    if(r&&r.pending){this._rec({at:Date.now(),tool:tool.name,status:'pending'});return{used:true,ok:false,pending:true,actionId:r.actionId,preview:r.preview,tool:tool.name};}
    this._stats.dispatched++;
    if(r&&r.ok){
      this._stats.succeeded++;
      this._rec({at:Date.now(),tool:tool.name,status:'ok',durationMs:d});
      eventBus.emit('tool_succeeded',{tool:tool.name,durationMs:d,sessionId:ctx.sessionId||null});
      return{used:true,ok:true,tool:tool.name,args:f.args,result:r,durationMs:d};
    }
    this._stats.failed++;
    this._rec({at:Date.now(),tool:tool.name,status:'error',durationMs:d});
    eventBus.emit('tool_failed',{tool:tool.name,error:r?.error||'unknown',sessionId:ctx.sessionId||null});
    return{used:true,ok:false,tool:tool.name,args:f.args,error:r?.error||'unknown',durationMs:d};
  }
  return{used:false,reason:'no_fill',hints:an.toolHints};
};

// ── V1.1.0 — Integración con ToolMemory + ToolSelector (append no destructivo) ──
// Preserva el tryDispatch original como _tryDispatchOriginal y añade:
//   - extracción de intent desde `an` (an.intent || an.intentName || an.primaryIntent || an.label)
//   - registro de resultado en ToolMemory vía ToolSelector.observeResult()
//   - no cambia el orden de candidatos (reorder queda para S.4 con flag).
import { toolSelector } from './ToolSelector.js';

(function patchToolDispatcher() {
  const proto = ToolDispatcher.prototype;
  if (proto.__selectorPatched) return;
  proto.__selectorPatched = true;

  proto._tryDispatchOriginal = proto.tryDispatch;

  proto._extractIntent = function(an) {
    if (!an || typeof an !== 'object') return 'unknown';
    const raw = an.intent || an.intentName || an.primaryIntent || an.label || an.intentType;
    return raw ? String(raw).toLowerCase().trim() : 'unknown';
  };

  proto.tryDispatch = async function(txt, an, ctx = {}) {
    const intent = this._extractIntent(an);
    const t0 = Date.now();
    let result;
    try {
      result = await this._tryDispatchOriginal(txt, an, ctx);
    } catch (err) {
      const latency = Date.now() - t0;
      try { toolSelector.observeResult(intent, 'unknown', false, latency); } catch (_) {}
      throw err;
    }
    const latency = Date.now() - t0;

    // Solo registrar si se intentó ejecutar una tool real.
    // No registrar: no_hint (L27) ni no_fill (L55) → no hubo tool candidata.
    const toolName = result && result.tool ? result.tool : null;
    if (toolName) {
      const ok = result.ok === true;
      try { toolSelector.observeResult(intent, toolName, ok, latency); } catch (err) {
        console.warn('[ToolDispatcher] observeResult falló:', err.message);
      }
    }
    return result;
  };
})();
