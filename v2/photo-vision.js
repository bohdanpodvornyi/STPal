// Camera-facing coordinates: u runs left to right, v from the load top to the deck.
const clamp = (v,lo,hi) => Math.min(hi,Math.max(lo,v));
function quantile(values, q) {
  const ordered = values.slice().sort((a,b) => a-b);
  return ordered[Math.floor((ordered.length-1)*q)];
}

// Fit the outer silhouette while ignoring a protruding box or a gap between feet.
function line(points) {
  let samples = points;
  let m = 0, c = 0;
  for (let pass = 0; pass < 3; pass++) {
    let a = 0, b = 0, aa = 0, ab = 0;
    for (const [x,y] of samples) {
      a += x;
      b += y;
      aa += x*x;
      ab += x*y;
    }
    const n = samples.length;
    m = (n*ab-a*b) / (n*aa-a*a || 1);
    c = (b-m*a)/n;
    const residual = samples.map(([x,y]) => Math.abs(m*x+c-y));
    const limit = Math.max(2,quantile(residual,.72));
    samples = samples.filter((_,i) => residual[i] <= limit);
  }
  return x => m*x+c;
}

export function estimateWalls({width, height, data}) {
  const step = Math.max(1,Math.round(Math.max(width,height)/500));
  const w = Math.ceil(width/step), h = Math.ceil(height/step);
  const mask = new Uint8Array(w*h);
  const levels = [];
  for (let y=0;y<h;y++) for (let x=0;x<w;x++) {
    const p = 4*(y*step*width+x*step);
    const r = data[p], g = data[p+1], b = data[p+2];
    if (r-b > 13 && r >= g-6 && g >= b-6 && r > 48 && r < 254) {
      mask[y*w+x] = 1;
      levels.push(g);
    }
  }
  const fallback = [[[.1*width,.08*height],[.9*width,.08*height],
    [.9*width,.9*height],[.1*width,.9*height]]];
  if (levels.length < .035*w*h) return fallback;
  const cutoff = quantile(levels,.5)*.57;
  // Keep the main connected cardboard region. Ignore the darker wooden base.
  const queue = new Int32Array(mask.length);
  let largest = [];
  for (let i=0;i<mask.length;i++) {
    if (data[4*(Math.floor(i/w)*step*width+(i%w)*step)+1] < cutoff) mask[i] = 0;
  }
  // A dark seam often breaks a wall into separate connected components.
  // Bridge short enclosed gaps only in the silhouette mask. The full-resolution
  // seam pixels remain available for detecting individual faces below.
  const gap = Math.max(3,Math.round(.016*Math.max(w,h)));
  function closeSeams(count,length,across,along,limit) {
    for (let row=0;row<count;row++) {
      let last=-limit-2;
      for (let col=0;col<length;col++) {
        const i=row*across+col*along;
        if (!mask[i]) continue;
        if (col-last<=limit+1) {
          for (let k=1;k<col-last;k++) mask[i-k*along]=1;
        }
        last=col;
      }
    }
  }
  function findLargest() {
    const remaining = mask.slice();
    for (let start=0; start<remaining.length; start++) {
      if (!remaining[start]) continue;
      let end = 1;
      queue[0] = start;
      remaining[start] = 0;
      for (let k=0;k<end;k++) {
        const i = queue[k], x = i%w;
        for (const j of [i-w,i+w,x ? i-1 : -1,x+1<w ? i+1 : -1]) {
          if (!remaining[j]) continue;
          remaining[j] = 0;
          queue[end++] = j;
        }
      }
      if (end > largest.length) largest = queue.slice(0,end);
    }
  }
  const area=mask.reduce((sum,v)=>sum+v,0);
  findLargest();
  if (largest.length < area*.82) {
    closeSeams(h,w,w,1,gap);
    closeSeams(w,h,1,w,gap);
    findLargest();
  }
  if (largest.length < area*.82) {
    // Adjacent stacks can have a few centimetres of lateral clearance.
    closeSeams(h,w,w,1,Math.max(gap,Math.ceil(w*.045)));
    findLargest();
  }
  if (largest.length < .025*w*h) return fallback;
  const upper = new Array(w).fill(h), lower = new Array(w).fill(-1);
  const left = new Array(h).fill(w), right = new Array(h).fill(-1);
  for (const i of largest) {
    const x = i%w, y = Math.floor(i/w);
    upper[x] = Math.min(upper[x],y);
    lower[x] = Math.max(lower[x],y);
    left[y] = Math.min(left[y],x);
    right[y] = Math.max(right[y],x);
  }
  const xs = lower.map((_,x)=>x).filter(x=>lower[x]-upper[x] > .1*h);
  const ys = right.map((_,y)=>y).filter(y=>right[y]-left[y] > .1*w);
  if (xs.length<18 || ys.length<18) return fallback;
  // A short tower beside a tall one can make both the top and the outer
  // silhouette look slanted. Use robust bounds when the deck is level and
  // both extreme verticals recur for a substantial part of the load.
  const x0=quantile(ys.map(y=>left[y]),.04), x1=quantile(ys.map(y=>right[y]),.96);
  const y0=quantile(xs.map(x=>upper[x]),.04), y1=quantile(xs.map(x=>lower[x]),.90);
  const eps=Math.max(1,(x1-x0)*.009);
  if (xs.filter(x=>Math.abs(lower[x]-y1)<=eps).length>.65*xs.length &&
      ys.filter(y=>Math.abs(left[y]-x0)<=eps).length>.24*ys.length &&
      ys.filter(y=>Math.abs(right[y]-x1)<=eps).length>.24*ys.length) {
    return [[[x0,y0],[x1,y0],[x1,y1],[x0,y1]].map(([x,y])=>[x*step,y*step])];
  }
  const middle = ys.slice(Math.floor(.18*ys.length),Math.floor(.82*ys.length));
  const l = line(middle.map(y=>[y,left[y]])), r = line(middle.map(y=>[y,right[y]]));
  const midY = middle[Math.floor(middle.length/2)];
  const full = xs.filter(x=>x>=l(midY) && x<=r(midY));
  if (full.length < 18) return fallback;
  const fit = (range,edge) => line(range.map(x=>[x,edge[x]]));
  const span = full.length;
  const a = full[0], b = full.at(-1);
  const edgeL = fit(full.slice(0,Math.floor(span*.27)),lower);
  const edgeR = fit(full.slice(Math.ceil(span*.73)),lower);
  const difference = (edgeL(b)-edgeL(a))-(edgeR(b)-edgeR(a));
  const pivot = a + (b-a)*(edgeR(a)-edgeL(a))/(difference || 1);
  const split = difference > .12*span && pivot>a+.16*span && pivot<b-.16*span;
  const corner = (boundary,edge) => {
    let x = boundary(midY);
    for (let i=0;i<4;i++) x = boundary(edge(x));
    return [clamp(x*step,0,width-1),clamp(edge(x)*step,0,height-1)];
  };
  function wall(range,first,last) {
    const deck = fit(range,lower);
    let roof = fit(range,upper);
    // In a straight-on view, columns of different heights make the silhouette
    // stepped. Fitting a sloped line through those steps skews every row.
    if (!split && Math.abs(deck(a)-deck(b)) < .018*span &&
        Math.abs(l(ys[0])-l(ys.at(-1)))+Math.abs(r(ys[0])-r(ys.at(-1)))<.04*span) {
      const highest=quantile(range.map(x=>upper[x]-deck(x)),.06);
      roof = x => deck(x)+highest;
    }
    return [corner(first,roof),corner(last,roof),corner(last,deck),corner(first,deck)];
  }
  if (!split) return [wall(full,l,r)];
  const join = () => pivot;
  return [wall(full.filter(x=>x<pivot),l,join),wall(full.filter(x=>x>=pivot),join,r)];
}

export function projection(quad) {
  const [[x0,y0],[x1,y1],[x2,y2],[x3,y3]] = quad;
  for (let i=0;i<4;i++) {
    const a=quad[i], b=quad[(i+1)%4], c=quad[(i+2)%4];
    if ((b[0]-a[0])*(c[1]-b[1])-(b[1]-a[1])*(c[0]-b[0]) < 100) {
      throw new Error('Adjust the four corners to outline a single wall in clockwise order.');
    }
  }
  const ax=x1-x2, bx=x3-x2, cx=x0-x1+x2-x3;
  const ay=y1-y2, by=y3-y2, cy=y0-y1+y2-y3;
  const det=ax*by-bx*ay;
  const g=(cx*by-bx*cy)/det, h=(ax*cy-cx*ay)/det;
  const a=x1-x0+g*x1, b=x3-x0+h*x3;
  const d=y1-y0+g*y1, e=y3-y0+h*y3;
  return (u,v) => {
    const divisor=1+g*u+h*v;
    return [(a*u+b*v+x0)/divisor,(d*u+e*v+y0)/divisor];
  };
}

// A warped image with oriented, locally averaged gradients. Both sides of a
// thin dark seam contribute, even on adjacent cartons with identical colors.
export function wallEdges(image,quad,estimatedHeight) {
  const warp = projection(quad);
  const width = 300, height = clamp(Math.round(estimatedHeight*3),150,1100);
  const lum = new Float32Array(width*height);
  const paper = new Uint8Array(lum.length);
  let warm = 0;
  const {data} = image;
  for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
    const [u,v] = warp((x+.5)/width,(y+.5)/height);
    const i = 4*(clamp(Math.round(v),0,image.height-1)*image.width+clamp(Math.round(u),0,image.width-1));
    lum[y*width+x] = .30*data[i]+.59*data[i+1]+.11*data[i+2];
    if (data[i]-data[i+2] > 12) warm++;
    else if (data[i+2]>data[i]+14 || lum[y*width+x]>175) paper[y*width+x]=1;
  }
  function oriented(vertical) {
    const size = vertical ? width : height, length = vertical ? height : width;
    const stride = vertical ? 1 : width, along = vertical ? width : 1;
    const scores = new Float32Array(size*(length+1));
    const totals = new Float32Array(size);
    for (let x=2;x<size-2;x++) {
      const offset=x*(length+1);
      let total=0;
      for (let y=0;y<length;y++) {
        const i=x*stride+y*along;
        const diff = Math.max(Math.abs(lum[i-stride]-lum[i+stride]),
          Math.abs(lum[i-2*stride]-lum[i+2*stride]), Math.abs(lum[i]-.5*(lum[i-2*stride]+lum[i+2*stride])));
        const printed = warm>.46*lum.length && (paper[i] || paper[i-2*stride] || paper[i+2*stride]);
        total += clamp((diff-2)/12,0,1) * (printed ? .12 : 1);
        scores[offset+y+1] = total;
      }
      totals[x]=total/length;
    }
    const peaks = [0,size];
    for (let i=2;i<size-2;i++) {
      if (totals[i] < .035 || totals[i] < totals[i-1] || totals[i] <= totals[i+1]) continue;
      peaks.push(i);
    }
    peaks.sort((a,b)=>(totals[b]??0)-(totals[a]??0));
    const lines = [0,size];
    for (const i of peaks) {
      if (lines.length >= Math.min(46,Math.ceil(size/15))) break;
      if (lines.every(x=>Math.abs(i-x)>5)) lines.push(i);
    }
    function strength(at,lo,hi) {
      if (!at || at===size) return .68;
      const start = lo+2, end = hi-2;
      if (end<=start) return 0;
      let best=0;
      for (let i=Math.max(2,at-2);i<=Math.min(size-3,at+2);i++) {
        const offset=i*(length+1);
        best=Math.max(best,(scores[offset+end]-scores[offset+start])/(end-start));
      }
      return best;
    }
    return {size,lines:lines.sort((a,b)=>a-b),strength};
  }
  return {x:oriented(true),y:oriented(false)};
}

function sharedArea(a,b) {
  const dx = Math.min(a.right,b.right)-Math.max(a.left,b.left);
  const dy = Math.min(a.bottom,b.bottom)-Math.max(a.top,b.top);
  return Math.max(0,dx)*Math.max(0,dy);
}

// Measure each supported rectangle once, then reuse it for different height
// estimates and both possible pallet widths.
export function contours(edges) {
  const regions = [];
  const {x,y} = edges;
  for (const l of x.lines) for (const r of x.lines) {
    if (r-l < x.size*.065) continue;
    const rows = y.lines.map(v=>({v, value:y.strength(v,l,r)})).filter(p=>p.value >= .14);
    for (let a=0;a<rows.length;a++) for (let b=a+1;b<rows.length;b++) {
      const t=rows[a].v, bottom=rows[b].v;
      if (bottom-t < 18 || rows[a].value+rows[b].value < .49) continue;
      if (l===0 && t===0 && r===x.size && bottom===y.size) continue;
      const left = x.strength(l,t,bottom), right = x.strength(r,t,bottom);
      const weakest = Math.min(rows[a].value,rows[b].value,left,right);
      if (weakest<.14 || left+right<.49) continue;
      const evidence = (rows[a].value+rows[b].value+left+right+weakest)*.2;
      if (evidence < .34) continue;
      let inside=0;
      for (let k=a+1;k<b;k++) {
        if (rows[k].v>t+8 && rows[k].v<bottom-8) inside=Math.max(inside,rows[k].value);
      }
      for (const i of x.lines) if (i>l+8 && i<r-8) {
        inside=Math.max(inside,x.strength(i,t,bottom));
      }
      if (inside>.8 && inside>weakest+.38) continue;
      const score=evidence-Math.max(0,inside-.50)*.68;
      if (score<.34) continue;
      const area=(r-l)*(bottom-t)/(x.size*y.size);
      regions.push({left:l/x.size,right:r/x.size,top:t/y.size,bottom:bottom/y.size,score,area});
    }
  }
  return regions.sort((a,b)=>b.score-a.score).slice(0,8000);
}

export function detectFaces(regions,width,height,shapes) {
  const candidates = [];
  for (const rect of regions) {
    const w=width*(rect.right-rect.left), h=height*(rect.bottom-rect.top);
    const options=[];
    let best=Infinity;
    for (const shape of shapes) {
      const dw=Math.abs(w-shape.w), dh=Math.abs(h-shape.h);
      if (dw>Math.max(2.2,.095*shape.w) || dh>Math.max(2.2,.095*shape.h)) continue;
      const error=dw/shape.w+dh/shape.h;
      best=Math.min(best,error);
      options.push({...shape,error});
    }
    const score=rect.score-.85*best;
    if (score>=.32) candidates.push({...rect,score,options});
  }
  candidates.sort((a,b)=>b.score-a.score);
  const accepted=[];
  for (const rect of candidates) {
    if (accepted.some(a=>sharedArea(a,rect)>.16*Math.min(a.area,rect.area))) continue;
    accepted.push(rect);
  }
  return accepted;
}
