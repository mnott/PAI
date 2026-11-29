/**
 * cockpit-flow-page.ts — the standalone work-flow page: inline SVG of the
 * session→worker→continuation→merge graph, served by GET /cockpit/flow.
 * Vanilla ES5-ish JS, no framework; fetches "/cockpit/flow.json" absolutely so
 * it works embedded in a WKWebView too. Dark theme matches the cockpit.
 */

/** State → fill colour (dark-theme palette). */
const STATE_COLOR: Record<string, string> = {
  running: "#6b95f5", queued: "#8b93a7", done: "#46c47a", failed: "#ef6b6b", lost: "#ef6b6b",
  killed: "#ef6b6b", review: "#e8a43a", asking: "#e8a43a", deepfrozen: "#9a6bd8", live: "#6b95f5",
};

/** Edge kind → stroke style. */
const EDGE_STYLE: Record<string, string> = {
  parent: "stroke:#6b95f5;stroke-width:1.6",
  continuation: "stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4",
  fallthrough: "stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4",
  handoff: "stroke:#e8873a;stroke-width:1.6",
  merge: "stroke:#46c47a;stroke-width:1.6",
};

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
#tip{position:fixed;z-index:9;background:var(--card);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font-size:12px;color:var(--fg);pointer-events:none;display:none;max-width:340px;white-space:pre-wrap}
#axis{font-size:11px;fill:var(--dim)}
</style></head><body>
<header><h1>Work flow</h1>
<div class="tabs" id="tabs"><button data-w="today">Today</button><button data-w="24h">24h</button><button data-w="7d">7d</button></div>
<span id="stamp">loading…</span></header>
<div id="legend"></div>
<div id="wrap"><svg id="svg" xmlns="http://www.w3.org/2000/svg"></svg></div>
<div id="tip"></div>
<script>
(function(){
var NOW=Date.now();
var STATE_COLOR={"running":"#6b95f5","queued":"#8b93a7","done":"#46c47a","failed":"#ef6b6b","lost":"#ef6b6b","killed":"#ef6b6b","review":"#e8a43a","asking":"#e8a43a","deepfrozen":"#9a6bd8","live":"#6b95f5"};
var EDGE_STYLE={"parent":"stroke:#6b95f5;stroke-width:1.6","continuation":"stroke:#e4e8f1;stroke-width:1.4;stroke-dasharray:6 4","fallthrough":"stroke:#8b93a7;stroke-width:1.2;stroke-dasharray:2 4","handoff":"stroke:#e8873a;stroke-width:1.6","merge":"stroke:#46c47a;stroke-width:1.6"};
var NODE_W=190,NODE_H=52;
var win="today",lastJson=null,scrollX=0,scrollY=0;
var wrap=document.getElementById("wrap"),svg=document.getElementById("svg"),tip=document.getElementById("tip"),stamp=document.getElementById("stamp");

function esc(s){return String(s).replace(/[&<>"']/g,function(c){return {"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;","'":"&#39;"}[c];});}
function tail(id){var p=id.split(":");return p.length>1?p[p.length-1]:id;}

function buildLegend(){
  var el=document.getElementById("legend"),h="";
  for(var k in EDGE_STYLE){h+='<span><i class="sw" style="'+EDGE_STYLE[k]+'"></i>'+k+'</span>';}
  for(var s in STATE_COLOR){if(s==="live")continue;h+='<span><i class="box" style="background:'+STATE_COLOR[s]+'"></i>'+s+'</span>';}
  h+='<span><i class="box" style="background:#181c26;border:1px dashed #e8873a"></i>cloud handoff</span><span><i class="box" style="background:#181c26;border:2.4px solid #46c47a"></i>merged</span>';
  el.innerHTML=h;
}

function axisTicks(nodes,W){
  var t=[];var min=Infinity,max=-Infinity;
  for(var i=0;i<nodes.length;i++){if(nodes[i].startedAt){if(nodes[i].startedAt<min)min=nodes[i].startedAt;if(nodes[i].startedAt>max)max=nodes[i].startedAt;}}
  if(min===Infinity)return t;
  var hour=3600000,start=Math.floor(min/hour)*hour,end=max||min+hour,n=Math.max(1,Math.round((end-start)/hour));
  for(var i=0;i<=n;i++){var ms=start+(end-start)*(i/n);t.push({x:20+(W-40)*(i/n),label:new Date(ms).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"})});}
  return t;
}

function render(data){
  var nodes=data.nodes||[],edges=data.edges||[];
  // client-side fallback layout if the JSON has no x/y (server normally sends them)
  if(nodes.length&&!nodes[0].col&&nodes[0].col!==0){layered(nodes,edges);}
  var W=0,H=0;
  for(var i=0;i<nodes.length;i++){W=Math.max(W,nodes[i].x+NODE_W+40);H=Math.max(H,nodes[i].y+NODE_H+70);}
  svg.setAttribute("width",Math.max(W,600));svg.setAttribute("height",Math.max(H,120));
  var out="";
  // time axis header
  var ticks=axisTicks(nodes,W);
  for(var i=0;i<ticks.length;i++){out+='<line x1="'+ticks[i].x+'" y1="30" x2="'+ticks[i].x+'" y2="40" stroke="#2a3040"/><text id="axis" x="'+ticks[i].x+'" y="26">'+esc(ticks[i].label)+'</text>';}
  // edges first (under nodes)
  var byId={};for(var i=0;i<nodes.length;i++)byId[nodes[i].id]=nodes[i];
  for(var i=0;i<edges.length;i++){
    var a=byId[edges[i].from],b=byId[edges[i].to];if(!a||!b)continue;
    var x1=a.x+NODE_W,y1=a.y+NODE_H/2,x2=b.x,y2=b.y+NODE_H/2;
    var mx=(x1+x2)/2;
    out+='<path d="M'+x1+' '+y1+' C'+mx+' '+y1+' '+mx+' '+y2+' '+x2+' '+y2+'" fill="none" style="'+(EDGE_STYLE[edges[i].kind]||EDGE_STYLE.parent)+'"/>';
  }
  // nodes
  for(var i=0;i<nodes.length;i++){
    var n=nodes[i];var cls=n.kind==="session"?"session":"worker";
    var extra=(n.cloud?" cloud":"")+(n.merged?" merged":"");
    var fill=n.kind==="session"?"#243156":(STATE_COLOR[n.state]||"#8b93a7");
    out+='<g class="node '+cls+extra+'" data-id="'+esc(n.id)+'">'
      +'<rect x="'+n.x+'" y="'+n.y+'" width="'+NODE_W+'" height="'+NODE_H+'" rx="8" fill="'+fill+'"'
      +(n.cloud?' stroke-dasharray="5 3" stroke="#e8873a"':"")+(n.merged?' stroke="#46c47a" stroke-width="2.4"':"")+'/>'
      +'<text x="'+(n.x+10)+'" y="'+(n.y+16)+'">'+esc(tail(n.id))+'</text>'
      +'<text x="'+(n.x+10)+'" y="'+(n.y+30)+'">'+esc((n.label||"").slice(0,26))+'</text>'
      +'<text x="'+(n.x+10)+'" y="'+(n.y+44)+'" fill="#c9d2e0">'+esc((n.provider||"")+" "+(n.model||""))+(n.tier?" · "+esc(n.tier):"")+'</text>'
      +(n.cloud?'<text x="'+(n.x+NODE_W-16)+'" y="'+(n.y+16)+'" fill="#e8873a">☁</text>':"")
      +'</g>';
  }
  svg.innerHTML=out;
  wireTips();
}

function layered(nodes,edges){
  var idx={};for(var i=0;i<nodes.length;i++)idx[nodes[i].id]=i;
  var rev=[];for(var i=0;i<nodes.length;i++)rev.push([]);
  for(var i=0;i<edges.length;i++){var a=idx[edges[i].from],b=idx[edges[i].to];if(a!==undefined&&b!==undefined)rev[b].push(a);}
  var depth={};var visiting={};
  function dfs(v){if(depth[v]!==undefined)return depth[v];if(visiting[v])return 0;visiting[v]=1;var d=0;
    for(var i=0;i<rev[v].length;i++)d=Math.max(d,dfs(rev[v][i])+1);delete visiting[v];depth[v]=d;return d;}
  for(var i=0;i<nodes.length;i++)dfs(i);
  var cols={};var maxCol=0,maxRow=0;
  var order=[];for(var i=0;i<nodes.length;i++)order.push(i);
  order.sort(function(a,b){return (nodes[a].startedAt||0)-(nodes[b].startedAt||0);});
  for(var k=0;k<order.length;k++){var i=order[k];var c=depth[i]||0;if(c>maxCol)maxCol=c;
    var g=cols[c]||(cols[c]=[]);g.push(i);}
  for(var c in cols){for(var r=0;r<cols[c].length;r++){var n=nodes[cols[c][r]];n.col=+c;n.row=r;n.x=(+c)*220+20;n.y=r*74+40;if(r>maxRow)maxRow=r;}}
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

function load(){
  var url="/cockpit/flow.json?window="+encodeURIComponent(win);
  fetch(url,{cache:"no-store"}).then(function(r){return r.text();}).then(function(txt){
    if(lastJson&&txt===lastJsonRaw){stamp.textContent="live · "+new Date().toLocaleTimeString();return;}
    lastJsonRaw=txt;var data=JSON.parse(txt);lastJson=data;
    scrollX=wrap.scrollLeft;scrollY=wrap.scrollTop;
    render(data);
    wrap.scrollLeft=scrollX;wrap.scrollTop=scrollY;
    stamp.textContent="live · "+new Date().toLocaleTimeString()+" · "+data.nodes.length+" nodes, "+data.edges.length+" edges";
  }).catch(function(e){stamp.textContent="fetch failed: "+e.message;});
}

var lastJsonRaw=null;
document.getElementById("tabs").addEventListener("click",function(e){
  var b=e.target.closest?e.target.closest("button"):null;if(!b)return;
  win=b.getAttribute("data-w");lastJsonRaw=null;
  var bs=document.querySelectorAll("#tabs button");for(var i=0;i<bs.length;i++)bs[i].className=bs[i]===b?"on":"";
  load();
});
document.querySelector('#tabs button[data-w="today"]').className="on";
buildLegend();
load();
setInterval(load,3000);
})();
</script>
</body></html>
`;
