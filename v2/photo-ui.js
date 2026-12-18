import {estimateWalls, projection} from './photo-vision.js?v=24';
import {loadHeight} from './photo-match.js?v=24';

const el = id => document.getElementById(id);
const input = el('photo-input');
const dialog = el('photo-dialog');
const canvas = el('photo-canvas');
const side = el('photo-side');
const height = el('photo-height');
const wall = el('photo-wall');
const status = el('photo-status');
const apply = el('photo-apply');
const retry = el('photo-analyse');
const clamp = (v,limit) => Math.max(0,Math.min(limit-1,v));

// Replacing a job also stops CPU work on an obsolete log or calibration.
export function fitJob() {
  let worker;
  function cancel() {
    worker?.terminate();
    worker=null;
  }
  function run(request,done,fail) {
    cancel();
    try {
      const current = new Worker(new URL('./reconstruct-fit-worker.js?v=24',import.meta.url),{type:'module'});
      worker=current;
      current.onmessage=({data})=>{
        if (worker!==current) return;
        cancel();
        if (data.error) fail(data.error);
        else done(data.result);
      };
      current.onerror=event=>{
        if (worker!==current) return;
        cancel();
        fail(event.message || 'The layout worker could not start.');
      };
      current.postMessage(request);
    } catch (error) {
      cancel();
      fail(error.message);
    }
  }
  return {run,cancel};
}

export function photoPanel(getHeads,accept) {
  const job=fitJob();
  let source, pixels, heads, quads, active=0, match=null, dragging=null, revision=0;
  const excluded=new Set();
  const chosen=()=>match?.hits.filter(hit=>!excluded.has(hit.id)) ?? [];

  function close() {
    revision++;
    job.cancel();
    if (dialog.open) dialog.close();
    source=pixels=heads=quads=match=dragging=null;
    input.value='';
    canvas.width=canvas.height=1;
  }
  function feedback(message,error=false) {
    status.textContent=message;
    status.classList.toggle('reconstruct-error',error);
  }
  function refresh() {
    const count=chosen().length;
    const rank=heads.findIndex(h=>h.headIndex===match.headIndex)+1;
    feedback(match.side+' · '+match.height+' cm · Hypothesis '+rank+' · '+count+' of '+match.faceCount
      +' detected faces selected.'+(count<3 ? ' Limited visual evidence. Check the outlines.' : ''));
    apply.disabled=!count;
  }
  function polygon(ctx,points) {
    ctx.beginPath();
    for (const [x,y] of points) ctx.lineTo(x,y);
    ctx.closePath();
  }
  function draw() {
    const ctx=canvas.getContext('2d');
    ctx.drawImage(source,0,0);
    const unit=canvas.width/Math.max(1,canvas.getBoundingClientRect().width);
    ctx.lineJoin='round';
    if (match) {
      for (const hit of match.hits) {
        const map=projection(quads[hit.wall]);
        const {left,right,top,bottom}=hit.rect;
        const enabled=!excluded.has(hit.id);
        polygon(ctx,[map(left,top),map(right,top),map(right,bottom),map(left,bottom)]);
        ctx.fillStyle=enabled ? '#00c98b29' : '#162a465c';
        ctx.strokeStyle=enabled ? '#49ffbb' : '#f1f5f9';
        ctx.lineWidth=1.5*unit;
        ctx.fill();
        ctx.stroke();
        const [x,y]=map((left+right)/2,(top+bottom)/2);
        const text='#'+hit.id;
        ctx.font='bold '+Math.round(11*unit)+'px Arial';
        ctx.textAlign='center';
        ctx.textBaseline='middle';
        const w=ctx.measureText(text).width+8*unit;
        if (w<canvas.width*(right-left)*.9) {
          ctx.fillStyle=enabled ? '#09483ce0' : '#334155d0';
          ctx.fillRect(x-w/2,y-8*unit,w,16*unit);
          ctx.fillStyle='#fff';
          ctx.fillText(text,x,y);
        }
      }
    }
    for (const quad of visibleWalls()) {
      polygon(ctx,quad);
      ctx.strokeStyle='#087abf';
      ctx.lineWidth=2.2*unit;
      ctx.stroke();
      for (const [x,y] of quad) {
        ctx.beginPath();
        ctx.arc(x,y,6*unit,0,2*Math.PI);
        ctx.fillStyle='#007fc6';
        ctx.fill();
        ctx.strokeStyle='white';
        ctx.lineWidth=2*unit;
        ctx.stroke();
      }
    }
  }
  function visibleWalls() {
    return wall.value==='auto' ? quads : [quads[active]];
  }
  function invalidate() {
    job.cancel();
    match=null;
    excluded.clear();
    apply.disabled=true;
    retry.disabled=false;
    feedback('Adjust the wall and analyse the photo again.');
    draw();
  }
  function failure(message) {
    retry.disabled=false;
    apply.disabled=!chosen().length;
    feedback(message,true);
  }
  function analyse() {
    if (!pixels) return;
    invalidate();
    if (!height.checkValidity()) return failure('Enter the height above the deck in centimetres, or leave it blank.');
    const useAll=wall.value==='auto';
    if (!useAll) active=Number(wall.value);
    draw();
    feedback('Finding visible faces and comparing scan hypotheses…');
    retry.disabled=true;
    job.run({task:'detect',image:pixels,heads,side:side.value,height:Number(height.value),
      quads:useAll ? quads : [quads[active]]},result=>{
      match=result;
      if (useAll) active=result.wall;
      else for (const hit of result.hits) hit.wall=active;
      if (result.wallCount===1) wall.value=String(active);
      retry.disabled=false;
      refresh();
      draw();
    },failure);
  }
  el('photo-open').addEventListener('click',()=>input.click());
  input.addEventListener('change',async()=>{
    const file=input.files[0];
    if (!file || !getHeads()) return;
    const token=++revision;
    const message=el('photo-error');
    message.hidden=true;
    let bitmap;
    try {
      bitmap=await createImageBitmap(file,{imageOrientation:'from-image'});
      if (token!==revision) return;
      if (Math.min(bitmap.width,bitmap.height)<100) throw new Error('Choose a larger photo with the pallet in view.');
      const scale=Math.min(1,1400/Math.max(bitmap.width,bitmap.height));
      source=document.createElement('canvas');
      canvas.width=source.width=Math.round(bitmap.width*scale);
      canvas.height=source.height=Math.round(bitmap.height*scale);
      const ctx=source.getContext('2d');
      ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
      pixels=ctx.getImageData(0,0,canvas.width,canvas.height);
      heads=getHeads();
      quads=estimateWalls(pixels);
      active=0;
      wall.replaceChildren(new Option(quads.length>1 ? 'Both walls · auto' : 'Automatic','auto'), ...quads.map((_,i)=>
        new Option(quads.length===1 ? 'Selected wall' : (i===0 ? 'Left in photo' : 'Right in photo'),String(i))));
      side.value='auto';
      height.value='';
      height.placeholder='Auto · about '+loadHeight(heads)+' cm';
      dialog.showModal();
      analyse();
    } catch (error) {
      if (token!==revision) return;
      close();
      message.textContent='Unable to open this photo. '+error.message;
      message.hidden=false;
    } finally {
      bitmap?.close();
      input.value='';
    }
  });
  function point(event) {
    const bounds=canvas.getBoundingClientRect();
    return [clamp((event.clientX-bounds.left)*canvas.width/bounds.width,canvas.width),
      clamp((event.clientY-bounds.top)*canvas.height/bounds.height,canvas.height)];
  }
  canvas.addEventListener('pointerdown',event=>{
    if (event.button!==0 || !pixels || dragging) return;
    const [x,y]=point(event);
    const radius=18*canvas.width/canvas.getBoundingClientRect().width;
    const handles=[];
    for (const quad of visibleWalls()) {
      const index=quad.findIndex(([u,v])=>Math.hypot(u-x,v-y)<radius);
      if (index>=0) handles.push({quad,index});
    }
    if (handles.length) {
      canvas.setPointerCapture(event.pointerId);
      dragging={handles,pointer:event.pointerId};
      invalidate();
      return;
    }
    if (!match || retry.disabled) return;
    const ctx=canvas.getContext('2d');
    for (const {rect,id,wall} of match.hits) {
      const map=projection(quads[wall]);
      const {left,right,top,bottom}=rect;
      polygon(ctx,[map(left,top),map(right,top),map(right,bottom),map(left,bottom)]);
      if (!ctx.isPointInPath(x,y)) continue;
      if (excluded.has(id)) excluded.delete(id);
      else excluded.add(id);
      refresh();
      draw();
      break;
    }
  });
  canvas.addEventListener('pointermove',event=>{
    if (dragging?.pointer!==event.pointerId) return;
    for (const {quad,index} of dragging.handles) quad[index]=point(event);
    draw();
  });
  canvas.addEventListener('lostpointercapture',()=>{ dragging=null; });
  wall.addEventListener('change',()=>{
    if (wall.value!=='auto') active=Number(wall.value);
    analyse();
  });
  height.addEventListener('input',invalidate);
  side.addEventListener('change',analyse);
  retry.addEventListener('click',analyse);
  apply.addEventListener('click',()=>{
    const hits=chosen();
    if (!hits.length) return;
    const head=heads.find(h=>h.headIndex===match.headIndex);
    apply.disabled=retry.disabled=true;
    feedback('Fitting boxes and checking support…');
    job.run({task:'photo',head,hits,mirror:match.mirror,height:Number(height.value)},result=>{
      accept(head,{...result,side:match.side,total:hits.length});
      close();
    },failure);
  });
  el('photo-cancel').addEventListener('click',close);
  dialog.addEventListener('cancel',event=>{
    event.preventDefault();
    close();
  });
  return {close};
}
