import {PALLET, settlePrediction} from './reconstruct-core.js?v=24';
import {supportReport} from './reconstruct-layout.js?v=24';
import {wallEdges, contours, detectFaces} from './photo-vision.js?v=24';

const sides = ['FRONT','RIGHT','BACK','LEFT'];
const span = side => side==='FRONT' || side==='BACK' ? PALLET[0] : PALLET[1];
const clamp = (x,lo,hi) => Math.min(hi,Math.max(lo,x));

const topOfLoad = boxes => Math.max(...boxes.map(b=>b.corner_pos[2]+b.dims[2]));

export function loadHeight(heads) {
  const values = heads.map(head=>topOfLoad(head.boxes));
  return values.sort((a,b)=>a-b)[Math.floor(values.length/2)];
}

function dimensions(heads) {
  const shapes = new Map();
  for (const head of heads) for (const {type,dims} of head.boxes) {
    for (const [a,b,c] of [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]]) {
      const w=dims[a], h=dims[b], depth=dims[c];
      if (w>120 || depth>120) continue;
      const key=[type,w,h,depth].join('/');
      if (!shapes.has(key)) shapes.set(key,{type,w,h,depth});
    }
  }
  return [...shapes.values()];
}

export function toWorld(side,u,z,shape) {
  const {w,h,depth} = shape;
  const extent = span(side);
  if (w>extent || depth>PALLET[0]+PALLET[1]-extent) return null;
  let start=clamp(Math.round(u-w/2),0,extent-w);
  if (start<=2) start=0;
  else if (extent-w-start<=2) start=extent-w;
  const base=Math.max(0,Math.round(z-h/2));
  switch (side) {
    case 'FRONT': return {dims:[w,depth,h],corner_pos:[start,0,base]};
    case 'BACK': return {dims:[w,depth,h],corner_pos:[extent-start-w,PALLET[1]-depth,base]};
    case 'RIGHT': return {dims:[depth,w,h],corner_pos:[PALLET[0]-depth,start,base]};
    case 'LEFT': return {dims:[depth,w,h],corner_pos:[0,extent-start-w,base]};
  }
}

function proposals(rect,side,height) {
  const u=(rect.left+rect.right)*span(side)/2;
  const z=(1-(rect.top+rect.bottom)/2)*height;
  const list=[];
  for (const shape of rect.options) {
    const pose = toWorld(side,u,z,shape);
    if (pose) list.push({...pose,type:shape.type,error:shape.error});
  }
  return list;
}

function costFor(box,poses,side) {
  let best=null;
  const depth = side==='FRONT' || side==='BACK' ? 1 : 0;
  for (const pose of poses) {
    if (pose.type!==box.type) continue;
    const d = pose.dims;
    if (box.type==='CUSTOM' && ![...d].sort().every((v,i)=>v===[...box.dims].sort()[i])) continue;
    const delta = axis => Math.abs(pose.corner_pos[axis]+d[axis]/2-box.corner_pos[axis]-box.dims[axis]/2);
    const lateral=delta(1-depth), vertical=delta(2), inset=delta(depth);
    const turn = d[0]===box.dims[0] && d[1]===box.dims[1] ? 0 : .18;
    const cost=pose.error*1.9 + turn + lateral/58 + vertical/76 + inset/48;
    if (cost<1.12 && (!best || cost<best.cost)) best={pose,cost};
  }
  return best;
}

// Rectangular Hungarian assignment. An unmatched detection has its own dummy
// column so a weak rectangle never forces a scanned ID onto the outside wall.
function assign(weights,boxCount) {
  const n=weights.length, m=boxCount+n;
  const u=new Float64Array(n+1), v=new Float64Array(m+1);
  const owners=new Int32Array(m+1), path=new Int32Array(m+1);
  for (let i=1;i<=n;i++) {
    owners[0]=i;
    let j=0;
    const distance=new Float64Array(m+1).fill(Infinity);
    const visited=new Uint8Array(m+1);
    do {
      visited[j]=1;
      const row=owners[j];
      let delta=Infinity, next=0;
      for (let k=1;k<=m;k++) {
        if (visited[k]) continue;
        const cost=(k<=boxCount ? -weights[row-1][k-1] : 0)-u[row]-v[k];
        if (cost<distance[k]) {
          distance[k]=cost;
          path[k]=j;
        }
        if (distance[k]<delta) {
          delta=distance[k];
          next=k;
        }
      }
      for (let k=0;k<=m;k++) {
        if (visited[k]) {
          u[owners[k]]+=delta;
          v[k]-=delta;
        } else distance[k]-=delta;
      }
      j=next;
    } while (owners[j]);
    do {
      const prev=path[j];
      owners[j]=owners[prev];
      j=prev;
    } while (j);
  }
  const pairs=[];
  for (let k=1;k<=boxCount;k++) {
    const i=owners[k]-1;
    if (i>=0 && weights[i][k-1]>0) pairs.push([i,k-1]);
  }
  return pairs;
}

function match(head,views) {
  const regions=views.flatMap(view=>view.faces.map(rect=>({rect,view})));
  const matrix=regions.map(({rect,view})=>{
    const candidates=proposals(rect,view.side,view.height);
    return head.boxes.map(box=>costFor(box,candidates,view.side));
  });
  const weights=matrix.map((row,i)=>row.map(item=>item
    ? Math.max(0,regions[i].rect.score-.47*item.cost-.13) : -1));
  const hits=[];
  let agreement=0;
  for (const [i,j] of assign(weights,head.boxes.length)) {
    const {pose,cost}=matrix[i][j], {rect,view}=regions[i];
    const score=clamp(rect.score*(1-.45*cost),0,1);
    const {id}=head.boxes[j];
    hits.push({id,rect,score,side:view.side,wall:view.wall,dims:pose.dims,corner_pos:pose.corner_pos});
    agreement+=weights[i][j]*(.014+Math.min(.13,rect.area));
  }
  return {headIndex:head.headIndex,hits,agreement};
}

function views(image,quad,heads,side,height) {
  const initial=height || loadHeight(heads);
  const shapes=dimensions(heads);
  const regions=contours(wallEdges(image,quad,initial));
  const choices = side==='auto' ? sides : [side];
  const scales=height ? [height] : [...new Set([1,.97,1.03,.94,1.06,.90,1.10,.85,1.15]
    .map(f=>Math.max(1,Math.round(initial*f))))];
  const result=[];
  for (const width of new Set(choices.map(span))) {
    const variants=scales.map(h=>{
      const faces=detectFaces(regions,width,h,shapes).slice(0,Math.min(120,heads[0].boxes.length+12));
      const coverage=faces.reduce((s,r)=>s+r.score*r.area,0);
      return {faces,height:h,quality:coverage-.18*Math.abs(1-h/initial)};
    });
    const strong=variants.sort((a,b)=>b.quality-a.quality).slice(0,3);
    for (const option of choices.filter(s=>span(s)===width)) {
      for (const v of strong) if (v.faces.length) result.push({...v,side:option});
    }
  }
  return result;
}

// Scan order can leave the entire layout reflected. Correct the whole
// hypothesis (including hidden boxes) only when the image supports it.
export function reflectHead(head,mirror) {
  if (!mirror) return head;
  const boxes=head.boxes.map(box=>{
    const pos=[...box.corner_pos];
    for (const axis of [0,1]) {
      if (mirror & (1<<axis)) pos[axis]=PALLET[axis]-pos[axis]-box.dims[axis];
    }
    return {...box,corner_pos:pos};
  });
  return {...head,boxes};
}

export function analysePhoto(image,quads,heads,side,height) {
  const shortlist=new Map();
  const walls = quads.map((quad,wall)=>views(image,quad,heads,side,height).map(view=>({...view,wall})));
  function evaluate(head,sequence,mirror) {
    const result=match(head,sequence);
    if (!result.hits.length) return;
    if (sequence.length===2 && sequence.some(view=>result.hits.filter(hit=>hit.wall===view.wall).length<3)) {
      return;
    }
    const quality = sequence.reduce((sum,v)=>sum+v.quality,0);
    const reflectionPenalty = mirror===0 ? 0 : mirror===3 ? .075 : .055;
    const score=result.agreement+.045*quality+.085*head.confidence-reflectionPenalty;
    const key=head.headIndex+'-'+mirror;
    if (score<=(shortlist.get(key)?.score ?? 0)) return;
    const largest=sequence.reduce((a,b)=>a.quality>b.quality ? a : b);
    shortlist.set(key,{...result,wall:largest.wall,score,mirror,height:largest.height,
      side:sequence.map(v=>v.side).join(' + '),faceCount:sequence.reduce((n,v)=>n+v.faces.length,0),
      wallCount:sequence.length});
  }
  for (const mirror of [0,1,2,3]) for (const source of heads) {
    const head=reflectHead(source,mirror);
    for (const wall of walls) for (const view of wall) evaluate(head,[view],mirror);
    if (walls.length!==2 || side!=='auto') continue;
    // The right wall in a corner view follows the left wall clockwise. Solve
    // both sets of detections together, sharing the same pool of scan IDs.
    for (const first of walls[0]) {
      const expected=sides[(sides.indexOf(first.side)+1)%sides.length];
      const second=walls[1].find(v=>v.side===expected && Math.abs(first.height-v.height)<=.055*first.height);
      if (second) evaluate(head,[first,second],mirror);
    }
  }

  const candidates=[...shortlist.values()].sort((a,b)=>b.score-a.score);
  if (!candidates.length) throw new Error('No matching box faces. Check the wall corners, side and load height, or try a clearer photo.');
  if (heads[0].boxes.length>90) return candidates[0];
  // Break photographic ambiguities by checking which high-scoring proposal
  // already explains the wall after physically settling the model's boxes.
  const finalists=candidates.slice(0,4);
  for (const candidate of finalists) {
    const source=heads.find(h=>h.headIndex===candidate.headIndex);
    const head=reflectHead(source,candidate.mirror);
    const selected=new Map(candidate.hits.map(hit=>[hit.id,hit]));
    const stable=assess(settlePrediction(head.boxes),selected,head);
    const share=stable.aligned/selected.size;
    // A plausible front row can still hide a stray stack above the photographed
    // load. A measured height is more reliable than an estimated one.
    const delta=Math.abs(topOfLoad(stable.boxes)-candidate.height);
    const heightCost=height ? .20*Math.min(1,delta/36) : .075*Math.min(1,Math.max(0,delta-8)/42);
    candidate.score+=.17*share*Math.min(1,selected.size/8)-.02*stable.weak-heightCost;
  }
  return finalists.sort((a,b)=>b.score-a.score)[0];
}

function assess(boxes,selected,head,height=0) {
  const {weak,lowest,weakIds}=supportReport(boxes);
  const heightError=height ? Math.abs(topOfLoad(boxes)-height) : 0;
  let cost=90*weak+30*(1-lowest)+4*heightError, aligned=0;
  for (const [i,box] of boxes.entries()) {
    const raw=head.boxes[i];
    const hit=selected.get(box.id);
    // Compare the visible projection. The photo says little about the distance
    // behind the outer wall, unless another parcel hides the face.
    const delta=box.corner_pos.map((p,a)=>p-raw.corner_pos[a]);
    cost+=.14*Math.hypot(...delta);
    if (!hit) continue;
    const axis=hit.side==='FRONT' || hit.side==='BACK' ? 1 : 0;
    const lateral=1-axis;
    const positive=hit.side==='BACK' || hit.side==='RIGHT';
    const inset=positive ? PALLET[axis]-box.corner_pos[axis]-box.dims[axis] : box.corner_pos[axis];
    const difference=a=>Math.abs(box.corner_pos[a]-hit.corner_pos[a]);
    const sizeError=Math.abs(box.dims[lateral]-hit.dims[lateral])+Math.abs(box.dims[2]-hit.dims[2]);
    const distance=Math.hypot(difference(lateral),difference(2)) + sizeError;
    const covered=boxes.some(other=>{
      if (other===box) return false;
      const p=other.corner_pos, d=other.dims;
      const nearer=positive ? p[axis]>=box.corner_pos[axis]+box.dims[axis] : p[axis]+d[axis]<=box.corner_pos[axis];
      if (!nearer) return false;
      const hides=a=>p[a]<=box.corner_pos[a]+box.dims[a]/2 && p[a]+d[a]>=box.corner_pos[a]+box.dims[a]/2;
      return hides(lateral) && hides(2);
    });
    if (!covered && distance<=5) aligned++;
    cost+=hit.score*(distance+Math.max(0,inset-5)*.4+(covered ? 35 : 0));
  }
  return {boxes,aligned,weak,weakIds,cost,heightError};
}

export function fitPhoto(source,observations,mirror=0,height=0) {
  const head=reflectHead(source,mirror);
  const selected=new Map(observations.map(hit=>[hit.id,hit]));
  if (!selected.size) throw new Error('Select at least one matched face.');
  const baseline=settlePrediction(head.boxes);
  let result=assess(baseline,selected,head,height);
  const baselineAligned=result.aligned;
  const improves = candidate => candidate.cost<result.cost && candidate.aligned>=result.aligned
    && candidate.weak<=result.weak && candidate.heightError<=Math.max(5,result.heightError);
  const fitted=assess(settlePrediction(head.boxes,selected),selected,head,height);
  if (improves(fitted)) result=fitted;
  if (result.aligned<selected.size && head.boxes.length<=100) {
    const adjusted=new Map();
    for (const box of baseline) {
      const hit=selected.get(box.id);
      if (!hit) continue;
      const axis=hit.side==='FRONT' || hit.side==='BACK' ? 1 : 0;
      const corner_pos=[...hit.corner_pos];
      if (box.dims[axis]===hit.dims[axis] && Math.abs(box.corner_pos[axis]-corner_pos[axis])<12) {
        corner_pos[axis]=box.corner_pos[axis];
      }
      adjusted.set(box.id,{...hit,corner_pos});
    }
    const anchored=assess(settlePrediction(baseline,adjusted),selected,head,height);
    if (improves(anchored)) result=anchored;
  }
  return {...result,baselineAligned,mirror,usedBaseline:result.boxes===baseline};
}
