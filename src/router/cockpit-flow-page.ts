/**
 * cockpit-flow-page.ts — the standalone work-flow page: inline SVG of the
 * session→worker→continuation→merge graph laid out on a time axis, served by
 * GET /cockpit/flow. The render pipeline lives in cockpit-flow-render.ts and is
 * inlined here verbatim (String.raw) so the page stays framework-free and works
 * embedded in a WKWebView; tests import the module directly and assert on what
 * this same code draws. Fetches "/cockpit/flow.json" absolutely. Dark theme
 * matches the cockpit.
 */

import { CHAR_W, EDGE_STYLE, STATE_COLOR, fitText, renderFlowSvg } from "./cockpit-flow-render.js";

/** Exported for tests: the page's palette/text helpers come from the shared module. */
export { CHAR_W, EDGE_STYLE, STATE_COLOR, fitText };

/** The render pipeline source, inlined verbatim into the served page. */
const RENDER_SRC = String.raw`var STATE_COLOR={"running":"#6b95f5","queued":"#8b93a7","done":"#46c47a","failed":"#ef6b6b","lost":"#ef6b6b","killed":"#ef6b6b","review":"#e8a43a","asking":"#e8a43a","deepfrozen":"#9a6bd8","live":"#6b95f5"};
var EDGE_STYLE={"parent":"stroke:#6b95f5;stroke-width:1.6","continuation":"stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4","fallthrough":"stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4","handoff":"stroke:#e8873a;stroke-width:1.6"};
var CHAR_W=6.2;
function fitText(text,w){var cap=Math.max(1,Math.floor(w/CHAR_W));if(text.length<=cap)return text;return text.slice(0,Math.max(1,cap-1))+"…";}
var GUTTER=210,PAD=10,MIN_W=48,TARGET_MINUTES=10,TARGET_MIN_W=60,MIN_TICK_GAP=60,NODE_H=52,ROW_H=74,LANE_GAP=10,LIVE_SPAN_MS=30*60000,HOUR=3600000,GAP_MS=5000;
function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c];});}
function tail(id){var p=id.split(":");return p.length>1?p[p.length-1]:id;}
function shortId(id){return id.length>10?id.slice(0,8):id;}
function axisX(ms,t0,pxPerMs){return GUTTER+PAD+Math.max(0,ms-t0)*pxPerMs;}
function scaleFor(spanMs){return Math.max(TARGET_MIN_W/(TARGET_MINUTES*60000),MIN_W/LIVE_SPAN_MS);}
function axisTicks(t0,t1,pxPerMs){var minStep=Math.ceil((MIN_TICK_GAP/pxPerMs)/HOUR)*HOUR;var span=t1-t0,step=HOUR;if(span<4*HOUR&&minStep<=15*60000)step=15*60000;else if(span<8*HOUR&&minStep<=30*60000)step=30*60000;step=Math.max(minStep,step);var t=[];for(var ms=Math.floor(t0/step)*step;ms<=t1;ms+=step){t.push({x:axisX(ms,t0,pxPerMs),label:new Date(ms).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})});}return t;}
function laneOf(n){if(n.kind==="session")return n.id;return n.sessionId?"session:"+n.sessionId:"none";}
function timeline(nodes){var t0=Infinity,t1=-Infinity;for(var i=0;i<nodes.length;i++){var n=nodes[i];if(n.startedAt<t0)t0=n.startedAt;var e=n.endedAt||n.startedAt+LIVE_SPAN_MS;if(e>t1)t1=e;}if(!isFinite(t0))t0=0;if(!isFinite(t1)||t1<=t0)t1=t0+HOUR;var pxPerMs=scaleFor(t1-t0);var laneIds={};for(var i=0;i<nodes.length;i++){var n=nodes[i];laneIds[n.kind==="session"?n.id:(n.sessionId?"session:"+n.sessionId:"none")]=1;}var lanes=Object.keys(laneIds).sort(function(a,b){var sa=Infinity,sb=Infinity;for(var i=0;i<nodes.length;i++){if(laneOf(nodes[i])===a&&nodes[i].startedAt<sa)sa=nodes[i].startedAt;if(laneOf(nodes[i])===b&&nodes[i].startedAt<sb)sb=nodes[i].startedAt;}return sa-sb||(a<b?-1:1);});var laneTop={},laneBottom={};var bandTop=0;for(var k=0;k<lanes.length;k++){var laneId=lanes[k];var myTop=bandTop*ROW_H+40;var members=[];for(var i=0;i<nodes.length;i++)if(laneOf(nodes[i])===laneId)members.push(nodes[i]);var sess=null;for(var i=0;i<members.length;i++)if(members[i].kind==="session"){sess=members[i];break;}if(sess){sess.x=4;sess.y=bandTop*ROW_H+40;sess.w=GUTTER-4;bandTop++;}var ws=[];for(var i=0;i<members.length;i++)if(members[i].kind==="worker")ws.push(members[i]);ws.sort(function(a,b){return (a.startedAt||0)-(b.startedAt||0);});var occ=[];var rows=0;for(var j=0;j<ws.length;j++){var w=ws[j];var s=w.startedAt||t0;var e=Math.max(w.endedAt||s+LIVE_SPAN_MS,s+LIVE_SPAN_MS);var r=0;while(occ[r]&&occ[r].some(function(o){return o.end+GAP_MS>=s&&o.start-GAP_MS<=e;}))r++;if(!occ[r])occ[r]=[];occ[r].push({start:s,end:e});if(r>rows)rows=r;w.lane=laneId;w.x=axisX(s,t0,pxPerMs);w.y=(bandTop+r)*ROW_H+40;w.w=Math.max(MIN_W,(e-s)*pxPerMs);}bandTop+=rows+1;laneTop[laneId]=myTop;laneBottom[laneId]=bandTop*ROW_H+40-LANE_GAP;}return {t0:t0,t1:t1,pxPerMs:pxPerMs,laneTop:laneTop,laneBottom:laneBottom};}
function renderFlowSvg(data){var nodes=data.nodes||[],edges=data.edges||[];var t0=data.t0!==undefined?data.t0:0,t1=data.t1!==undefined?data.t1:t0+HOUR,pxPerMs=data.pxPerMs!==undefined?data.pxPerMs:scaleFor(t1-t0);var laneTop={},laneBottom={};if(nodes.length&&nodes[0].lane===undefined){var ax=timeline(nodes);t0=ax.t0;t1=ax.t1;pxPerMs=ax.pxPerMs;for(var l in ax.laneTop)laneTop[l]=ax.laneTop[l];for(var l in ax.laneBottom)laneBottom[l]=ax.laneBottom[l];}else{var laneRows={};var lanesSeen={};for(var i=0;i<nodes.length;i++){var n=nodes[i];var l=laneOf(n);lanesSeen[l]=1;var r=n.row||0;if(laneRows[l]===undefined||r>laneRows[l])laneRows[l]=r;}for(var l in lanesSeen){var sess=null,minY=Infinity;for(var i=0;i<nodes.length;i++){var n=nodes[i];if(laneOf(n)===l){if(n.kind==="session")sess=n;if((n.y||0)<minY)minY=n.y||0;}}var firstY=sess?(sess.y||0):minY;var maxRow=laneRows[l]!==undefined?laneRows[l]:0;laneTop[l]=firstY;laneBottom[l]=(maxRow+1)*ROW_H+40-LANE_GAP;}}var W=GUTTER,H=0;for(var i=0;i<nodes.length;i++){W=Math.max(W,(nodes[i].x||GUTTER)+(nodes[i].w||MIN_W)+40);H=Math.max(H,(nodes[i].y||0)+NODE_H+70);}var out=[];var ticks;if(data.ticks&&data.ticks.length){ticks=[];for(var i=0;i<data.ticks.length;i++){var tk=data.ticks[i];ticks.push({x:GUTTER+PAD+Math.max(0,tk.ms-t0)*pxPerMs,label:tk.label});}}else{ticks=axisTicks(t0,t1,pxPerMs);}var lastTickX=-Infinity;for(var i=0;i<ticks.length;i++){if(ticks[i].x-lastTickX<MIN_TICK_GAP)continue;lastTickX=ticks[i].x;out.push('<line x1="'+ticks[i].x+'" y1="30" x2="'+ticks[i].x+'" y2="40" stroke="#2a3040"/><text id="axis" x="'+ticks[i].x+'" y="26">'+esc(ticks[i].label)+'</text>');}var orderedLanes=Object.keys(laneTop).sort(function(a,b){return laneTop[a]-laneTop[b];});for(var i=0;i<orderedLanes.length;i++){var l=orderedLanes[i],top=laneTop[l];if(top>40)out.push('<line x1="0" y1="'+(top-LANE_GAP/2)+'" x2="'+W+'" y2="'+(top-LANE_GAP/2)+'" stroke="#2a3040" stroke-width="1"/>');}var byId={};for(var i=0;i<nodes.length;i++)byId[nodes[i].id]=nodes[i];var laneWorkers={};for(var i=0;i<nodes.length;i++){var n=nodes[i];if(n.kind!=="worker")continue;var l=n.lane||laneOf(n);if(!laneWorkers[l])laneWorkers[l]=[];laneWorkers[l].push(n);}var laneMin={},laneMax={};for(var l in laneWorkers){for(var i=0;i<laneWorkers[l].length;i++){var g=laneWorkers[l][i];var s=g.x||GUTTER,e=s+(g.w||MIN_W);if(laneMin[l]===undefined||s<laneMin[l])laneMin[l]=s;if(laneMax[l]===undefined||e>laneMax[l])laneMax[l]=e;}}var topLevel={};for(var i=0;i<edges.length;i++){if(edges[i].kind==="parent"&&byId[edges[i].from]&&byId[edges[i].from].kind==="session")topLevel[edges[i].to]=true;}var trunkY={};for(var l in laneWorkers){var g=laneWorkers[l];var ty=null;for(var i=0;i<g.length;i++)if(topLevel[g[i].id]){ty=(g[i].y||0)+NODE_H/2;break;}if(ty===null)continue;var x0=Math.min(laneMin[l],GUTTER+PAD),x1=Math.max(laneMax[l],GUTTER+PAD);out.push('<line x1="'+x0+'" y1="'+ty+'" x2="'+x1+'" y2="'+ty+'" stroke="#6b95f5" stroke-width="1.6"/>');trunkY[l]=ty;}for(var i=0;i<edges.length;i++){var a=byId[edges[i].from],b=byId[edges[i].to];if(!a||!b)continue;if(edges[i].kind==="parent"&&a.kind==="session"){var l=b.lane||laneOf(b);var ty=trunkY[l];if(ty===undefined)continue;var bx=(b.x||GUTTER),by=(b.y||0)+NODE_H/2;out.push('<line x1="'+bx+'" y1="'+ty+'" x2="'+bx+'" y2="'+by+'" stroke="#6b95f5" stroke-width="1.6"/>');continue;}var x1=(a.x||GUTTER)+(a.w||MIN_W),y1=(a.y||0)+NODE_H/2,x2=b.x||GUTTER,y2=(b.y||0)+NODE_H/2;var mx=(x1+x2)/2;out.push('<path d="M'+x1+' '+y1+' C'+mx+' '+y1+' '+mx+' '+y2+' '+x2+' '+y2+'" fill="none" style="'+(EDGE_STYLE[edges[i].kind]||EDGE_STYLE.handoff)+'"/>');}for(var i=0;i<nodes.length;i++){var n=nodes[i];if(!n.merged)continue;var mx2=axisX(n.endedAt||n.startedAt,t0,pxPerMs),my=(n.y||0)+NODE_H/2;out.push('<line class="merge-mark" x1="'+mx2+'" y1="'+(my-9)+'" x2="'+mx2+'" y2="'+(my+9)+'"/><text x="'+(mx2+4)+'" y="'+(my+4)+'" fill="#46c47a" font-size="10">merged</text>');}for(var i=0;i<nodes.length;i++){var n=nodes[i];var cls=n.kind==="session"?"node sess":"node worker";var extra=(n.cloud?" cloud":"")+(n.merged?" merged":"");var fill=n.kind==="session"?"#243156":(STATE_COLOR[n.state]||"#8b93a7");var x=n.x||GUTTER,y=n.y||0,w=n.w||MIN_W;var boxH=NODE_H;if(n.kind==="session"){var l=laneOf(n);x=4;w=GUTTER-4;if(laneTop[l]!==undefined){y=laneTop[l];}else{var top0=y;var bottom0=laneBottom[l]!==undefined?laneBottom[l]:top0+NODE_H;y=Math.min(top0,bottom0-NODE_H);}boxH=Math.max(NODE_H,(laneBottom[l]!==undefined?laneBottom[l]:y+NODE_H)-y);}var inner=Math.max(8,w-12);var fullText,title2;if(n.kind==="session"){fullText=(n.label||shortId(tail(n.id)))+"\n"+tail(n.id);title2="";}else{fullText=tail(n.id)+(n.label?"\n"+n.label:"")+(n.provider||n.model?"\n"+(n.provider||"")+" "+(n.model||""):"")+(n.tier?" · "+n.tier:"");title2=n.cloud?" ☁":"";}out.push('<g class="'+cls+extra+'" data-id="'+esc(n.id)+'"><title>'+esc(fullText)+'</title>'+'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+boxH+'" rx="8" fill="'+fill+'"'+(n.cloud?' stroke-dasharray="5 3" stroke="#e8873a"':"")+(n.merged?' stroke="#46c47a" stroke-width="2.4"':"")+'/>');if(n.kind==="session"){out.push('<text x="'+(x+10)+'" y="'+(y+16)+'">'+esc(fitText(n.label||shortId(tail(n.id)),inner))+'</text>'+'<text x="'+(x+10)+'" y="'+(y+30)+'" fill="#8b93a7">'+esc(fitText(shortId(tail(n.id)),inner))+'</text>');}else{out.push('<text x="'+(x+10)+'" y="'+(y+16)+'">'+esc(fitText(tail(n.id),inner))+'</text>'+'<text x="'+(x+10)+'" y="'+(y+30)+'">'+esc(fitText(n.label||"",inner))+'</text>'+'<text x="'+(x+10)+'" y="'+(y+44)+'" fill="#c9d2e0">'+esc(fitText((n.provider||"")+" "+(n.model||"")+(n.tier?" · "+n.tier:""),inner))+'</text>');}if(n.cloud)out.push('<text x="'+(x+w-16)+'" y="'+(y+16)+'" fill="#e8873a">☁</text>');out.push('</g>');}return '<svg xmlns="http://www.w3.org/2000/svg" width="'+Math.max(W,600)+'" height="'+Math.max(H,120)+'">'+out.join("")+'</svg>';}
`;

export const flowPageHtml = (): string => String.raw`<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PAI Work Flow</title>
<style>
:root{--bg:#10131a;--card:#181c26;--fg:#e4e8f1;--dim:#8b93a7;--line:#2a3040;--acc:#6b95f5}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:13px/1.45 -apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}
header{display:flex;align-items:center;gap:16px;padding:8px 14px;border-bottom:1px solid var(--line);position:sticky;top:0;background:var(--bg);z-index:2;flex-wrap:wrap}
h1{font-size:15px;margin:0;font-weight:600}
.tabs button{background:var(--card);color:var(--fg);border:1px solid var(--line);padding:3px 12px;cursor:pointer;font:inherit}
.tabs button:first-child{border-radius:6px 0 0 6px}.tabs button:last-child{border-radius:0 6px 6px 0}
.tabs button.on{background:var(--acc);border-color:var(--acc);color:#fff}
#stamp{margin-left:auto;color:var(--dim)}#legend{display:flex;gap:14px;flex-wrap:wrap;font-size:11px;color:var(--dim);padding:6px 14px;border-bottom:1px solid var(--line)}
#legend .sw{display:inline-block;width:22px;height:3px;margin-right:4px;vertical-align:middle}
#legend .box{display:inline-block;width:14px;height:10px;margin-right:4px;border-radius:3px;vertical-align:middle}
#wrap{overflow:auto;padding:10px 14px 20px}svg text{font-family:-apple-system,BlinkMacSystemFont,"SF Pro Text",sans-serif}
.node rect{stroke:#2a3040;stroke-width:1}
.node .cloud{stroke-dasharray:5 3;stroke:#e8873a}
.node .merged{stroke:#46c47a;stroke-width:2.4}
.node text{fill:#fff;font-size:11px}
.sess rect{fill:#243156;stroke:#3a4d78}
.sess text{fill:#c9d2e0;font-size:12px}
#tip{position:fixed;z-index:9;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:12px;color:var(--fg);pointer-events:none;display:none;max-width:340px;white-space:pre-wrap}
#axis{font-size:11px;fill:var(--dim)}
.merge-mark{stroke:#46c47a;stroke-width:2.2}
</style></head><body>
<header><h1>Work flow</h1>
<div class="tabs" id="tabs"><button data-w="today">Today</button><button data-w="24h">24h</button><button data-w="7d">7d</button></div>
<span id="stamp">loading…</span></header>
<div id="legend"></div>
<div id="wrap"><svg id="svg" xmlns="http://www.w3.org/2000/svg"></svg></div>
<div id="tip"></div>
<script>
${RENDER_SRC}
(function(){
var hidden={}; // edge kinds toggled off from the legend
var win="today",lastJson=null,lastJsonRaw=null,scrollX=0,scrollY=0;
var wrap=document.getElementById("wrap"),svg=document.getElementById("svg"),tip=document.getElementById("tip"),stampEl=document.getElementById("stamp");

function buildLegend(){
  var el=document.getElementById("legend"),h="";
  for(var k in EDGE_STYLE){h+='<button class="lg-toggle" data-kind="'+k+'"><i class="sw" style="border-top:3px '+(EDGE_STYLE[k].indexOf("dasharray")>=0?"dashed":"solid")+' '+/stroke:(#[0-9a-f]+)/.exec(EDGE_STYLE[k])[1]+'"></i>'+k+'</button>';}
  for(var s in STATE_COLOR){if(s==="live")continue;h+='<span><i class="box" style="background:'+STATE_COLOR[s]+'"></i>'+s+'</span>';}
  h+='<span><i class="box" style="background:#181c26;border:1px dashed #e8873a"></i>cloud handoff</span><span><i class="box" style="background:#181c26;border:2.4px solid #46c47a"></i>merged</span>';
  el.innerHTML=h;
  el.querySelectorAll(".lg-toggle").forEach(function(b){
    var k=b.getAttribute("data-kind");
    b.addEventListener("click",function(){hidden[k]=!hidden[k];b.classList.toggle("off",!!hidden[k]);render(lastJson);});
    if(hidden[k])b.classList.add("off");
  });
}

/** Render with legend toggles applied: drop hidden edge kinds before drawing. */
function render(data){
  var kept=(data.edges||[]).filter(function(e){return !hidden[e.kind];});
  svg.innerHTML=renderFlowSvg({nodes:data.nodes,edges:kept,t0:data.t0,t1:data.t1,pxPerMs:data.pxPerMs,gutter:data.gutter,ticks:data.ticks});
  wireTips();
}

function wireTips(){
  var gs=svg.querySelectorAll("g.node");
  for(var i=0;i<gs.length;i++){
    (function(g){
      g.addEventListener("mousemove",function(e){
        var n=null,data=lastJson;if(!data)return;
        for(var j=0;j<data.nodes.length;j++)if(data.nodes[j].id===g.getAttribute("data-id")){n=data.nodes[j];break;}
        if(!n)return;
        tip.textContent=n.id+"\n"+(n.label||"")+"\nstate: "+n.state+(n.provider?" · "+n.provider:"")+(n.model?" / "+n.model:"")
          +(n.tier?"\nclass: "+n.tier:"")+(n.cloud?"\nhanded off to cloud":"")+(n.merged?"\nmerged":"")
          +"\nstarted "+new Date(n.startedAt).toLocaleString()+(n.endedAt?" · ended "+new Date(n.endedAt).toLocaleString():"");
        tip.style.display="block";tip.style.left=(e.clientX+12)+"px";tip.style.top=(e.clientY+12)+"px";
      });
      g.addEventListener("mouseleave",function(){tip.style.display="none";});
    })(gs[i]);
  }
}

/** "today" with less than 2 h of data (just after midnight): fall back to the last 24 h. */
function todayIsThin(data,now){
  var floor=new Date(now);floor.setHours(0,0,0,0);
  var newest=-Infinity;
  for(var i=0;i<data.nodes.length;i++){var n=data.nodes[i];var e=n.endedAt||n.startedAt;if(n.startedAt>newest)newest=n.startedAt;if(e>newest)newest=e;}
  return newest-floor.getTime()<2*3600000;
}

function load(){
  var url="/cockpit/flow.json?window="+encodeURIComponent(win);
  fetch(url,{cache:"no-store"}).then(function(r){return r.text();}).then(function(txt){
    if(lastJson&&txt===lastJsonRaw){stampEl.textContent="live · "+new Date().toLocaleTimeString();return;}
    lastJsonRaw=txt;var data=JSON.parse(txt);lastJson=data;
    // right after midnight "today" is nearly empty: show the last 24 h instead
    if(win==="today"&&todayIsThin(data,Date.now())){win="24h";lastJsonRaw=null;setTab("24h");return load();}
    scrollX=wrap.scrollLeft;scrollY=wrap.scrollTop;
    render(data);
    wrap.scrollLeft=scrollX;wrap.scrollTop=scrollY;
    stampEl.textContent="live · "+new Date().toLocaleTimeString()+" · "+data.nodes.length+" nodes, "+data.edges.length+" edges";
  }).catch(function(e){stampEl.textContent="fetch failed: "+e.message;});
}

function setTab(w){var bs=document.querySelectorAll("#tabs button");for(var i=0;i<bs.length;i++)bs[i].className=(bs[i].getAttribute("data-w")===w)?"on":"";}

document.getElementById("tabs").addEventListener("click",function(e){
  var b=e.target.closest?e.target.closest("button"):null;if(!b)return;
  win=b.getAttribute("data-w");lastJsonRaw=null;
  setTab(win);
  load();
});
setTab("today");
buildLegend();
load();
setInterval(load,3000);
})();
</script>
</body></html>
`;
