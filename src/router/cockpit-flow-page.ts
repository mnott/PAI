/**
 * cockpit-flow-page.ts — the standalone work-flow page: inline SVG of the
 * session→worker→continuation→merge graph laid out on a time axis, served by
 * GET /cockpit/flow. Vanilla ES5-ish JS, no framework; fetches
 * "/cockpit/flow.json" absolutely so it works embedded in a WKWebView too.
 * Dark theme matches the cockpit.
 */

/** State → fill colour (dark-theme palette). */
const STATE_COLOR: Record<string, string> = {
  running: "#6b95f5", queued: "#8b93a7", done: "#46c47a", failed: "#ef6b6b", lost: "#ef6b6b",
  killed: "#ef6b6b", review: "#e8a43a", asking: "#e8a43a", deepfrozen: "#9a6bd8", live: "#6b95f5",
};

/** Edge kind → stroke style. Session→worker parent edges are drawn as a lane trunk + tick, not curves. */
const EDGE_STYLE: Record<string, string> = {
  parent: "stroke:#6b95f5;stroke-width:1.6",
  continuation: "stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4",
  fallthrough: "stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4",
  handoff: "stroke:#e8873a;stroke-width:1.6",
};

/** Hidden edge kinds (toggled from the legend); session→worker parent edges are trunk/tick, always drawn. */
const hiddenKinds = new Set<string>();

/** Approximate width (px) of one character at the page's 11px system font. */
const CHAR_W = 6.2;

/** Truncate `text` so it fits inside `w` px, appending "…"; full text lives in a <title>. */
export function fitText(text: string, w: number): string {
  const cap = Math.max(1, Math.floor(w / CHAR_W));
  if (text.length <= cap) return text;
  return text.slice(0, Math.max(1, cap - 1)) + "…";
}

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
(function(){
var STATE_COLOR={"running":"#6b95f5","queued":"#8b93a7","done":"#46c47a","failed":"#ef6b6b","lost":"#ef6b6b","killed":"#ef6b6b","review":"#e8a43a","asking":"#e8a43a","deepfrozen":"#9a6bd8","live":"#6b95f5"};
var EDGE_STYLE={"parent":"stroke:#6b95f5;stroke-width:1.6","continuation":"stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4","fallthrough":"stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4","handoff":"stroke:#e8873a;stroke-width:1.6"};
var hidden={}; // edge kinds toggled off from the legend
var GUTTER=210,PAD=10,MIN_W=48,TARGET_MINUTES=10,TARGET_MIN_W=60,MIN_TICK_GAP=60,NODE_H=52,ROW_H=74,LIVE_SPAN_MS=30*60000,HOUR=3600000,CHAR_W=6.2,GAP_MS=5000;
var win="today",lastJson=null,lastJsonRaw=null,scrollX=0,scrollY=0;
var wrap=document.getElementById("wrap"),svg=document.getElementById("svg"),tip=document.getElementById("tip"),stamp=document.getElementById("stamp");

function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c];});}
function tail(id){var p=id.split(":");return p.length>1?p[p.length-1]:id;}
function shortId(id){return id.length>10?id.slice(0,8):id;}
/** Truncate text to fit w px (≈CHAR_W px/char at 11px), appending "…". */
function fitText(text,w){var cap=Math.max(1,Math.floor(w/CHAR_W));if(text.length<=cap)return text;return text.slice(0,Math.max(1,cap-1))+"…";}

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

/** Map ms → x on the axis; the axis spans [t0,t1] right of the label gutter. */
function axisX(ms,t0,pxPerMs){return GUTTER+PAD+Math.max(0,ms-t0)*pxPerMs;}

/** Scale: a 10-minute run is at least 60 px wide; the SVG grows to fit. */
function scaleFor(spanMs){return Math.max(TARGET_MIN_W/(TARGET_MINUTES*60000),MIN_W/LIVE_SPAN_MS);}

/** Hour ticks by default; finer steps when zoomed in, never closer than MIN_TICK_GAP px. */
function axisTicks(t0,t1,pxPerMs){
  var minStep=Math.ceil((MIN_TICK_GAP/pxPerMs)/HOUR)*HOUR;
  var span=t1-t0,step=HOUR;
  if(span<4*HOUR&&minStep<=15*60000)step=15*60000;
  else if(span<8*HOUR&&minStep<=30*60000)step=30*60000;
  step=Math.max(minStep,step);
  var t=[];
  for(var ms=Math.floor(t0/step)*step;ms<=t1;ms+=step){
    t.push({x:axisX(ms,t0,pxPerMs),label:new Date(ms).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})});
  }
  return t;
}

/** Client-side fallback layout (same rules as the server) when JSON has no x/y. */
function timeline(nodes){
  var t0=Infinity,t1=-Infinity;
  for(var i=0;i<nodes.length;i++){var n=nodes[i];if(n.startedAt<t0)t0=n.startedAt;var e=n.endedAt||n.startedAt+LIVE_SPAN_MS;if(e>t1)t1=e;}
  if(!isFinite(t0))t0=0;if(!isFinite(t1)||t1<=t0)t1=t0+HOUR;
  var pxPerMs=scaleFor(t1-t0);
  var lanes={};
  for(var i=0;i<nodes.length;i++){var n=nodes[i];var l=n.kind==="session"?n.id:(n.sessionId?"session:"+n.sessionId:"none");(lanes[l]||(lanes[l]=[])).push(n);}
  function laneStart(g){var m=Infinity;for(var i=0;i<g.length;i++)if(g[i].startedAt<m)m=g[i].startedAt;return m;}
  var order=Object.keys(lanes).sort(function(a,b){return laneStart(lanes[a])-laneStart(lanes[b]);});
  var maxRow=0;
  for(var k=0;k<order.length;k++){
    var g=lanes[order[k]];
    var sess=null;for(var i=0;i<g.length;i++)if(g[i].kind==="session")sess=g[i];
    if(sess){sess.x=4;sess.y=maxRow*ROW_H+40;sess.w=GUTTER-4;maxRow++;}
    var ws=[];for(var i=0;i<g.length;i++)if(g[i].kind!=="session")ws.push(g[i]);
    ws.sort(function(a,b){return (a.startedAt||0)-(b.startedAt||0);});
    // rows are packed GLOBALLY, not per lane: two lanes' runs may overlap in time
    // and must never share a row band; strict overlap plus a boundary margin so
    // a run that starts exactly when its predecessor ends does not touch (same
    // rules as the server's layoutFlow)
    var occ=[];
    for(var j=0;j<ws.length;j++){var w=ws[j];var s=w.startedAt||t0;var e=Math.max(w.endedAt||s+LIVE_SPAN_MS,s+LIVE_SPAN_MS);
      var r=1;while(occ[r]&&occ[r].some(function(o){return o.end+GAP_MS>=s&&o.start-GAP_MS<=e;}))r++;
      (occ[r]||(occ[r]=[])).push({start:s,end:e});if(r>maxRow)maxRow=r;
      w.lane=order[k];w.row=maxRow;
      w.x=axisX(s,t0,pxPerMs);w.y=maxRow*ROW_H+40;w.w=Math.max(MIN_W,(e-s)*pxPerMs);}
  }
  return {t0:t0,t1:t1,pxPerMs:pxPerMs,maxRow:maxRow};
}

function render(data){
  var nodes=data.nodes||[],edges=data.edges||[];
  var ax=null;
  if(nodes.length&&!nodes[0].lane){ax=timeline(nodes);}
  var W=0,H=0;
  for(var i=0;i<nodes.length;i++){W=Math.max(W,(nodes[i].x||GUTTER)+(nodes[i].w||MIN_W)+40);H=Math.max(H,(nodes[i].y||0)+NODE_H+70);}
  // the server's layoutFlow size wins when it is sent; node extents are the fallback
  if(data.width!==undefined&&data.height!==undefined){W=Math.max(W,data.width);H=Math.max(H,data.height);}
  var t0=ax?ax.t0:(data.t0!==undefined?data.t0:0),t1=ax?ax.t1:(data.t1!==undefined?data.t1:t0+3600000);
  var pxPerMs=ax?ax.pxPerMs:scaleFor(t1-t0);
  var fw=Math.max(W,600),fh=Math.max(H,120);
  svg.setAttribute("width",fw);svg.setAttribute("height",fh);
  // without width/height the browser defaults to 300x150 and clips everything;
  // viewBox matches so the canvas is exactly the layout size (no scaling)
  svg.setAttribute("viewBox","0 0 "+fw+" "+fh);
  var out="";
  // time axis header + lane gridlines; ticks are skipped when their labels would collide
  var ticks=axisTicks(t0,t1,pxPerMs);
  var lastTickX=-Infinity;
  for(var i=0;i<ticks.length;i++){
    if(ticks[i].x-lastTickX<MIN_TICK_GAP)continue;
    lastTickX=ticks[i].x;
    out+='<line x1="'+ticks[i].x+'" y1="30" x2="'+ticks[i].x+'" y2="40" stroke="#2a3040"/><text id="axis" x="'+ticks[i].x+'" y="26">'+esc(ticks[i].label)+'</text>';
  }
  var byId={};for(var i=0;i<nodes.length;i++)byId[nodes[i].id]=nodes[i];
  // session→worker parent edges: one horizontal trunk per lane from the gutter
  // across the lane's time span, plus a short vertical tick into each top-level
  // worker (a worker whose parent is another worker hangs off that curve instead)
  var lanes={};
  for(var i=0;i<nodes.length;i++){var n=nodes[i];if(n.kind!=="worker")continue;var l=n.lane||(n.sessionId?"session:"+n.sessionId:"none");(lanes[l]||(lanes[l]=[])).push(n);}
  var laneMin={},laneMax={};
  for(var l in lanes){var g=lanes[l];for(var i=0;i<g.length;i++){var s=g[i].x||GUTTER,e=s+(g[i].w||MIN_W);if(laneMin[l]===undefined||s<laneMin[l])laneMin[l]=s;if(laneMax[l]===undefined||e>laneMax[l])laneMax[l]=e;}}
  var topLevel={}; // worker ids whose session-parent edge exists (no worker parent)
  for(var i=0;i<edges.length;i++){if(edges[i].kind==="parent"&&byId[edges[i].from]&&byId[edges[i].from].kind==="session")topLevel[edges[i].to]=true;}
  var trunkY={},trunkX={}; // lane → trunk y and x range, for tick drawing
  if(!hidden.parent){
    for(var l in lanes){
      var g=lanes[l];var ty=null;for(var i=0;i<g.length;i++)if(topLevel[g[i].id]){ty=(g[i].y||0)+NODE_H/2;break;}
      if(ty===null)continue; // lane has no session-rooted workers: no trunk
      var x0=Math.min(laneMin[l],GUTTER+PAD),x1=Math.max(laneMax[l],GUTTER+PAD);
      out+='<line x1="'+x0+'" y1="'+ty+'" x2="'+x1+'" y2="'+ty+'" stroke="#6b95f5" stroke-width="1.6"/>';
      trunkY[l]=ty;trunkX[l]={x0:x0,x1:x1};
    }
  }
  // edges first (under nodes); worker→worker curves only (parent from session is trunk+tick)
  for(var i=0;i<edges.length;i++){
    var a=byId[edges[i].from],b=byId[edges[i].to];if(!a||!b)continue;
    if(edges[i].kind==="parent"&&a.kind==="session"){
      if(hidden.parent)continue;
      var l=b.lane||(b.sessionId?"session:"+b.sessionId:"none");
      var ty=trunkY[l];if(ty===undefined)continue;
      var bx=(b.x||GUTTER),by=(b.y||0)+NODE_H/2;
      out+='<line x1="'+bx+'" y1="'+ty+'" x2="'+bx+'" y2="'+by+'" stroke="#6b95f5" stroke-width="1.6"/>';
      continue;
    }
    if(hidden[edges[i].kind])continue;
    var x1=(a.x||GUTTER)+(a.w||MIN_W),y1=(a.y||0)+NODE_H/2,x2=b.x||GUTTER,y2=(b.y||0)+NODE_H/2;
    var mx=(x1+x2)/2;
    out+='<path d="M'+x1+' '+y1+' C'+mx+' '+y1+' '+mx+' '+y2+' '+x2+' '+y2+'" fill="none" style="'+(EDGE_STYLE[edges[i].kind]||EDGE_STYLE.handoff)+'"/>';
  }
  // merge markers: a merged run lands on the axis at its end time
  for(var i=0;i<nodes.length;i++){var n=nodes[i];if(!n.merged)continue;
    var mx2=axisX(n.endedAt||n.startedAt,t0,pxPerMs),my=(n.y||0)+NODE_H/2;
    out+='<line class="merge-mark" x1="'+mx2+'" y1="'+(my-9)+'" x2="'+mx2+'" y2="'+(my+9)+'"/><text x="'+(mx2+4)+'" y="'+(my+4)+'" fill="#46c47a" font-size="10">merged</text>';
  }
  // nodes: session labels live in the fixed left gutter, workers on the axis;
  // every label is clipped to its rect and the full text goes in a <title> tooltip
  for(var i=0;i<nodes.length;i++){
    var n=nodes[i];var cls=n.kind==="session"?"node sess":"node worker";
    var extra=(n.cloud?" cloud":"")+(n.merged?" merged":"");
    var fill=n.kind==="session"?"#243156":(STATE_COLOR[n.state]||"#8b93a7");
    var x=n.x||GUTTER,y=n.y||0,w=n.w||MIN_W;
    var inner=Math.max(8,w-12); // text starts 10 px in, keeps ≥2 px of right margin
    var fullText,title2;
    if(n.kind==="session"){fullText=(n.label||shortId(tail(n.id)))+"\n"+tail(n.id);title2="";}
    else{fullText=tail(n.id)+(n.label?"\n"+n.label:"")+(n.provider||n.model?"\n"+(n.provider||"")+" "+(n.model||""):"")+(n.tier?" · "+n.tier:"");title2=n.cloud?" ☁":"";}
    out+='<g class="'+cls+extra+'" data-id="'+esc(n.id)+'"><title>'+esc(fullText)+'</title>'
      +'<rect x="'+x+'" y="'+y+'" width="'+w+'" height="'+NODE_H+'" rx="8" fill="'+fill+'"'
      +(n.cloud?' stroke-dasharray="5 3" stroke="#e8873a"':"")+(n.merged?' stroke="#46c47a" stroke-width="2.4"':"")+'/>';
    if(n.kind==="session"){
      out+='<text x="'+(x+10)+'" y="'+(y+16)+'">'+esc(fitText(n.label||shortId(tail(n.id)),inner))+'</text>'
        +'<text x="'+(x+10)+'" y="'+(y+30)+'" fill="#8b93a7">'+esc(fitText(shortId(tail(n.id)),inner))+'</text>';
    }else{
      out+='<text x="'+(x+10)+'" y="'+(y+16)+'">'+esc(fitText(tail(n.id),inner))+'</text>'
        +'<text x="'+(x+10)+'" y="'+(y+30)+'">'+esc(fitText(n.label||"",inner))+'</text>'
        +'<text x="'+(x+10)+'" y="'+(y+44)+'" fill="#c9d2e0">'+esc(fitText((n.provider||"")+" "+(n.model||"")+(n.tier?" · "+n.tier:""),inner))+'</text>';
    }
    if(n.cloud)out+='<text x="'+(x+w-16)+'" y="'+(y+16)+'" fill="#e8873a">☁</text>';
    out+='</g>';
  }
  svg.innerHTML=out;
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
    if(lastJson&&txt===lastJsonRaw){stamp.textContent="live · "+new Date().toLocaleTimeString();return;}
    lastJsonRaw=txt;var data=JSON.parse(txt);lastJson=data;
    // right after midnight "today" is nearly empty: show the last 24 h instead
    if(win==="today"&&todayIsThin(data,Date.now())){win="24h";lastJsonRaw=null;setTab("24h");return load();}
    scrollX=wrap.scrollLeft;scrollY=wrap.scrollTop;
    render(data);
    wrap.scrollLeft=scrollX;wrap.scrollTop=scrollY;
    stamp.textContent="live · "+new Date().toLocaleTimeString()+" · "+data.nodes.length+" nodes, "+data.edges.length+" edges";
  }).catch(function(e){stamp.textContent="fetch failed: "+e.message;});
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
