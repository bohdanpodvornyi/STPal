// All dimensions are integral centimetres. A state consists of non-intersecting
// boxes already lowered onto the deck or onto the highest supporting surface.
const top = box => box.corner_pos[2] + box.dims[2];

function anchors(placed, axis, size, target, span) {
  const max = span - size;
  const values = new Set([0, max, Math.min(max, Math.max(0, target))]);
  // Regular columns often end at the opposite edge of the deck.
  for (let offset = size; offset <= max; offset += size) {
    values.add(offset);
    values.add(max-offset);
  }
  for (const other of placed) {
    const low = other.corner_pos[axis], high = low + other.dims[axis];
    if (low >= size) values.add(low - size);
    if (high <= max) values.add(high);
    if (low <= max) values.add(low);
    if (high >= size) values.add(high - size);
  }
  const ordered=[...values].sort((a,b) => Math.abs(a - target) - Math.abs(b - target));
  if (placed.length<90 || ordered.length<=16) return ordered;
  // Bound the search on large, fragmented loads while retaining remote deck edges.
  const preferred=ordered.slice(0,12);
  for (const value of [0,max,...ordered.filter(x=>gridDistance(x,size,span)===0)]) {
    if (!preferred.includes(value)) preferred.push(value);
  }
  return preferred.sort((a,b) => Math.abs(a - target) - Math.abs(b - target));
}

function surface(placed, x, y, w, d) {
  const right = x + w, back = y + d;
  let z = 0, area = 0, center = false;
  for (const other of placed) {
    const p = other.corner_pos, s = other.dims;
    if (p[0] >= right || p[1] >= back || p[0]+s[0] <= x || p[1]+s[1] <= y) continue;
    const level = p[2] + s[2];
    if (level < z) continue;
    if (level > z) {
      z = level;
      area = 0;
      center = false;
    }
    const a = Math.max(x,p[0]), b = Math.max(y,p[1]);
    const c = Math.min(right,p[0]+s[0]), e = Math.min(back,p[1]+s[1]);
    area += (c - a) * (e - b);
    if (a <= x+w/2 && x+w/2 <= c && b <= y+d/2 && y+d/2 <= e) center = true;
  }
  return {z, support:z ? area / (w*d) : 1, center:!z || center};
}

export function supportReport(boxes) {
  let weak = 0, lowest = 1;
  const weakIds = [];
  const placed = [];
  for (const box of [...boxes].sort((a,b) => a.corner_pos[2] - b.corner_pos[2])) {
    const [x,y,z] = box.corner_pos;
    const base = surface(placed,x,y,box.dims[0],box.dims[1]);
    const ratio = z === base.z ? base.support : 0;
    lowest = Math.min(lowest, ratio);
    if (!base.center || ratio < .65) {
      weak++;
      weakIds.push(box.id);
    }
    placed.push(box);
  }
  return {weak, lowest, weakIds};
}

function contacts(placed, x, y, z, w, d, h, deck) {
  let length = 0;
  if (x === 0 || x + w === deck[0]) length += .65 * d;
  if (y === 0 || y + d === deck[1]) length += .65 * w;
  for (const other of placed) {
    const p = other.corner_pos, s = other.dims;
    if (p[2] >= z+h || p[2]+s[2] <= z) continue;
    if (x+w === p[0] || p[0]+s[0] === x) {
      length += Math.max(0, Math.min(y+d,p[1]+s[1])-Math.max(y,p[1]));
    }
    if (y+d === p[1] || p[1]+s[1] === y) {
      length += Math.max(0, Math.min(x+w,p[0]+s[0])-Math.max(x,p[0]));
    }
  }
  return length / (w + d);
}

function placements(state, item, deck, ceiling, keep, grid) {
  const {box, target, weight} = item;
  const [tx,ty,tz] = target;
  const choices = [];
  function search(dims, rotationCost) {
    const [w,d,h] = dims;
    const xs = anchors(state.boxes,0,w,tx,deck[0]);
    const ys = anchors(state.boxes,1,d,ty,deck[1]);
    for (const x of xs) {
      for (const y of ys) {
        const shift = Math.hypot(x - tx, y - ty);
        const horizontal = shift * weight + rotationCost;
        if (choices.length === keep && horizontal - 8 > choices.at(-1).cost) break;
        const {z, support, center} = surface(state.boxes,x,y,w,d);
        const rise = Math.max(0,z-tz);
        const penalty = 17 * (1-support) + 155 * Math.max(0,.78-support)
          + (center ? 0 : 160) + (support < .65 ? 80 : 0);
        const excess = Math.max(0,z+h-ceiling);
        const base = horizontal + penalty + rise * 1.15 + Math.abs(z-tz) * (.54 + .25*weight)
          + .06*z + excess * 1.65;
        if (choices.length === keep && base - 8 > choices.at(-1).cost) continue;
        const residual = grid ? gridDistance(x,w,deck[0])+gridDistance(y,d,deck[1]) : 0;
        const cost = base + .95*residual - 4.8*contacts(state.boxes,x,y,z,w,d,h,deck);
        if (choices.length === keep && cost >= choices.at(-1).cost) continue;
        choices.push({box:{...box, dims, corner_pos:[x,y,z]}, cost});
        choices.sort((a,b) => a.cost - b.cost);
        if (choices.length > keep) choices.pop();
      }
    }
  }
  search(box.dims,0);
  const [w,d,h] = box.dims;
  if (!item.members && !item.observed && w !== d && d <= deck[0] && w <= deck[1] && choices[0].cost > 24) {
    search([d,w,h],22);
  }
  return choices;
}

function gridDistance(pos,size,extent) {
  const end=extent-size-pos;
  return Math.min(pos%size, size-pos%size, end%size, size-end%size);
}

function pack(items, deck, ceiling, breadth, grid=false) {
  let states = [{boxes:[], cost:0, height:0}];
  for (const item of items) {
    const next = [];
    for (const state of states) {
      for (const choice of placements(state,item,deck,ceiling,breadth === 1 ? 1 : 3,grid)) {
        const height = Math.max(state.height, top(choice.box));
        next.push({boxes:[...state.boxes,choice.box], height,
          cost:state.cost + choice.cost + .35*(height-state.height)});
      }
    }
    next.sort((a,b) => a.cost-b.cost);
    states = next.slice(0,breadth);
  }
  return states[0];
}

export function fitLayout(rawBoxes, deck, observations = new Map()) {
  if (!rawBoxes.length) return [];
  let volume = 0;
  const items = rawBoxes.map(raw => {
    const match = observations.get(raw.id);
    const dims = match?.dims ?? raw.dims;
    const box = {...raw, dims:[...dims]};
    volume += dims[0]*dims[1]*dims[2];
    const target=[...(match?.corner_pos ?? raw.corner_pos)];
    for (const axis of [0,1]) {
      const limit=deck[axis]-dims[axis];
      if (target[axis] <= 2 && target[axis] <= limit-target[axis]) target[axis]=0;
      else if (limit-target[axis]<=2) target[axis]=limit;
    }
    return {box, target,
      weight:match ? 1.5 + 2.5*match.score : 1, observed:Boolean(match)};
  });
  const ceiling = Math.max(volume / (deck[0]*deck[1]), ...items.map(item => item.target[2]+item.box.dims[2]));
  const byBase = (a,b) => a.target[2]-b.target[2] || b.weight-a.weight
    || a.box.dims[2]-b.box.dims[2] || a.box.id-b.box.id;
  items.sort(byBase);
  const breadth = rawBoxes.length > 100 ? 2 : 5;
  const targets = new Map(items.map(item=>[item.box.id,item]));
  let best = pack(items,deck,ceiling,breadth).boxes;
  let bestCost = quality(best,targets,ceiling);
  const consider = boxes => {
    const cost = quality(boxes,targets,ceiling);
    if (cost < bestCost) {
      best = boxes;
      bestCost = cost;
    }
  };
  if (items.length > 2 && bestCost>0) {
    // Layer boundaries from the model have jitter. Establish broad supports
    // first in each approximate layer, then compare against column placement.
    items.sort((a,b) => Math.round(a.target[2]/7) - Math.round(b.target[2]/7)
      || b.weight-a.weight || b.box.dims[0]*b.box.dims[1] - a.box.dims[0]*a.box.dims[1] || byBase(a,b));
    consider(pack(items,deck,ceiling,breadth,true).boxes);
    const columns = stackColumns(items);
    if (columns.length < items.length) {
      const layouts = [columns, [...columns].sort((a,b) =>
        Math.floor(a.target[2]/12)-Math.floor(b.target[2]/12)
        || b.weight-a.weight || b.box.dims[2]-a.box.dims[2])];
      for (const [index,order] of layouts.entries()) {
        const blocks = pack(order,deck,ceiling,breadth,index===1);
        const expanded = [];
        for (let i=0;i<order.length;i++) {
          const [x,y,z] = blocks.boxes[i].corner_pos;
          let level = z;
          for (const member of order[i].members) {
            expanded.push({...member.box, corner_pos:[x,y,level]});
            level += member.box.dims[2];
          }
        }
        consider(expanded);
      }
    }
    // Repair a badly supported stack by placing its base earlier. All boxes
    // above it are settled again, so a repair cannot leave a floating column.
    const weak = new Set(supportReport(best).weakIds);
    if (weak.size) {
      const promoted = item => Math.max(0, item.target[2] - (weak.has(item.box.id) ? item.box.dims[2] : 0));
      items.sort((a,b)=>promoted(a)-promoted(b) || Number(weak.has(b.box.id))-Number(weak.has(a.box.id)) || byBase(a,b));
      consider(pack(items,deck,ceiling,Math.min(3,breadth)).boxes);
    }
  }
  const byId = new Map(best.map(box => [box.id,box]));
  return rawBoxes.map(raw => byId.get(raw.id));
}

// Merge only consecutive, similarly predicted footprints. Compare the resulting
// layout with individual placement so an accidental stack can be rejected.
function stackColumns(items) {
  const columns = [];
  for (const item of [...items].sort((a,b) => a.target[2]-b.target[2])) {
    const [x,y,z] = item.target;
    const [w,d,h] = item.box.dims;
    let selected, nearest = Infinity;
    for (const column of columns) {
      const [a,b,c] = column.box.dims;
      if (a !== w || b !== d) continue;
      const [cx,cy,cz] = column.target;
      const dz = Math.abs(z-cz-c);
      const delta = Math.hypot((cx-x)/w,(cy-y)/d);
      if (delta > .48 || dz > Math.max(9,.45*h)) continue;
      const score = delta + dz/h;
      if (score < nearest) {
        nearest = score;
        selected = column;
      }
    }
    if (!selected) {
      columns.push({...item, members:[item], box:{...item.box,dims:[w,d,h]}, target:[x,y,z]});
      continue;
    }
    selected.box.dims[2] += h;
    selected.members.push(item);
    for (const axis of [0,1]) {
      selected.target[axis] = Math.round(selected.members.reduce((s,m) => s+m.target[axis]*m.weight,0)
        / selected.members.reduce((s,m) => s+m.weight,0));
    }
    selected.weight = Math.max(selected.weight,item.weight);
  }
  return columns;
}

function quality(boxes, targets, ceiling) {
  const support = supportReport(boxes);
  let cost = 180*support.weak + 5*Math.max(0,Math.max(...boxes.map(top))-ceiling);
  for (const box of boxes) {
    const {target,weight,box:original} = targets.get(box.id);
    const [x,y,z] = box.corner_pos;
    cost += weight*Math.hypot(x-target[0],y-target[1],z-target[2]);
    cost += .8*Math.max(0,top(box)-ceiling);
    if (box.dims[0] !== original.dims[0]) cost += 20;
  }
  return cost;
}
