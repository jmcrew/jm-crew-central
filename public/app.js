/* JM Crew Central — frontend (vanilla JS, sin CDNs) */
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const API = '';
let token = localStorage.getItem('jmcc_token') || '';
let role = localStorage.getItem('jmcc_role') || ''; // 'admin' | 'employee'
let me = null;              // employee object when logged in as employee
let employees = [];
let credEmp = null;        // employee being edited in credential editor
let credPhotoKey = null;   // uploaded credential photo key
let credPhotoDataUrl = null;

const INC_LABELS = {falta:'Falta', retardo:'Retardo', horas_extra:'Horas extra', vacaciones:'Vacaciones', incapacidad:'Incapacidad', permiso:'Permiso'};
const INC_STATUS = {pendiente:'Pendiente', aprobada:'Aprobada', rechazada:'Rechazada'};

/* Tiendas conocidas (del archivo Cluster tiendas de Jan): la cadena se elige primero y la tienda se escribe o se elige de la lista; si no aparece, se puede escribir. */
const STORES = {"Office Depot": ["Acapulco Diamante", "Aguascalientes", "Alfredo del Mazo", "Altabrisa", "Américas", "Barragán", "Blvd. Norte Puebla", "Calzada Independencia", "Campanario", "Campeche", "Cancún", "Cd. Victoria", "Celaya", "Celaya II", "Chetumal", "Chihuahua", "Ciudad Juárez", "Coacalco", "Coatzacoalcos", "Colima", "Cordilleras", "Cuautitlán Izcalli", "Cuautla", "Del Valle", "Ensenada", "Garza Sada", "Gran Terraza Coapa", "Gustavo Baz", "Héroes", "Irapuato", "Jinetes", "La Viga", "Leon", "Lindavista", "Los Cabos", "López Mateos", "Manzanillo", "Metepec", "Mexicali", "Miramontes", "Miyana", "Morelia", "Morelia II", "MultiPlaza Aragon", "Mérida", "Nuevo Laredo", "Oaxaca I", "Oaxaca II", "Oaxaca III", "Pachuca", "Pachuca II", "Palomar", "Parque Delta", "Patria", "Playa del Carmen", "Poza Rica", "Puebla", "Puebla Zona Dorada", "Puerto Vallarta", "Querétaro", "Reynosa", "Saltillo", "San Juan De Aragon", "San Juan del Río", "San Luis Potosi Sendero", "San Luis Potosí", "Santa Fe", "Santa Mónica", "Satélite", "Tampico", "Tapachula", "Tepic", "Texcoco", "Tlaxcala", "Toluca", "Torreón", "Tulancingo", "Tuxtla Gutierrez", "Tuxtla II", "Uruapan", "Vasconcelos", "Veracruz", "Villahermosa", "Villahermosa  II", "Vía Rapida", "Zacatecas", "Zaragoza (Neza)", "Zavaleta"], "Sam's Club": ["Libramiento Reynosa", "Mirasur", "Santa Fe"]};


/* ---------- helpers ---------- */
function todayStr(d){ d = d || new Date(); const p=n=>String(n).padStart(2,'0'); return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate()); }
function fmtDate(s){ if(!s) return '—'; const p=s.split('-'); return p.length===3 ? p[2]+'/'+p[1]+'/'+p[0] : s; }
function esc(s){ return String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c])); }
function showErr(msg){ const b=$('#banner'); b.textContent=msg; b.classList.remove('hidden'); $('#okBanner').classList.add('hidden'); window.scrollTo({top:0,behavior:'smooth'}); }
function showOk(msg){ const b=$('#okBanner'); b.textContent=msg; b.classList.remove('hidden'); $('#banner').classList.add('hidden'); }
function clearBanners(){ $('#banner').classList.add('hidden'); $('#okBanner').classList.add('hidden'); }
function quincena(){ const n=new Date(); const y=n.getFullYear(), m=n.getMonth();
  if(n.getDate()<=15) return {start:new Date(y,m,1), end:new Date(y,m,15), label:'1ra quincena '+mesNombre(m)+' '+y};
  const last=new Date(y,m+1,0); return {start:new Date(y,m,16), end:last, label:'2da quincena '+mesNombre(m)+' '+y}; }
function mesNombre(m){ return ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'][m]; }

async function api(path, opts){
  opts = opts || {};
  opts.headers = Object.assign({'Content-Type':'application/json'}, opts.headers||{});
  if(token) opts.headers['Authorization']='Bearer '+token;
  let res;
  try{ res = await fetch(API+path, opts); }
  catch(e){ throw new Error('No se pudo conectar con el servidor. Revisa tu conexión e inténtalo de nuevo.'); }
  if(res.status===401){ logout(true); throw new Error('Tu sesión expiró. Vuelve a entrar.'); }
  let data = null;
  try{ data = await res.json(); }catch(e){ /* no JSON (p.ej. descarga) */ }
  if(!res.ok){ throw new Error((data && (data.error||data.message)) || ('Error del servidor ('+res.status+')')); }
  return data;
}
async function downloadBlob(path, filename){
  const res = await fetch(API+path, {headers: token?{'Authorization':'Bearer '+token}:{}});
  if(res.status===401){ logout(true); throw new Error('Tu sesión expiró. Vuelve a entrar.'); }
  if(!res.ok){ let d=null; try{d=await res.json();}catch(e){} throw new Error((d&&(d.error||d.message))||('No se pudo generar el archivo ('+res.status+')')); }
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a'); a.href=url; a.download=filename; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url), 5000);
}

/* ---------- photos: HEIC check + downscale ---------- */
function isHeic(file){
  const name=(file.name||'').toLowerCase();
  return /(\.heic|\.heif)$/.test(name) || file.type==='image/heic' || file.type==='image/heif';
}
function fileToDataUrl(file){
  return new Promise((resolve,reject)=>{
    if(isHeic(file)){ alert('Esta foto es HEIC y no se puede subir así. Por favor súbela como captura de pantalla (abre la foto, toma una captura y sube la captura).'); reject(new Error('HEIC')); return; }
    const r=new FileReader();
    r.onload=()=>resolve(r.result); r.onerror=()=>reject(new Error('No se pudo leer la foto.'));
    r.readAsDataURL(file);
  });
}
function downscale(dataUrl){
  return new Promise(async (resolve,reject)=>{
    try{
      const {bitmap, width, height} = await orientedImage(dataUrl);
      const maxW=1920;
      const scale=Math.min(1, maxW/width);
      const w=Math.max(1, Math.round(width*scale));
      const h=Math.max(1, Math.round(height*scale));
      const c=document.createElement('canvas'); c.width=w; c.height=h;
      c.getContext('2d').drawImage(bitmap,0,0,w,h);
      resolve(c.toDataURL('image/jpeg',0.92));
    }catch(e){ reject(new Error('No se pudo procesar la foto. Intenta con otra imagen.')); }
  });
}
/* Carga la imagen respetando su orientación EXIF: sin esto una foto vertical
   salía girada o recortada al dibujarla en el canvas. createImageBitmap con
   imageOrientation:'from-image' hornea la orientación real en los píxeles
   antes de guardar. */
async function orientedImage(dataUrl){
  const img=new Image();
  await new Promise((res,rej)=>{ img.onload=res; img.onerror=()=>rej(new Error('No se pudo procesar la foto. Intenta con otra imagen.')); img.src=dataUrl; });
  let src=img;
  try{ if(window.createImageBitmap){ src=await createImageBitmap(img,{imageOrientation:'from-image'}); } }catch(e){ src=img; }
  return {bitmap:src, width:src.width||img.naturalWidth, height:src.height||img.naturalHeight};
}
/* Lee la fecha/hora real en que se tomó la foto (EXIF DateTimeOriginal, tag
   0x9003) de un JPEG. Devuelve "YYYY-MM-DDTHH:MM:SS" local o null si la foto
   no trae EXIF (p.ej. captura de pantalla). */
function exifDateTimeOriginal(dataUrl){
  try{
    const b64=(dataUrl.split(',')[1]||'');
    const bin=atob(b64);
    const bytes=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
    if(!(bytes[0]===0xFF && bytes[1]===0xD8)) return null; // no es JPEG
    const dv=new DataView(bytes.buffer);
    let off=2;
    while(off+4<bytes.length){
      if(bytes[off]!==0xFF){ off++; continue; }
      const marker=bytes[off+1];
      const segLen=(bytes[off+2]<<8)|bytes[off+3];
      if(segLen<2) break;
      if(marker===0xE1 && segLen>8 && bytes[off+4]===0x45 && bytes[off+5]===0x78 && bytes[off+6]===0x69 && bytes[off+7]===0x66){
        const tiff=off+10;
        const le=bytes[tiff]===0x49 && bytes[tiff+1]===0x49;
        const get16=p=>dv.getUint16(p,le), get32=p=>dv.getUint32(p,le);
        const readAscii=(p,n)=>{ let s=''; for(let i=0;i<n;i++){ const c=bytes[p+i]; if(!c) break; s+=String.fromCharCode(c); } return s; };
        const readIfd=ifdOff=>{
          const count=get16(tiff+ifdOff), entries={};
          for(let i=0;i<count;i++){
            const e=tiff+ifdOff+2+i*12;
            const tag=get16(e), type=get16(e+2), cnt=get32(e+4);
            const typeSize={1:1,2:1,3:2,4:4,5:8,7:1,9:4,10:8}[type]||1;
            const valOff=(cnt*typeSize<=4) ? e+8 : tiff+get32(e+8);
            entries[tag]={type,cnt,valOff};
          }
          return entries;
        };
        const ifd0=readIfd(get32(tiff+4));
        if(!ifd0[0x8769]) return null;
        const exif=readIfd(get32(ifd0[0x8769].valOff));
        if(!exif[0x9003]) return null;
        const raw=readAscii(exif[0x9003].valOff, exif[0x9003].cnt);
        const m=/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/.exec(raw);
        if(!m) return null;
        return m[1]+'-'+m[2]+'-'+m[3]+'T'+m[4]+':'+m[5]+':'+m[6];
      }
      off+=2+segLen;
    }
    return null;
  }catch(e){ return null; }
}
function localIso(d){
  const p=n=>String(n).padStart(2,'0');
  return d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+'T'+p(d.getHours())+':'+p(d.getMinutes())+':'+p(d.getSeconds());
}
function fmtPhotoDateTime(iso){
  if(!iso) return '';
  const m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(iso);
  return m ? m[3]+'/'+m[2]+'/'+m[1]+' '+m[4]+':'+m[5] : iso;
}
/* Marca de agua quemada en la foto: franja oscura al pie con texto blanco.
   Se dibuja DESPUÉS de corregir la orientación y ANTES de codificar a JPEG,
   así la marca queda dentro de la imagen que se guarda y que ve el cliente. */
function drawWatermark(ctx, w, h, lines){
  const bandH=Math.max(72, Math.round(h*0.075));
  const y0=h-bandH, pad=Math.round(w*0.03), maxW=w-pad*2;
  const fit=(text, startFs, bold)=>{
    let fs=startFs;
    ctx.font=(bold?'bold ':'')+fs+'px Arial, sans-serif';
    while(fs>14 && ctx.measureText(text).width>maxW){ fs-=2; ctx.font=(bold?'bold ':'')+fs+'px Arial, sans-serif'; }
    if(ctx.measureText(text).width>maxW){
      while(text.length>3 && ctx.measureText(text+'…').width>maxW) text=text.slice(0,-1);
      text=text+'…';
    }
    return {fs, text};
  };
  ctx.save();
  ctx.fillStyle='rgba(0,0,0,0.68)';
  ctx.fillRect(0, y0, w, bandH);
  ctx.textAlign='left'; ctx.textBaseline='middle';
  const l1=fit(lines[0], Math.max(22, Math.round(bandH*0.30)), true);
  ctx.fillStyle='#fff'; ctx.font='bold '+l1.fs+'px Arial, sans-serif';
  ctx.fillText(l1.text, pad, y0+bandH*0.30);
  const l2=fit(lines[1], l1.fs, false);
  ctx.fillStyle='#e5e7eb'; ctx.font=l2.fs+'px Arial, sans-serif';
  ctx.fillText(l2.text, pad, y0+bandH*0.72);
  ctx.restore();
}
/* Marquita de referencia para tickets/comprobantes (gastos y comprobación):
   SOLO una línea chiquita en la esquina inferior derecha, semitransparente y
   sin franja. Es referencia interna de JM Crew, no debe tapar ni distraer:
   la legibilidad del recibo manda. NO usar en fotos de asistencia: esas
   llevan la franja completa de drawWatermark. */
function drawTinyCornerWatermark(ctx, w, h, text){
  let fs=Math.max(10, Math.min(24, Math.round(Math.min(w,h)*0.020)));
  const pad=Math.max(6, Math.round(w*0.008));
  const maxW=w*0.62;
  ctx.save();
  ctx.font=fs+'px Arial, sans-serif';
  while(fs>9 && ctx.measureText(text).width>maxW){ fs-=1; ctx.font=fs+'px Arial, sans-serif'; }
  if(ctx.measureText(text).width>maxW){
    while(text.length>3 && ctx.measureText(text+'…').width>maxW) text=text.slice(0,-1);
    text=text+'…';
  }
  ctx.textAlign='right'; ctx.textBaseline='bottom';
  ctx.shadowColor='rgba(255,255,255,0.75)'; ctx.shadowBlur=3; ctx.shadowOffsetX=0; ctx.shadowOffsetY=0;
  ctx.fillStyle='rgba(30,30,30,0.48)';
  ctx.fillText(text, w-pad, h-pad);
  ctx.restore();
}
/* Foto de check-in/check-out (cámara o galería): HEIC rechazado, orientación
   EXIF corregida, marca de agua quemada y JPEG 0.92 máx 1920px.
   meta: {name, store, lat, lng, source}. Devuelve {dataUrl, photoTakenAt}
   donde photoTakenAt es el EXIF DateTimeOriginal si la foto lo trae, o la
   hora del dispositivo al elegirla. */
async function processCheckPhoto(file, meta){
  const raw=await fileToDataUrl(file);
  const takenAt=exifDateTimeOriginal(raw) || localIso(new Date());
  const {bitmap, width, height}=await orientedImage(raw);
  const maxW=1920;
  const scale=Math.min(1, maxW/width);
  const w=Math.max(1, Math.round(width*scale));
  const h=Math.max(1, Math.round(height*scale));
  const c=document.createElement('canvas'); c.width=w; c.height=h;
  const ctx=c.getContext('2d');
  ctx.drawImage(bitmap,0,0,w,h);
  drawWatermark(ctx, w, h, [
    meta.name+(meta.store?' · '+meta.store:''),
    fmtPhotoDateTime(takenAt)+' · GPS '+Number(meta.lat).toFixed(6)+', '+Number(meta.lng).toFixed(6)+' · '+(meta.source==='galeria'?'Foto de galería':'Foto en vivo')
  ]);
  return {dataUrl:c.toDataURL('image/jpeg',0.92), photoTakenAt:takenAt};
}
async function processPhotoFile(file){
  const raw=await fileToDataUrl(file);
  return await downscale(raw);
}
/* Lee marca y modelo de cámara (EXIF Make 0x010F / Model 0x0110 del IFD0) de
   un JPEG, junto con su DateTimeOriginal. Lo que la foto no traiga queda null
   (p.ej. capturas de pantalla o recibos descargados de una app). */
function exifCaptureMeta(dataUrl){
  const out={datetime:exifDateTimeOriginal(dataUrl), make:null, model:null};
  try{
    const b64=(dataUrl.split(',')[1]||'');
    const bin=atob(b64);
    const bytes=new Uint8Array(bin.length);
    for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
    if(!(bytes[0]===0xFF && bytes[1]===0xD8)) return out; // no es JPEG
    const dv=new DataView(bytes.buffer);
    let off=2;
    while(off+4<bytes.length){
      if(bytes[off]!==0xFF){ off++; continue; }
      const marker=bytes[off+1];
      const segLen=(bytes[off+2]<<8)|bytes[off+3];
      if(segLen<2) break;
      if(marker===0xE1 && segLen>8 && bytes[off+4]===0x45 && bytes[off+5]===0x78 && bytes[off+6]===0x69 && bytes[off+7]===0x66){
        const tiff=off+10;
        const le=bytes[tiff]===0x49 && bytes[tiff+1]===0x49;
        const get16=p=>dv.getUint16(p,le), get32=p=>dv.getUint32(p,le);
        const readAscii=(p,n)=>{ let s=''; for(let i=0;i<n;i++){ const c=bytes[p+i]; if(!c) break; s+=String.fromCharCode(c); } return s.trim()||null; };
        const ifd0=tiff+get32(tiff+4);
        const count=get16(ifd0);
        for(let i=0;i<count;i++){
          const e=ifd0+2+i*12;
          const tag=get16(e), cnt=get32(e+4);
          if(tag!==0x010F && tag!==0x0110) continue;
          const valOff=(cnt<=4) ? e+8 : tiff+get32(e+8); // ASCII: 1 byte por carácter
          const val=readAscii(valOff, cnt);
          if(tag===0x010F) out.make=val; else out.model=val;
        }
        return out;
      }
      off+=2+segLen;
    }
  }catch(e){ /* sin EXIF legible */ }
  return out;
}
/* Foto de comprobación/gasto: los metadatos de captura se leen del archivo
   ORIGINAL, antes de re-codificarlo (el canvas pierde el EXIF), y se mandan
   al servidor para el control antifraude: hash contra duplicados y marca
   "sin datos de captura" cuando la imagen no trae EXIF. La imagen guardada
   lleva solo la marquita diminuta de esquina (drawTinyCornerWatermark),
   nunca la franja de asistencia, para no tapar el contenido del recibo. */
async function processGastoPhoto(file){
  const raw=await fileToDataUrl(file);
  const cap=exifCaptureMeta(raw);
  /* Igual que downscale (orientación EXIF + máx 1920px + JPEG 0.92), pero con
     la marquita diminuta de esquina en vez de la franja de asistencia. */
  let dataUrl;
  try{
    const {bitmap, width, height}=await orientedImage(raw);
    const scale=Math.min(1, 1920/width);
    const w=Math.max(1, Math.round(width*scale));
    const h=Math.max(1, Math.round(height*scale));
    const c=document.createElement('canvas'); c.width=w; c.height=h;
    const ctx=c.getContext('2d');
    ctx.drawImage(bitmap,0,0,w,h);
    const quien=(typeof me!=='undefined' && me && me.name) ? me.name : '';
    drawTinyCornerWatermark(ctx, w, h, 'JM Crew'+(quien?' · '+quien:'')+' · '+fmtPhotoDateTime(localIso(new Date())));
    dataUrl=c.toDataURL('image/jpeg',0.92);
  }catch(e){ throw new Error('No se pudo procesar la foto. Intenta con otra imagen.'); }
  return { dataUrl, capture:{
    photo_source:'galeria',
    photo_taken_at:cap.datetime||null,
    exif_datetime:cap.datetime||null,
    exif_make:cap.make||null,
    exif_model:cap.model||null
  }};
}
/* Marca visible para comprobantes sin datos de captura (revisión manual). */
const sinExifBadge='<span class="badge alerta">⚠ Sin datos de captura — revisar</span>';
async function uploadPhoto(dataUrl, kind){
  const r=await api('/api/upload',{method:'POST', body:JSON.stringify({dataUrl, kind})});
  return r.key;
}
function getLocation(){
  return new Promise((resolve,reject)=>{
    if(!navigator.geolocation){ reject(new Error('Tu dispositivo no permite obtener la ubicación.')); return; }
    navigator.geolocation.getCurrentPosition(
      pos=>resolve({lat:pos.coords.latitude, lng:pos.coords.longitude}),
      err=>reject(new Error('No se pudo obtener tu ubicación. Activa la ubicación y permite el acceso para registrar tu asistencia.')),
      {enableHighAccuracy:true, timeout:15000, maximumAge:0});
  });
}

/* ---------- session / screens ---------- */
function showScreen(name){
  $('#loginScreen').classList.toggle('hidden', name!=='login');
  $('#adminPanel').classList.toggle('hidden', name!=='admin');
  $('#empPanel').classList.toggle('hidden', name!=='employee');
  $('#credEditor').classList.add('hidden');
  $('#gastosView').classList.add('hidden');
  $('#logoutBtn').classList.toggle('hidden', name==='login');
  clearBanners();
}
function logout(expired){
  token=''; role=''; me=null;
  localStorage.removeItem('jmcc_token'); localStorage.removeItem('jmcc_role');
  showScreen('login');
  if(expired) showErr('Tu sesión expiró. Vuelve a entrar.');
}
async function init(){
  try{
    const st=await api('/api/state');
    $('#adminSetupBox').classList.toggle('hidden', !!st.hasAdmin);
    $('#adminLoginBox').classList.toggle('hidden', !st.hasAdmin);
  }catch(e){ /* sin conexión: se muestra el login igual; el error aparecerá al intentar entrar */ }
  if(token && role==='admin'){ showScreen('admin'); loadAdminAll(); }
  else if(token && role==='employee'){ await loadEmployeeMe(); }
  else showScreen('login');
  $('#empTodayLine').textContent='Hoy es '+fmtDate(todayStr())+'.';
}

/* ---------- login ---------- */
function setMode(mode){
  $('#modeAdminBtn').classList.toggle('active', mode==='admin');
  $('#modeEmpBtn').classList.toggle('active', mode==='employee');
  $('#adminLogin').classList.toggle('hidden', mode!=='admin');
  $('#empLogin').classList.toggle('hidden', mode!=='employee');
  clearBanners();
}
$('#modeAdminBtn').addEventListener('click', ()=>setMode('admin'));
$('#modeEmpBtn').addEventListener('click', ()=>setMode('employee'));
$('#logoutBtn').addEventListener('click', ()=>logout(false));

$('#setupBtn').addEventListener('click', async ()=>{
  const p=$('#setupPass').value, p2=$('#setupPass2').value;
  if(p.length<6) return showErr('La contraseña debe tener al menos 6 caracteres.');
  if(p!==p2) return showErr('Las contraseñas no coinciden.');
  try{
    const r=await api('/api/admin/setup',{method:'POST', body:JSON.stringify({password:p})});
    token=r.token; role='admin';
    localStorage.setItem('jmcc_token', token); localStorage.setItem('jmcc_role', role);
    showScreen('admin'); showOk('Contraseña creada. Bienvenido, administrador.'); loadAdminAll();
  }catch(e){ showErr(e.message); }
});
$('#adminLoginBtn').addEventListener('click', async ()=>{
  const p=$('#adminPass').value;
  if(!p) return showErr('Escribe tu contraseña.');
  try{
    const r=await api('/api/admin/login',{method:'POST', body:JSON.stringify({password:p})});
    token=r.token; role='admin';
    localStorage.setItem('jmcc_token', token); localStorage.setItem('jmcc_role', role);
    $('#adminPass').value='';
    showScreen('admin'); loadAdminAll();
  }catch(e){ showErr(e.message); }
});
$('#adminPass').addEventListener('keydown', e=>{ if(e.key==='Enter') $('#adminLoginBtn').click(); });
$('#empLoginBtn').addEventListener('click', async ()=>{
  const code=$('#empCode').value.trim().toUpperCase();
  if(code.length!==8) return showErr('El código debe tener 8 caracteres.');
  try{
    const r=await api('/api/employee/login',{method:'POST', body:JSON.stringify({code})});
    token=r.token; role='employee'; me=r.employee;
    localStorage.setItem('jmcc_token', token); localStorage.setItem('jmcc_role', role);
    $('#empCode').value='';
    showScreen('employee'); renderEmployee();
  }catch(e){ showErr(e.message); }
});
$('#empCode').addEventListener('keydown', e=>{ if(e.key==='Enter') $('#empLoginBtn').click(); });

/* ---------- ADMIN: tabs ---------- */
$('#adminTabs').addEventListener('click', e=>{
  const b=e.target.closest('button[data-tab]'); if(!b) return;
  $$('#adminTabs button').forEach(x=>x.classList.toggle('active', x===b));
  $$('.tab-page').forEach(p=>p.classList.add('hidden'));
  $('#tab-'+b.dataset.tab).classList.remove('hidden');
  if(b.dataset.tab==='asistencia') loadAttendance();
  if(b.dataset.tab==='incidencias') loadAdminIncidences();
  if(b.dataset.tab==='concentrado') loadCuadroPreview();
  if(b.dataset.tab==='evidencia') loadAfluenciaAdmin();
  if(b.dataset.tab==='monitoreo') loadMonitoreoAdmin();
});

/* ---------- ADMIN: empleados ---------- */
async function loadEmployees(){
  try{
    const r=await api('/api/employees');
    employees=r.employees||[];
    renderEmployees();
    const sel=$('#attEmp'); const cur=sel.value;
    sel.innerHTML='<option value="">Todos los empleados</option>'+employees.map(e=>'<option value="'+e.id+'">'+esc(e.name)+' — '+esc(e.store||'')+'</option>').join('');
    sel.value=cur;
    const selA=$('#aflEmp'); const curA=selA.value;
    selA.innerHTML='<option value="">Todos los empleados</option>'+employees.map(e=>'<option value="'+e.id+'">'+esc(e.name)+' — '+esc(e.store||'')+'</option>').join('');
    selA.value=curA;
    const selM=$('#monEmp'); const curM=selM.value;
    selM.innerHTML='<option value="">Todos los promotores</option>'+employees.map(e=>'<option value="'+e.id+'">'+esc(e.name)+' — '+esc(e.store||'')+'</option>').join('');
    selM.value=curM;
    renderMonToggles();
  }catch(e){ showErr(e.message); }
}
function renderEmployees(){
  const box=$('#empList');
  if(!employees.length){ box.innerHTML='<div class="empty"><div class="big">👥</div><p>Aún no hay empleados.<br>Agrega el primer empleado con el formulario de arriba.</p></div>'; return; }
  box.innerHTML=employees.map(e=>{
    const cred = e.hasCredential ? ('Credencial: '+(e.credential_status==='activa'?'activa':'de baja')) : 'Sin credencial';
    return '<div class="emp"><div class="name">'+esc(e.name)+'</div>'
      +'<div class="muted">'+esc(e.position||'')+' &middot; '+esc(e.store||'')+'</div>'
      +'<div style="margin-top:6px"><span class="badge '+(e.status==='activo'?'activo':'baja')+'">'+(e.status==='activo'?'Activo':'De baja')+'</span> '
      +'<span class="badge '+(e.credential_status==='activa'?'activo':(e.hasCredential?'pendiente':'baja'))+'">'+esc(cred)+'</span></div>'
      +'<div style="margin-top:8px">Código de acceso: <span class="code">'+esc(e.code||'—')+'</span> '
      +'<button class="btn ghost small" type="button" data-copy-code="'+esc(e.code||'')+'">Copiar código</button></div>'
      +'<div class="btn-row">'
      +'<button class="btn small" type="button" data-edit="'+e.id+'">Editar</button>'
      +'<button class="btn small '+(e.status==='activo'?'red':'green')+'" type="button" data-status="'+e.id+'" data-cur="'+e.status+'">'+(e.status==='activo'?'Dar de baja':'Reingreso')+'</button>'
      +'<button class="btn small ghost" type="button" data-newcode="'+e.id+'">Nuevo código</button>'
      +'<button class="btn small ghost" type="button" data-comprobante="'+e.id+'">Comprobante</button>'
      +'<button class="btn small ghost" type="button" data-gastos="'+e.id+'">Ver gastos</button>'
      +'<button class="btn small teal" type="button" data-cred="'+e.id+'">Credencial</button>'
      +'<button class="btn small red" type="button" data-del-emp="'+e.id+'">Eliminar</button>'
      +'</div></div>';
  }).join('');
}
$('#empList').addEventListener('click', async e=>{
  const b=e.target.closest('button'); if(!b) return;
  if(b.dataset.copyCode){ try{ await navigator.clipboard.writeText(b.dataset.copyCode); showOk('Código copiado.'); }catch(_){ showErr('No se pudo copiar el código. Cópialo manualmente.'); } return; }
  const id=b.dataset.edit||b.dataset.status||b.dataset.newcode||b.dataset.comprobante||b.dataset.cred||b.dataset.delEmp||b.dataset.gastos;
  const emp=employees.find(x=>String(x.id)===String(id)); if(!emp) return;
  if(b.dataset.delEmp){
    if(!confirm('¿Eliminar a '+emp.name+' y TODOS sus registros (asistencias, credencial, incidencias y comprobante)? Esta acción no se puede deshacer.')) return;
    try{ await api('/api/employees/'+emp.id,{method:'DELETE'}); showOk('Empleado eliminado con todos sus registros.'); loadEmployees(); }
    catch(err){ showErr(err.message); }
    return;
  }
  if(b.dataset.edit){
    $('#fEditId').value=emp.id; $('#fName').value=emp.name||''; $('#fPosition').value=emp.position||'';
    $('#fStore').value=emp.store||''; $('#fStart').value=emp.start_date||'';
    $('#fSalary').value=emp.salary_base==null?'':emp.salary_base; $('#fComm').value=emp.commission==null?'':emp.commission;
    $('#empSubmitBtn').textContent='Guardar cambios'; $('#empCancelEdit').classList.remove('hidden');
    window.scrollTo({top:0,behavior:'smooth'});
  } else if(b.dataset.status){
    const next=b.dataset.cur==='activo'?'baja':'activo';
    if(!confirm(next==='baja' ? '¿Dar de baja a '+emp.name+'?' : '¿Reingresar a '+emp.name+'?')) return;
    try{ await api('/api/employees/'+emp.id+'/status',{method:'POST', body:JSON.stringify({status:next})}); showOk(next==='baja'?'Empleado dado de baja.':'Empleado reingresado.'); loadEmployees(); }
    catch(err){ showErr(err.message); }
  } else if(b.dataset.newcode){
    try{ const r=await api('/api/employees/'+emp.id+'/regenerate-code',{method:'POST', body:'{}'}); showOk('Nuevo código para '+emp.name+': '+r.code); loadEmployees(); }
    catch(err){ showErr(err.message); }
  } else if(b.dataset.comprobante){
    openComprobanteUpload(emp);
  } else if(b.dataset.gastos){
    openGastosAdmin(emp);
  } else if(b.dataset.cred){
    openCredEditor(emp);
  }
});
$('#empCancelEdit').addEventListener('click', ()=>{ $('#empForm').reset(); $('#fEditId').value=''; $('#empSubmitBtn').textContent='Agregar empleado'; $('#empCancelEdit').classList.add('hidden'); });
$('#empForm').addEventListener('submit', async e=>{
  e.preventDefault();
  const payload={
    name:$('#fName').value.trim(), position:$('#fPosition').value.trim(), store:$('#fStore').value.trim(),
    salary_base:$('#fSalary').value===''?null:Number($('#fSalary').value),
    commission:$('#fComm').value===''?null:Number($('#fComm').value),
    start_date:$('#fStart').value||null
  };
  if(!payload.name||!payload.position||!payload.store) return showErr('Completa nombre, puesto y tienda.');
  const editId=$('#fEditId').value;
  try{
    if(editId){ await api('/api/employees/'+editId,{method:'PUT', body:JSON.stringify(payload)}); showOk('Empleado actualizado.'); }
    else{ const r=await api('/api/employees',{method:'POST', body:JSON.stringify(payload)}); showOk('Empleado agregado. Su código de acceso es: '+(r.employee&&r.employee.code||'')); }
    $('#empForm').reset(); $('#fEditId').value=''; $('#empSubmitBtn').textContent='Agregar empleado'; $('#empCancelEdit').classList.add('hidden');
    loadEmployees();
  }catch(err){ showErr(err.message); }
});
/* ADMIN: ver la comprobación y los comprobantes de gastos de un empleado,
   con la marca antifraude "sin datos de captura" cuando aplique. El duplicado
   exacto no se marca aquí: el servidor lo rechaza al momento de subirlo. */
async function openGastosAdmin(emp){
  $('#gastosEmpName').textContent=emp.name;
  $('#gastosAdminComprobacion').innerHTML='<p class="muted">Cargando…</p>';
  $('#gastosAdminList').innerHTML='';
  $('#adminPanel').classList.add('hidden');
  $('#gastosView').classList.remove('hidden');
  window.scrollTo({top:0,behavior:'smooth'});
  try{
    const r=await api('/api/employees/'+emp.id+'/comprobacion');
    $('#gastosAdminComprobacion').innerHTML = r.dataUrl
      ? '<img src="'+r.dataUrl+'" alt="Comprobación de gastos" class="img-fit">'
        +(r.sin_exif ? '<div style="margin-top:6px">'+sinExifBadge+'</div>' : '')
      : '<p class="muted">Este empleado aún no sube su comprobación de gastos.</p>';
  }catch(e){ $('#gastosAdminComprobacion').innerHTML='<p class="muted">No se pudo cargar la comprobación.</p>'; }
  try{
    const r=await api('/api/employees/'+emp.id+'/gastos');
    const list=r.gastos||[];
    const box=$('#gastosAdminList');
    if(!list.length){ box.innerHTML='<p class="muted">Este empleado aún no sube comprobantes de gastos.</p>'; return; }
    box.innerHTML='<p class="muted">Comprobantes de gastos ('+list.length+'):</p>'+list.map(g=>
      '<span style="display:inline-block;margin:0 8px 8px 0;text-align:center;vertical-align:top">'
      +'<img class="thumb" src="'+g.dataUrl+'" alt="Comprobante de gasto" data-photo-src="'+g.dataUrl+'"><br>'
      +(g.sin_exif ? sinExifBadge : '')
      +'</span>'
    ).join('');
  }catch(e){ $('#gastosAdminList').innerHTML='<p class="muted">No se pudieron cargar los comprobantes.</p>'; }
}
$('#gastosBackBtn').addEventListener('click', ()=>{ $('#gastosView').classList.add('hidden'); $('#adminPanel').classList.remove('hidden'); loadEmployees(); });
$('#gastosAdminList').addEventListener('click', e=>{
  const img=e.target.closest('img[data-photo-src]'); if(img) openPhoto(img.dataset.photoSrc);
});
$('#gastosAdminComprobacion').addEventListener('click', e=>{
  const img=e.target.closest('img'); if(img && img.src) openPhoto(img.src);
});
function openComprobanteUpload(emp){
  const input=document.createElement('input'); input.type='file'; input.accept='image/*';
  input.onchange=async ()=>{
    const f=input.files[0]; if(!f) return;
    try{
      const dataUrl=await processPhotoFile(f);
      await api('/api/employees/'+emp.id+'/comprobante',{method:'POST', body:JSON.stringify({dataUrl})});
      showOk('Comprobante de '+emp.name+' guardado.');
    }catch(err){ if(err.message!=='HEIC') showErr(err.message); }
  };
  input.click();
}

/* ---------- ADMIN: asistencia ---------- */
function setDefaultRanges(){
  const q=quincena();
  $('#attStart').value=todayStr(q.start); $('#attEnd').value=todayStr(q.end);
  $('#concStart').value=todayStr(q.start); $('#concEnd').value=todayStr(q.end);
  $('#concLabel').value=q.label;
  $('#aflStart').value=todayStr(q.start); $('#aflEnd').value=todayStr(q.end);
  $('#monStart').value=todayStr(q.start); $('#monEnd').value=todayStr(q.end);
}
async function loadAttendance(){
  const start=$('#attStart').value, end=$('#attEnd').value, emp=$('#attEmp').value;
  if(!start||!end) return showErr('Elige el rango de fechas.');
  try{
    let url='/api/attendance?start='+start+'&end='+end;
    if(emp) url+='&employee_id='+encodeURIComponent(emp);
    const r=await api(url);
    renderAttendance(r.days||[]);
  }catch(e){ showErr(e.message); }
}
function renderAttendance(days){
  const box=$('#attList');
  if(!days.length){ box.innerHTML='<div class="empty"><div class="big">📅</div><p>Aún no hay registros de asistencia en ese rango.</p></div>'; return; }
  box.innerHTML='<div class="table-wrap"><table><thead><tr><th>Fecha</th><th>Empleado / Tienda</th><th>Entrada</th><th>Salida</th><th>Ubicación</th><th></th></tr></thead><tbody>'
    + days.map(d=>{
      const kind = d.kind==='descanso' ? '<span class="badge pendiente">Día de descanso</span>' : d.kind==='capacitacion' ? '<span class="badge pendiente">Capacitación</span>' : '';
      const photos = (d.checkin_photo_key?'<img class="thumb" src="/api/uploads/'+esc(d.checkin_photo_key)+'" alt="Check-in" data-photo="/api/uploads/'+esc(d.checkin_photo_key)+'">':'')
        + (d.checkout_photo_key?' <img class="thumb" src="/api/uploads/'+esc(d.checkout_photo_key)+'" alt="Check-out" data-photo="/api/uploads/'+esc(d.checkout_photo_key)+'">':'');
      // Origen de la foto (cámara en vivo o galería) y hora real de la foto;
      // si difiere de la hora de registro, se muestran las dos.
      const photoMetaLine=(label, source, takenAt, regTime)=>{
        if(!source && !takenAt) return '';
        const srcTxt=source==='galeria' ? '🖼️ Galería' : (source==='camara' ? '📸 Cámara' : 'Foto');
        const hhmm=takenAt && takenAt.length>=16 ? takenAt.slice(11,16) : '';
        let t=label+': '+srcTxt;
        if(hhmm) t+=' · foto '+hhmm;
        if(hhmm && regTime && hhmm!==regTime) t+=' (registro '+regTime+')';
        return t;
      };
      const photoMeta=[photoMetaLine('Entrada', d.checkin_photo_source, d.checkin_photo_taken_at, d.checkin_time),
        photoMetaLine('Salida', d.checkout_photo_source, d.checkout_photo_taken_at, d.checkout_time)].filter(Boolean).join('<br>');
      const loc = d.checkin_lat!=null ? '<a href="https://maps.google.com/?q='+d.checkin_lat+','+d.checkin_lng+'" target="_blank" rel="noopener">Ver entrada</a>'
        + (d.checkout_lat!=null ? '<br><a href="https://maps.google.com/?q='+d.checkout_lat+','+d.checkout_lng+'" target="_blank" rel="noopener">Ver salida</a>':'') : '—';
      return '<tr><td>'+fmtDate(d.date)+'<br>'+kind+(d.note?'<br><span class="muted small">'+esc(d.note)+'</span>':'')+'</td>'
        +'<td><strong>'+esc(d.employee_name||'')+'</strong><br><span class="muted">'+esc(storeLabel(d)||'—')+'</span></td>'
        +'<td>'+(d.checkin_time||'—')+'</td><td>'+(d.checkout_time||'—')+'</td>'
        +'<td>'+loc+'</td><td>'+photos+(photoMeta?'<br><span class="muted small">'+photoMeta+'</span>':'')+'<br><button class="btn red small" type="button" data-del-att="'+d.id+'">Eliminar</button></td></tr>';
    }).join('')+'</tbody></table></div>';
}
$('#attFilterBtn').addEventListener('click', loadAttendance);
$('#attList').addEventListener('click', async e=>{
  const img=e.target.closest('img[data-photo]'); if(img){ openPhoto(img.dataset.photo); return; }
  const b=e.target.closest('button[data-del-att]'); if(!b) return;
  if(!confirm('¿Eliminar este registro de asistencia?')) return;
  try{ await api('/api/attendance/'+b.dataset.delAtt,{method:'DELETE'}); showOk('Registro eliminado.'); loadAttendance(); }
  catch(err){ showErr(err.message); }
});
function openPhoto(src){ $('#photoFull').src=src; $('#photoModal').classList.remove('hidden'); }
$('#photoClose').addEventListener('click', ()=>{ $('#photoModal').classList.add('hidden'); $('#photoFull').src=''; });
$('#photoModal').addEventListener('click', e=>{ if(e.target.id==='photoModal'){ $('#photoModal').classList.add('hidden'); $('#photoFull').src=''; } });

/* ---------- ADMIN: incidencias ---------- */
async function loadAdminIncidences(){
  try{
    const r=await api('/api/incidences');
    const list=r.incidences||[];
    const box=$('#adminIncList');
    if(!list.length){ box.innerHTML='<div class="empty"><div class="big">📋</div><p>Aún no hay incidencias.</p></div>'; return; }
    box.innerHTML=list.map(i=>'<div class="emp"><div class="name">'+esc(i.employee_name||'')+'</div>'
      +'<div><strong>'+esc(INC_LABELS[i.type]||i.type)+'</strong> &middot; '+fmtDate(i.start_date)+' al '+fmtDate(i.end_date)+'</div>'
      +(i.detail?'<div class="muted">'+esc(i.detail)+'</div>':'')
      +'<div style="margin-top:6px"><span class="badge '+(i.status==='aprobada'?'activo':i.status==='rechazada'?'baja':'pendiente')+'">'+esc(INC_STATUS[i.status]||i.status)+'</span></div>'
      +(i.status==='pendiente'
        ? '<div class="btn-row"><button class="btn green small" type="button" data-resolve="'+i.id+'" data-st="aprobada">Aprobar</button>'
          +'<button class="btn red small" type="button" data-resolve="'+i.id+'" data-st="rechazada">Rechazar</button></div>' : '')
      +'</div>').join('');
  }catch(e){ showErr(e.message); }
}
$('#adminIncList').addEventListener('click', async e=>{
  const b=e.target.closest('button[data-resolve]'); if(!b) return;
  try{ await api('/api/incidences/'+b.dataset.resolve+'/resolve',{method:'POST', body:JSON.stringify({status:b.dataset.st})}); showOk('Incidencia '+(b.dataset.st==='aprobada'?'aprobada.':'rechazada.')); loadAdminIncidences(); }
  catch(err){ showErr(err.message); }
});

/* ---------- ADMIN: concentrado + cuadro ---------- */
$('#concBtn').addEventListener('click', async ()=>{
  const start=$('#concStart').value, end=$('#concEnd').value, label=$('#concLabel').value.trim();
  if(!start||!end) return showErr('Elige el rango de fechas del concentrado.');
  try{
    const fname='Attendance JM CREW - '+(label||start)+'.pptx';
    await downloadBlob('/api/concentrado?start='+start+'&end='+end+'&label='+encodeURIComponent(label), fname);
    showOk('PowerPoint generado. Revisa tu descarga.');
  }catch(e){ showErr(e.message); }
});
async function loadCuadroPreview(){
  try{
    const r=await api('/api/cuadro');
    $('#cuadroPreview').innerHTML = r.dataUrl ? '<p class="muted">Cuadro de pago actual:</p><img src="'+r.dataUrl+'" alt="Cuadro de pago" class="img-fit">' : '<p class="muted">Aún no hay cuadro de pago subido.</p>';
  }catch(e){ $('#cuadroPreview').innerHTML=''; }
}
$('#cuadroBtn').addEventListener('click', async ()=>{
  const f=$('#cuadroFile').files[0];
  if(!f) return showErr('Elige primero la imagen del cuadro de pago.');
  try{
    const dataUrl=await processPhotoFile(f);
    await api('/api/cuadro',{method:'POST', body:JSON.stringify({dataUrl})});
    showOk('Cuadro de pago guardado. Irá en la primera página del PowerPoint.');
    loadCuadroPreview();
  }catch(err){ if(err.message!=='HEIC') showErr(err.message); }
});

/* ---------- ADMIN: evidencia de afluencia ---------- */
/* Fotos que sube cada promotor como evidencia de la afluencia de gente en su
   tienda. Se muestran agrupadas por fecha y empleado/tienda; en el PowerPoint
   del concentrado forman la última sección, "Evidencia de afluencia". */
async function loadAfluenciaAdmin(){
  const start=$('#aflStart').value, end=$('#aflEnd').value, emp=$('#aflEmp').value;
  if(!start||!end) return showErr('Elige el rango de fechas.');
  try{
    let url='/api/afluencia?start='+start+'&end='+end;
    if(emp) url+='&employee_id='+encodeURIComponent(emp);
    const r=await api(url);
    renderAfluenciaAdmin(r.evidencias||[]);
  }catch(e){ showErr(e.message); }
}
function renderAfluenciaAdmin(list){
  const box=$('#aflList');
  if(!list.length){ box.innerHTML='<div class="empty"><div class="big">🧑‍🤝‍🧑</div><p>Aún no hay evidencia de afluencia en ese rango.</p></div>'; return; }
  const groups=[]; const byKey={};
  for(const ev of list){
    const k=ev.date+'|'+ev.employee_id;
    if(!byKey[k]){ byKey[k]={date:ev.date, name:ev.employee_name, store:storeLabel({store_chain:ev.store_chain, store_name:ev.store_name, store:ev.assigned_store}), photos:[]}; groups.push(byKey[k]); }
    byKey[k].photos.push(ev);
  }
  box.innerHTML=groups.map(g=>'<div class="emp"><div class="name">'+fmtDate(g.date)+' – '+esc(g.name||'')+'</div>'
    +'<div class="muted">'+esc(g.store||'—')+'</div>'
    +'<div style="margin-top:8px">'+g.photos.map(ev=>
      '<span style="display:inline-block;margin:0 8px 8px 0;text-align:center;vertical-align:top">'
      +'<img class="thumb" src="'+esc(ev.url)+'" alt="Evidencia de afluencia" data-photo="'+esc(ev.url)+'"><br>'
      +(ev.sin_exif ? sinExifBadge : '')
      +'</span>').join('')+'</div></div>').join('');
}
$('#aflFilterBtn').addEventListener('click', loadAfluenciaAdmin);
$('#aflList').addEventListener('click', e=>{
  const img=e.target.closest('img[data-photo]'); if(img) openPhoto(img.dataset.photo);
});

/* ---------- ADMIN: portales ---------- */
$$('[data-open]').forEach(b=>b.addEventListener('click', ()=>{ window.open(b.dataset.open, '_blank', 'noopener'); }));
$$('[data-copy]').forEach(b=>b.addEventListener('click', async ()=>{
  try{ await navigator.clipboard.writeText(b.dataset.copy); showOk('Liga copiada. Pégala en Safari o Chrome.'); }
  catch(_){ showErr('No se pudo copiar. La liga es: '+b.dataset.copy); }
}));

/* ---------- ADMIN: respaldo + cambio de contraseña ---------- */
$('#backupBtn').addEventListener('click', async ()=>{
  try{ await downloadBlob('/api/backup', 'respaldo-jm-crew-central.json'); showOk('Respaldo descargado.'); }
  catch(e){ showErr(e.message); }
});
$('#changePassForm').addEventListener('submit', async e=>{
  e.preventDefault();
  const cur=$('#curPass').value, next=$('#newPass').value, next2=$('#newPass2').value;
  if(next.length<6) return showErr('La nueva contraseña debe tener al menos 6 caracteres.');
  if(next!==next2) return showErr('La nueva contraseña y su confirmación no coinciden.');
  try{
    await api('/api/admin/change-password',{method:'POST', body:JSON.stringify({current:cur, next})});
    $('#changePassForm').reset(); showOk('Contraseña de administrador actualizada.');
  }catch(err){ showErr(err.message); }
});
function loadAdminAll(){ setDefaultRanges(); loadEmployees(); loadAttendance(); loadAdminIncidences(); loadCuadroPreview(); }

/* ---------- CREDENCIAL: vista previa HTML (plantillas exactas de Canva) ---------- */
function credPreviewHTML(emp, cred){
  const photo = cred && cred.photo_key ? '/api/uploads/'+cred.photo_key : null;
  const front='<div class="cred"><img class="bg" src="assets/cred-frente.jpg" alt="">'
    +(photo?'<img class="photo" src="'+photo+'" alt="Foto">':'<div class="photo-ph">Sin foto</div>')
    +'<div class="cname">'+esc(emp.name||'')+'</div><div class="cpos">'+esc((emp.position||'').toUpperCase())+'</div>'
    +'<div class="cfields">'
    +'<div class="cfield">NSS - '+esc((cred&&cred.nss)||'—')+'</div>'
    +'<div class="cfield">CURP - '+esc((cred&&cred.curp)||'—')+'</div>'
    +'<div class="cfield">RFC - '+esc((cred&&cred.rfc)||'—')+'</div></div></div>';
  const back='<div class="cred"><img class="bg" src="assets/cred-reverso.jpg" alt=""></div>';
  return front+back;
}
function renderCredPreview(){
  if(!credEmp) return;
  const cred={photo_key:credPhotoKey, nss:$('#credNss').value.trim(), curp:$('#credCurp').value.trim().toUpperCase(), rfc:$('#credRfc').value.trim().toUpperCase()};
  $('#credPreview').innerHTML=credPreviewHTML(credEmp, cred);
  const hasPhoto=!!credPhotoKey;
  $('#credFrontBtn').disabled=!hasPhoto; $('#credBackBtn2').disabled=!hasPhoto;
}
async function openCredEditor(emp){
  credEmp=emp; credPhotoKey=null; credPhotoDataUrl=null;
  $('#credEmpName').textContent=emp.name; $('#credEmpPos').textContent=emp.position||''; $('#credEmpStore').textContent=emp.store||'';
  $('#credNss').value=''; $('#credCurp').value=''; $('#credRfc').value=''; $('#credPhoto').value='';
  $('#credStatusLine').textContent='';
  try{
    const r=await api('/api/credentials/'+emp.id);
    if(r.credential){
      credPhotoKey=r.credential.photo_key||null;
      $('#credNss').value=r.credential.nss||''; $('#credCurp').value=r.credential.curp||''; $('#credRfc').value=r.credential.rfc||'';
      $('#credStatusLine').textContent='Credencial '+(r.credential.status==='activa'?'activa':'de baja')+'.';
      $('#credToggleBtn').textContent=r.credential.status==='activa'?'Dar de baja credencial':'Reactivar credencial';
    } else {
      $('#credStatusLine').textContent='Este empleado aún no tiene credencial.';
      $('#credToggleBtn').textContent='Dar de baja credencial';
    }
  }catch(e){ showErr(e.message); }
  renderCredPreview();
  $('#adminPanel').classList.add('hidden');
  $('#credEditor').classList.remove('hidden');
  window.scrollTo({top:0,behavior:'smooth'});
}
$('#credBackBtn').addEventListener('click', ()=>{ $('#credEditor').classList.add('hidden'); $('#adminPanel').classList.remove('hidden'); loadEmployees(); });
['credNss','credCurp','credRfc'].forEach(id=>$('#'+id).addEventListener('input', renderCredPreview));
$('#credPhoto').addEventListener('change', async e=>{
  const f=e.target.files[0]; if(!f) return;
  try{
    const dataUrl=await processPhotoFile(f);
    credPhotoDataUrl=dataUrl;
    credPhotoKey=await uploadPhoto(dataUrl,'credential');
    renderCredPreview(); showOk('Foto lista para la credencial. Guarda la credencial para activarla.');
  }catch(err){ if(err.message!=='HEIC') showErr(err.message); }
});
$('#credSaveBtn').addEventListener('click', async ()=>{
  if(!credEmp) return;
  if(!credPhotoKey) return showErr('Sube primero la foto de la credencial.');
  try{
    await api('/api/credentials',{method:'POST', body:JSON.stringify({
      employee_id:credEmp.id, photo_key:credPhotoKey,
      nss:$('#credNss').value.trim(), curp:$('#credCurp').value.trim().toUpperCase(), rfc:$('#credRfc').value.trim().toUpperCase()})});
    showOk('Credencial guardada y activada.');
    loadEmployees();
  }catch(e){ showErr(e.message); }
});
$('#credToggleBtn').addEventListener('click', async ()=>{
  if(!credEmp) return;
  const toBaja=$('#credToggleBtn').textContent.indexOf('baja')>=0;
  try{
    await api('/api/credentials/'+credEmp.id+'/status',{method:'POST', body:JSON.stringify({status: toBaja?'baja':'activa'})});
    showOk(toBaja?'Credencial dada de baja.':'Credencial reactivada.');
    openCredEditor(credEmp);
  }catch(e){ showErr(e.message); }
});

/* ---------- CREDENCIAL: PNG 945x1605 (plantillas exactas de Canva) ---------- */
function loadImage(src){ return new Promise((res,rej)=>{ const i=new Image(); i.crossOrigin='anonymous'; i.onload=()=>res(i); i.onerror=()=>rej(new Error('No se pudo cargar una imagen de la credencial.')); i.src=src; }); }
async function drawCredCanvas(side){
  const W=945, H=1605;
  const c=document.createElement('canvas'); c.width=W; c.height=H;
  const x=c.getContext('2d');
  if(side==='frente'){
    const bg=await loadImage('assets/cred-frente.jpg');
    x.drawImage(bg, 0, 0, W, H);
    // foto en círculo, en el mismo lugar que la credencial de referencia
    const cx=472, cy=653, R=282;
    if(credPhotoKey){
      const photo=await loadImage('/api/uploads/'+credPhotoKey);
      x.save(); x.beginPath(); x.arc(cx, cy, R, 0, Math.PI*2); x.clip();
      const s=Math.max((R*2)/photo.naturalWidth, (R*2)/photo.naturalHeight);
      x.drawImage(photo, cx-photo.naturalWidth*s/2, cy-photo.naturalHeight*s/2, photo.naturalWidth*s, photo.naturalHeight*s);
      x.restore();
      x.strokeStyle='#fff'; x.lineWidth=6; x.beginPath(); x.arc(cx, cy, R, 0, Math.PI*2); x.stroke();
    }
    x.fillStyle='#fff'; x.textAlign='center';
    x.font='800 58px Arial, sans-serif'; wrapText(x, (credEmp.name||'').toUpperCase(), W/2, 1100, 600, 66);
    x.font='700 36px Arial, sans-serif'; x.fillStyle='#e5e7eb'; x.fillText((credEmp.position||'').toUpperCase(), W/2, 1214);
    x.fillStyle='#fff';
    [['NSS',$('#credNss').value.trim()],['CURP',$('#credCurp').value.trim().toUpperCase()],['RFC',$('#credRfc').value.trim().toUpperCase()]].forEach(([lbl,val],i)=>{
      x.fillText(lbl+' - '+(val||'—'), W/2, [1290,1349,1408][i]);
    });
  } else {
    // el reverso ya trae todo fijo en la plantilla de Canva
    const bg=await loadImage('assets/cred-reverso.jpg');
    x.drawImage(bg, 0, 0, W, H);
  }
  return c;
}
function roundRect(x, px, py, w, h, r){ x.beginPath(); x.moveTo(px+r,py); x.arcTo(px+w,py,px+w,py+h,r); x.arcTo(px+w,py+h,px,py+h,r); x.arcTo(px,py+h,px,py,r); x.arcTo(px,py,px+w,py,r); x.closePath(); }
function wrapText(x, text, cx, y, maxW, lh){
  const words=String(text).split(' '); let line='', yy=y;
  for(const w of words){ const t=line?line+' '+w:w; if(x.measureText(t).width>maxW && line){ x.fillText(line, cx, yy); line=w; yy+=lh; } else line=t; }
  if(line) x.fillText(line, cx, yy);
  return yy;
}
function downloadCanvas(canvas, filename){
  canvas.toBlob(b=>{
    if(!b){ showErr('No se pudo generar el PNG.'); return; }
    const url=URL.createObjectURL(b);
    const a=document.createElement('a'); a.href=url; a.download=filename; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(()=>URL.revokeObjectURL(url), 5000);
  }, 'image/png');
}
function credFileName(side){
  const slug=(credEmp.name||'empleado').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g,'').replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'')||'empleado';
  return 'credencial-'+slug+'-'+side+'.png';
}
$('#credFrontBtn').addEventListener('click', async ()=>{ try{ downloadCanvas(await drawCredCanvas('frente'), credFileName('frente')); }catch(e){ showErr(e.message); } });
$('#credBackBtn2').addEventListener('click', async ()=>{ try{ downloadCanvas(await drawCredCanvas('reverso'), credFileName('reverso')); }catch(e){ showErr(e.message); } });


/* ---------- Tienda del check-in (Office Depot / Sam's Club) ---------- */
let checkinStoreInit = false;
function parseAssignedStore(storeStr){
  const s = String(storeStr||'').trim();
  if(!s) return {chain:'', name:''};
  for(const chain of Object.keys(STORES)){
    if(s.toLowerCase().startsWith(chain.toLowerCase())) return {chain, name: s.slice(chain.length).trim()};
  }
  for(const chain of Object.keys(STORES)){
    if(STORES[chain].some(n => n.toLowerCase() === s.toLowerCase())) return {chain, name: s};
  }
  return {chain:'', name:s};
}
function fillStoreList(chain){
  const names = chain && STORES[chain] ? STORES[chain] : [];
  $('#storeList').innerHTML = names.map(n=>'<option value="'+esc(n)+'">').join('');
}
function initCheckinStore(){
  const sel = $('#checkinChain'), input = $('#checkinStore');
  const parsed = parseAssignedStore(me && me.store);
  if(parsed.chain){ sel.value = parsed.chain; fillStoreList(parsed.chain); }
  else fillStoreList('');
  input.value = parsed.name || '';
  if(!checkinStoreInit){
    checkinStoreInit = true;
    sel.addEventListener('change', ()=>{ fillStoreList(sel.value); input.value=''; input.focus(); });
  }
}
function getCheckinStore(){
  const chain = $('#checkinChain').value;
  const name = $('#checkinStore').value.trim();
  if(!chain){ showErr("Elige primero si es Office Depot o Sam's Club."); return null; }
  if(!name){ showErr('Escribe o elige la tienda en la que te presentas hoy.'); return null; }
  return {store_chain: chain, store_name: name};
}
function storeLabel(d){
  if(d.store_chain && d.store_name){
    const c=String(d.store_chain).trim();
    let n=String(d.store_name).trim();
    const esc=c.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');
    n=n.replace(new RegExp('^'+esc+'\\s+','i'),'').replace(/^Sams\s+Club\s+/i,'');
    return c+' '+n;
  }
  const fb = String(d.store||'').trim();
  if(!fb) return '';
  if(/^(Office Depot|Sam's Club|Sams Club)\b/i.test(fb)) return fb;
  return "Sam's Club " + fb;
}

/* ---------- EMPLEADO ---------- */
async function loadEmployeeMe(){
  try{ const r=await api('/api/employees/me'); me=r.employee; showScreen('employee'); renderEmployee(); }
  catch(e){ logout(false); showErr(e.message); }
}
async function renderEmployee(){
  if(!me){ await loadEmployeeMe(); return; }
  $('#empWelcome').textContent='Hola, '+(me.name||'');
  $('#empStoreLine').textContent=(me.position||'')+' · '+(me.store||'');
  initCheckinStore();
  loadTodayStatus(); loadMyIncidences(); loadMyCredential(); loadComprobacionGastos(); loadAfluencia(); loadMonitoreo();
  if(!monTick) monTick=setInterval(monTickUpdate, 1000);
  if(!monPoll) monPoll=setInterval(()=>{ if(role==='employee' && me && !monOmitOpen) loadMonitoreo(true); }, 30000);
}
async function loadTodayStatus(){
  try{
    const r=await api('/api/attendance?start='+todayStr()+'&end='+todayStr());
    const days=r.days||[];
    const box=$('#todayStatus');
    if(!days.length){ box.innerHTML='<p class="muted">Hoy aún no tienes registro. Haz tu check-in al llegar a la tienda.</p>'; return; }
    const d=days[0];
    box.innerHTML='<div class="banner info">Hoy ('+fmtDate(d.date)+'): '
      +(storeLabel(d)?' Tienda: <strong>'+esc(storeLabel(d))+'</strong>.':'')
      +(d.kind==='descanso'?'Día de descanso.':d.kind==='capacitacion'?'Capacitación.':'')
      +(d.checkin_time?' Check-in: <strong>'+esc(d.checkin_time)+'</strong>.':'')
      +(d.checkout_time?' Check-out: <strong>'+esc(d.checkout_time)+'</strong>.':' Sin check-out todavía.')
      +'</div>';
  }catch(e){ /* no bloquea el resto */ }
}
async function doCheck(kind, source){
  const store = getCheckinStore();
  if(!store) return;
  const input = source==='galeria'
    ? (kind==='checkin' ? $('#checkinGalleryFile') : $('#checkoutGalleryFile'))
    : (kind==='checkin' ? $('#checkinFile') : $('#checkoutFile'));
  input.value='';
  input.onchange=async ()=>{
    const f=input.files[0]; if(!f) return;
    try{
      showOk('Obteniendo tu ubicación…');
      const loc=await getLocation();
      const storeTxt=storeLabel({store_chain: store.store_chain, store_name: store.store_name});
      // Marca de agua quemada en la foto antes de subirla (nombre, tienda,
      // fecha/hora de la foto y GPS), igual para cámara y para galería.
      const photo=await processCheckPhoto(f, {name: me.name, store: storeTxt, lat: loc.lat, lng: loc.lng, source});
      const key=await uploadPhoto(photo.dataUrl, kind);
      const path = kind==='checkin' ? '/api/attendance/checkin' : '/api/attendance/checkout';
      const r=await api(path,{method:'POST', body:JSON.stringify(Object.assign({employee_id:me.id, date:todayStr(), photo_key:key, lat:loc.lat, lng:loc.lng, photo_source:source, photo_taken_at:photo.photoTakenAt}, store))});
      showOk((kind==='checkin'?'Check-in registrado':'Check-out registrado')+(r.time?' a las '+r.time+' (hora del servidor).':'.'));
      loadTodayStatus();
    }catch(err){ if(err.message!=='HEIC') showErr(err.message); }
  };
  input.click();
}
$('#checkinBtn').addEventListener('click', ()=>doCheck('checkin','camara'));
$('#checkinGalleryBtn').addEventListener('click', ()=>doCheck('checkin','galeria'));
$('#checkoutBtn').addEventListener('click', ()=>doCheck('checkout','camara'));
$('#checkoutGalleryBtn').addEventListener('click', ()=>doCheck('checkout','galeria'));
async function doSpecial(kind){
  try{
    const locNote=$('#specialNote').value.trim();
    await api('/api/attendance/special',{method:'POST', body:JSON.stringify({employee_id:me.id, date:todayStr(), kind, note:locNote})});
    showOk(kind==='descanso'?'Hoy quedó marcado como día de descanso.':'Hoy quedó marcado como capacitación.');
    $('#specialNote').value=''; loadTodayStatus();
  }catch(e){ showErr(e.message); }
}
$('#descansoBtn').addEventListener('click', ()=>doSpecial('descanso'));
$('#capacitacionBtn').addEventListener('click', ()=>doSpecial('capacitacion'));
$('#incForm').addEventListener('submit', async e=>{
  e.preventDefault();
  try{
    await api('/api/incidences',{method:'POST', body:JSON.stringify({
      employee_id:me.id, type:$('#incType').value, start_date:$('#incStart').value, end_date:$('#incEnd').value, detail:$('#incDetail').value.trim()})});
    $('#incForm').reset(); showOk('Incidencia enviada. El administrador la revisará.'); loadMyIncidences();
  }catch(err){ showErr(err.message); }
});
async function loadMyIncidences(){
  try{
    const r=await api('/api/incidences');
    const list=r.incidences||[];
    const box=$('#myIncList');
    if(!list.length){ box.innerHTML='<div class="empty"><p>Aún no tienes incidencias.</p></div>'; return; }
    box.innerHTML=list.map(i=>'<div class="emp"><strong>'+esc(INC_LABELS[i.type]||i.type)+'</strong> &middot; '+fmtDate(i.start_date)+' al '+fmtDate(i.end_date)
      +'<br><span class="badge '+(i.status==='aprobada'?'activo':i.status==='rechazada'?'baja':'pendiente')+'">'+esc(INC_STATUS[i.status]||i.status)+'</span>'
      +(i.detail?'<div class="muted">'+esc(i.detail)+'</div>':'')+'</div>').join('');
  }catch(e){ /* no bloquea */ }
}
async function loadMyCredential(){
  const box=$('#myCred');
  try{
    const r=await api('/api/credentials/'+me.id);
    if(!r.credential || r.credential.status!=='activa'){
      box.innerHTML='<div class="empty"><p>Aún no tienes credencial activa.<br>Pídela al administrador.</p></div>'; return;
    }
    box.innerHTML='<div class="cred-wrap">'+credPreviewHTML(me, r.credential)+'</div>';
  }catch(e){ box.innerHTML='<p class="muted">No se pudo cargar tu credencial.</p>'; }
}

/* ---------- EMPLEADO: comprobación de gastos ---------- */
async function loadComprobacionGastos(){
  if(!me) return;
  try{
    const r=await api('/api/employees/'+me.id+'/comprobacion');
    $('#comprobacionPreview').innerHTML = r.dataUrl
      ? '<p class="muted">Tu comprobación actual (si subes otra, la reemplaza):</p><img src="'+r.dataUrl+'" alt="Comprobación de gastos" class="img-fit">'
        +(r.sin_exif ? '<div style="margin-top:6px">'+sinExifBadge+'</div>' : '')
      : '<p class="muted">Aún no subes tu comprobación de gastos.</p>';
  }catch(e){ $('#comprobacionPreview').innerHTML=''; }
  try{
    const r=await api('/api/employees/'+me.id+'/gastos');
    const list=r.gastos||[];
    const box=$('#gastosList');
    if(!list.length){ box.innerHTML='<p class="muted">Aún no subes comprobantes de gastos.</p>'; return; }
    box.innerHTML='<p class="muted">Tus comprobantes de gastos ('+list.length+'):</p>'+list.map(g=>
      '<span style="display:inline-block;margin:0 8px 8px 0;text-align:center;vertical-align:top">'
      +'<img class="thumb" src="'+g.dataUrl+'" alt="Comprobante de gasto" data-photo-src="'+g.dataUrl+'"><br>'
      +(g.sin_exif ? sinExifBadge+'<br>' : '')
      +'<button class="btn red small" type="button" data-del-gasto="'+esc(g.key)+'">Borrar</button></span>'
    ).join('');
  }catch(e){ /* no bloquea el resto */ }
}
$('#comprobacionBtn').addEventListener('click', async ()=>{
  const f=$('#comprobacionFile').files[0];
  if(!f) return showErr('Elige primero la imagen de tu comprobación de gastos.');
  try{
    const photo=await processGastoPhoto(f);
    await api('/api/employees/'+me.id+'/comprobacion',{method:'POST', body:JSON.stringify(Object.assign({dataUrl:photo.dataUrl}, photo.capture))});
    $('#comprobacionFile').value='';
    showOk('Comprobación de gastos guardada. Irá al final de tu reporte, después de tu recibo de nómina.');
    loadComprobacionGastos();
  }catch(err){ if(err.message!=='HEIC') showErr(err.message); }
});
$('#gastoBtn').addEventListener('click', async ()=>{
  const files=Array.from($('#gastoFiles').files||[]);
  if(!files.length) return showErr('Elige primero los comprobantes de tus gastos.');
  try{
    for(const f of files){
      const photo=await processGastoPhoto(f);
      await api('/api/employees/'+me.id+'/gastos',{method:'POST', body:JSON.stringify(Object.assign({dataUrl:photo.dataUrl}, photo.capture))});
    }
    $('#gastoFiles').value='';
    showOk('Comprobantes de gastos subidos. Irán después de tu comprobación en el reporte.');
    loadComprobacionGastos();
  }catch(err){ if(err.message!=='HEIC') showErr(err.message); }
});
$('#gastosList').addEventListener('click', async e=>{
  const img=e.target.closest('img[data-photo-src]'); if(img){ openPhoto(img.dataset.photoSrc); return; }
  const b=e.target.closest('button[data-del-gasto]'); if(!b) return;
  if(!confirm('¿Borrar este comprobante de gasto?')) return;
  try{ await api('/api/employees/'+me.id+'/gastos/'+encodeURIComponent(b.dataset.delGasto),{method:'DELETE'}); showOk('Comprobante de gasto borrado.'); loadComprobacionGastos(); }
  catch(err){ showErr(err.message); }
});

/* ---------- EMPLEADO: evidencia de afluencia ---------- */
/* Fotos de la afluencia de gente en la tienda, del día de hoy. Se procesan
   como los comprobantes de gastos (metadatos EXIF leídos del archivo
   original y marquita diminuta de esquina) y van al final del reporte
   quincenal, en el apartado "Evidencia de afluencia". */
async function loadAfluencia(){
  if(!me) return;
  try{
    const r=await api('/api/employees/'+me.id+'/afluencia?date='+todayStr());
    const list=r.evidencias||[];
    const box=$('#afluenciaList');
    if(!list.length){ box.innerHTML='<p class="muted">Hoy aún no subes evidencia de afluencia.</p>'; return; }
    box.innerHTML='<p class="muted">Tu evidencia de afluencia de hoy ('+list.length+'):</p>'+list.map(ev=>
      '<span style="display:inline-block;margin:0 8px 8px 0;text-align:center;vertical-align:top">'
      +'<img class="thumb" src="'+ev.dataUrl+'" alt="Evidencia de afluencia" data-photo-src="'+ev.dataUrl+'"><br>'
      +(ev.sin_exif ? sinExifBadge+'<br>' : '')
      +'<button class="btn red small" type="button" data-del-afluencia="'+esc(ev.key)+'">Borrar</button></span>'
    ).join('');
  }catch(e){ /* no bloquea el resto */ }
}
$('#afluenciaBtn').addEventListener('click', async ()=>{
  const files=Array.from($('#afluenciaFiles').files||[]);
  if(!files.length) return showErr('Elige primero las fotos de evidencia de afluencia.');
  try{
    for(const f of files){
      const photo=await processGastoPhoto(f);
      await api('/api/employees/'+me.id+'/afluencia',{method:'POST', body:JSON.stringify(Object.assign({dataUrl:photo.dataUrl, date:todayStr()}, photo.capture))});
    }
    $('#afluenciaFiles').value='';
    showOk('Evidencia de afluencia subida. Irá al final del reporte, en el apartado Evidencia de afluencia.');
    loadAfluencia();
  }catch(err){ if(err.message!=='HEIC') showErr(err.message); }
});
$('#afluenciaList').addEventListener('click', async e=>{
  const img=e.target.closest('img[data-photo-src]'); if(img){ openPhoto(img.dataset.photoSrc); return; }
  const b=e.target.closest('button[data-del-afluencia]'); if(!b) return;
  if(!confirm('¿Borrar esta foto de evidencia de afluencia?')) return;
  try{ await api('/api/employees/'+me.id+'/afluencia/'+encodeURIComponent(b.dataset.delAfluencia),{method:'DELETE'}); showOk('Foto de evidencia borrada.'); loadAfluencia(); }
  catch(err){ showErr(err.message); }
});

/* ---------- EMPLEADO: monitoreo de afluencia (Fase 1) ---------- */
/* Conteos cortos al inicio de cada hora, generados por el servidor desde la
   asistencia real y la comida elegida por el promotor. El contador NO usa
   teclado: Iniciar, +1 por cliente, −1 para corregir, y guardado automático
   al terminar el periodo. El conteo en curso y los envíos que no llegaron
   (sin internet / app cerrada) viven en localStorage y se sincronizan solos;
   el servidor es idempotente por empleado+fecha+periodo, así que reenviar
   nunca duplica. El promotor no puede editar un conteo ya guardado. */
const MON_STATUS = {completado:'Completado', disponible:'Disponible', pendiente:'Pendiente', omitido:'Omitido'};
const MON_BADGE = {completado:'mon-comp', disponible:'mon-disp', pendiente:'mon-pend', omitido:'mon-omit'};
let monState = null;
let monTick = null;
let monPoll = null;
let monOmitOpen = null;
let monFinalizing = false;

function monMinOf(hhmm){ const p=String(hhmm||'').split(':'); return p.length===2 ? Number(p[0])*60+Number(p[1]) : null; }
function monNowMin(){ const d=new Date(); return d.getHours()*60+d.getMinutes()+d.getSeconds()/60; }
function monLsGet(k, fb){ try{ const v=localStorage.getItem(k); return v?JSON.parse(v):fb; }catch(e){ return fb; } }
function monLsSet(k, v){ try{ if(v==null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)); }catch(e){} }
function monQueue(){ return monLsGet('jmcc_mon_queue', []); }
function monQueueAdd(item){ const q=monQueue(); if(!q.some(x=>x.client_key===item.client_key)){ q.push(item); monLsSet('jmcc_mon_queue', q); } }
function monCur(){ return monLsGet('jmcc_mon_current', null); }
function monSetCur(v){ monLsSet('jmcc_mon_current', v); }
function monEsErrorDeConexion(e){ return !navigator.onLine || /No se pudo conectar/.test(e && e.message || ''); }

async function monFlushQueue(){
  if(!me || !token) return;
  const q=monQueue(); if(!q.length) return;
  const rest=[];
  for(const item of q){
    try{ await api(item.path, {method:'POST', body:JSON.stringify(item.body)}); }
    catch(e){ rest.push(item); }
  }
  monLsSet('jmcc_mon_queue', rest);
}
window.addEventListener('online', ()=>{ monFlushQueue().then(()=>loadMonitoreo(true)); });

/* Envío de un conteo u omisión: si no hay conexión, queda en la cola del
   teléfono (con su client_key) y se sincroniza al volver el internet. */
async function monSubmit(path, body){
  try{ await api(path, {method:'POST', body:JSON.stringify(body)}); return true; }
  catch(e){
    if(monEsErrorDeConexion(e)){ monQueueAdd({client_key:body.client_key, path, body:Object.assign({}, body, {offline:true})}); return false; }
    throw e;
  }
}

async function loadMonitoreo(silent){
  if(!me) return;
  try{
    await monFlushQueue();
    const r=await api('/api/employees/'+me.id+'/monitoreo/hoy');
    monState=r;
    monRecoverCurrent();
    renderMonitoreo();
  }catch(e){
    if(!silent){ const b=$('#monBody'); if(b) b.innerHTML='<p class="muted">No se pudo cargar tu monitoreo. Revisa tu conexión e inténtalo de nuevo.</p>'; }
  }
}
/* Si la app se cerró a media captura, el conteo en curso sigue en el
   teléfono: si su periodo ya terminó y aún no tiene registro, se envía tal
   cual (el servidor lo acepta como sincronización tardía, sin duplicar). */
function monRecoverCurrent(){
  const cur=monCur(); if(!cur || !monState) return;
  if(cur.date!==monState.date){
    monSubmit('/api/employees/'+me.id+'/monitoreo/conteos', {date:cur.date, period_start:cur.period_start, count:cur.count, client_key:cur.client_key}).catch(()=>{});
    monSetCur(null); return;
  }
  const per=(monState.periods||[]).find(p=>p.period_start===cur.period_start);
  if(!per || per.conteo_id){ monSetCur(null); return; }
  if(monNowMin()>=monMinOf(per.period_end)) monFinalizeCurrent();
}
function monTarget(){
  if(!monState) return null;
  const cur=monNowMin();
  const ps=monState.periods||[];
  let p=ps.find(p=>p.status==='disponible' && monMinOf(p.period_start)<=cur && cur<monMinOf(p.period_end));
  if(p) return {p, phase:'activo'};
  p=ps.find(p=>p.status==='disponible' && monMinOf(p.period_start)>cur);
  if(p) return {p, phase:'siguiente'};
  return null;
}
async function monFinalizeCurrent(){
  if(monFinalizing) return;
  const cur=monCur(); if(!cur) return;
  monFinalizing=true;
  try{
    const ok=await monSubmit('/api/employees/'+me.id+'/monitoreo/conteos', {date:cur.date, period_start:cur.period_start, count:cur.count, client_key:cur.client_key});
    monSetCur(null);
    showOk(ok ? 'Conteo de las '+cur.period_start+' guardado: '+cur.count+' personas.'
             : 'Sin conexión: tu conteo de las '+cur.period_start+' ('+cur.count+' personas) quedó guardado en tu teléfono y se enviará solo al volver el internet.');
  }catch(e){ showErr(e.message); }
  monFinalizing=false;
  loadMonitoreo(true);
}
function monTickUpdate(){
  if(!monState || role!=='employee' || !me) return;
  const t=monTarget();
  const wrap=$('#monCounter'); if(!wrap) return;
  const inner=wrap.querySelector('.mon-counter');
  // Si cambió el periodo objetivo o su fase, se vuelve a pintar el contador.
  if(!t){ if(inner) renderMonitoreo(); return; }
  if(!inner || inner.dataset.period!==t.p.period_start || inner.dataset.phase!==t.phase){ renderMonitoreo(); return; }
  const timerEl=$('#monTimer');
  if(timerEl && t.phase==='activo'){
    const remain=monMinOf(t.p.period_end)-monNowMin();
    const secs=Math.max(0, Math.floor(remain*60));
    timerEl.textContent=String(Math.floor(secs/60)).padStart(2,'0')+':'+String(secs%60).padStart(2,'0');
    const total=(monMinOf(t.p.period_end)-monMinOf(t.p.period_start))*60;
    const prog=$('#monProg'); if(prog && total>0) prog.style.width=Math.min(100, Math.max(0, (1-secs/total)*100))+'%';
  }
  const cur=monCur();
  if(cur && cur.started && monState.date===cur.date){
    const per=(monState.periods||[]).find(p=>p.period_start===cur.period_start);
    if(per && per.conteo_id) monSetCur(null);
    else if(per && monNowMin()>=monMinOf(per.period_end)) monFinalizeCurrent();
  }
}
function monCounterHtml(){
  const t=monTarget();
  if(!t) return '<p class="muted" style="margin-top:14px">No hay un conteo en curso ni próximo por ahora.</p>';
  const p=t.p;
  const cur=monCur();
  const started=!!(cur && cur.started && cur.date===monState.date && cur.period_start===p.period_start);
  let h='<div class="mon-counter" data-period="'+p.period_start+'" data-phase="'+t.phase+'">'
    +'<p class="muted" style="text-align:center;margin-bottom:2px">'+(t.phase==='activo'?'Conteo en curso':'Próximo conteo')+' · '+esc(storeLabel(monState.attendance)||'')+'</p>'
    +'<div class="mon-period">'+p.period_start+' – '+p.period_end+'</div>';
  if(t.phase==='siguiente'){
    h+='<p class="muted" style="text-align:center">Empieza a las '+p.period_start+'. La app te avisa 5 minutos antes, aquí mismo.</p>'
      +'<button class="btn block" type="button" disabled>Esperando la hora del conteo…</button>';
  } else if(!started){
    h+='<button id="monStartBtn" class="btn green block" type="button">▶ Iniciar conteo</button>'
      +'<p class="muted small" style="text-align:center">Sin teclado: al iniciar corre el temporizador del periodo y solo tocas <strong>+1</strong> por cada cliente que pase frente a tu exhibidor.</p>';
  } else {
    h+='<div class="mon-timer" id="monTimer">--:--</div>'
      +'<div class="mon-progress"><div id="monProg" style="width:0%"></div></div>'
      +'<div class="mon-count" id="monCountNum">'+cur.count+'</div>'
      +'<p class="muted" style="text-align:center;margin:0">personas cliente contadas</p>'
      +'<div class="checkin-grid"><button id="monPlusBtn" class="btn green mon-plus" type="button">+1<br><span class="small">Persona</span></button>'
      +'<button id="monMinusBtn" class="btn ghost mon-plus" type="button">−1<br><span class="small">Corregir</span></button></div>'
      +'<p class="muted small" style="text-align:center">Se guarda solo al terminar el periodo. Si se cierra la app o se va el internet, tu conteo no se pierde: queda en tu teléfono y se envía al volver la conexión.</p>';
  }
  return h+'</div>';
}
function monBindCounter(){
  const start=$('#monStartBtn');
  if(start) start.addEventListener('click', ()=>{
    const t=monTarget(); if(!t) return;
    monSetCur({date:monState.date, period_start:t.p.period_start, count:0, started:true,
      client_key:me.id+'-'+monState.date+'-'+t.p.period_start+'-'+Date.now().toString(36)});
    renderMonitoreo();
  });
  const plus=$('#monPlusBtn');
  if(plus) plus.addEventListener('click', ()=>{
    const cur=monCur(); if(!cur) return;
    cur.count+=1; monSetCur(cur);
    const n=$('#monCountNum'); if(n) n.textContent=cur.count;
  });
  const minus=$('#monMinusBtn');
  if(minus) minus.addEventListener('click', ()=>{
    const cur=monCur(); if(!cur) return;
    cur.count=Math.max(0, cur.count-1); monSetCur(cur);
    const n=$('#monCountNum'); if(n) n.textContent=cur.count;
  });
}
function monPeriodRowHtml(p, r){
  let h='<div class="emp" style="margin-top:8px"><div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">'
    +'<strong>'+p.period_start+' – '+p.period_end+'</strong><span class="badge '+MON_BADGE[p.status]+'">'+MON_STATUS[p.status]+'</span></div>';
  if(p.status==='completado') h+='<div class="muted">Conteo: <strong>'+p.count+'</strong> personas cliente · Afluencia estimada en la hora: <strong>'+p.estimada_hora+'</strong></div>';
  if(p.status==='omitido') h+='<div class="muted">Motivo: '+esc(p.omit_reason_label||'')+(p.omit_note?' — '+esc(p.omit_note):'')+' · Etiqueta en reporte: <strong>'+esc(p.omit_tag||'')+'</strong></div>';
  if(p.status==='pendiente') h+='<div class="muted">El periodo terminó y sigue en tolerancia: si no pudiste contarlo, regístralo como omisión con su motivo.</div>';
  const canOmit = p.status==='pendiente' || (p.status==='omitido' && !p.conteo_id);
  if(canOmit){
    h+='<div class="btn-row"><button class="btn ghost small" type="button" data-mon-omit="'+p.period_start+'">'+(monOmitOpen===p.period_start?'Cerrar':'No pude contar: registrar omisión')+'</button></div>';
    if(monOmitOpen===p.period_start){
      h+='<div class="mon-omit-form"><label for="monOmitReason">Motivo de la omisión</label>'
        +'<select id="monOmitReason">'+(r.reasons||[]).map(x=>'<option value="'+x.key+'">'+esc(x.label)+'</option>').join('')+'</select>'
        +'<label for="monOmitNote">Detalle (obligatorio si eliges «Otro»)</label>'
        +'<input id="monOmitNote" type="text" placeholder="Describe el motivo" maxlength="300">'
        +'<button class="btn small" type="button" data-mon-omit-send="'+p.period_start+'">Guardar omisión</button></div>';
    }
  }
  return h+'</div>';
}
function renderMonitoreo(){
  const r=monState; if(!r) return;
  const avisos=$('#monAvisos');
  if(avisos){
    avisos.innerHTML=(r.avisos||[]).map(a=>'<div class="banner '+(a.tipo==='pendiente'?'error':'info')+'" style="margin-top:10px">'+esc(a.mensaje)+'</div>').join('')
      +(monQueue().length?'<div class="banner info" style="margin-top:10px">Tienes '+monQueue().length+' registro(s) de monitoreo guardados en tu teléfono esperando conexión. Se enviarán solos cuando vuelva el internet.</div>':'');
  }
  const box=$('#monBody'); if(!box) return;
  if(!r.enabled){ box.innerHTML='<p class="muted">El monitoreo de afluencia está desactivado para ti. Tu asistencia y tu evidencia de afluencia siguen funcionando como siempre.</p>'; return; }
  if(!r.attendance || r.attendance.kind!=='trabajo' || !r.attendance.checkin_time){
    box.innerHTML='<p class="muted">Haz tu <strong>check-in</strong> de hoy para activar tus conteos: los periodos se generan con tu hora real de entrada, una ventana de '+r.config.duration_min+' minutos al inicio de cada hora.</p>'; return;
  }
  const att=r.attendance;
  let html='<p><strong>'+esc(storeLabel(att)||'—')+'</strong> · Entrada: <strong>'+esc(att.checkin_time)+'</strong>'
    +(att.checkout_time?' · Salida: <strong>'+esc(att.checkout_time)+'</strong>':'')+' · Proyecto: EcoFlow</p>';
  html+='<div class="mon-meal"><p style="margin:0"><strong>Tu hora de comida de hoy:</strong> '+(r.meal? esc(r.meal.meal_start)+' – '+esc(r.meal.meal_end) : 'aún no la eliges')+'</p>'
    +'<div class="btn-row" style="align-items:flex-end"><span style="flex:1;min-width:160px"><label for="monMealInput" style="margin-top:8px">Hora en que sales a comer</label>'
    +'<input id="monMealInput" type="time" value="'+(r.meal?esc(r.meal.meal_start):'')+'"></span>'
    +'<button id="monMealBtn" class="btn small" type="button">'+(r.meal?'Cambiar mi comida':'Guardar mi comida (1 hora)')+'</button></div>'
    +'<p class="muted small">La comida dura exactamente 1 hora y en esa hora no tienes conteos. Puedes cambiarla durante el día; el cambio NO borra conteos ni omisiones ya registrados.</p></div>';
  html+='<div id="monCounter">'+monCounterHtml()+'</div>';
  html+='<h3 style="margin-top:18px">Tus periodos de hoy</h3>';
  if(r.sin_salida) html+='<p class="muted">Este día no tiene salida registrada; no se pueden generar los periodos.</p>';
  if(!r.periods.length) html+='<p class="muted">Por ahora no hay periodos de conteo: se genera uno de '+r.config.duration_min+' minutos al inicio de cada hora, dentro de tu entrada y salida y fuera de tu comida.</p>';
  else html+=r.periods.map(p=>monPeriodRowHtml(p, r)).join('');
  const s=r.resumen;
  html+='<p class="muted small" style="margin-top:12px">Hoy: '+s.completados+' completados · '+s.omitidos+' omitidos · '+s.pendientes+' pendientes · Afluencia estimada del día: <strong>'+s.estimada_diaria+'</strong> personas.</p>';
  box.innerHTML=html;
  const mb=$('#monMealBtn'); if(mb) mb.addEventListener('click', monSaveMeal);
  box.querySelectorAll('[data-mon-omit]').forEach(b=>b.addEventListener('click', ()=>{
    monOmitOpen = monOmitOpen===b.dataset.monOmit ? null : b.dataset.monOmit;
    renderMonitoreo();
  }));
  box.querySelectorAll('[data-mon-omit-send]').forEach(b=>b.addEventListener('click', ()=>monSendOmission(b.dataset.monOmitSend)));
  monBindCounter();
  monTickUpdate();
}
async function monSaveMeal(){
  const v=$('#monMealInput').value;
  if(!v) return showErr('Elige la hora en que sales a comer.');
  try{
    const r=await api('/api/employees/'+me.id+'/monitoreo/comida',{method:'POST', body:JSON.stringify({date:monState.date, meal_start:v})});
    showOk('Hora de comida guardada: '+r.meal.meal_start+' – '+r.meal.meal_end+' (1 hora, sin conteos).');
    loadMonitoreo(true);
  }catch(e){ showErr(e.message); }
}
async function monSendOmission(periodStart){
  const reason=($('#monOmitReason')||{}).value||'';
  const note=(($('#monOmitNote')||{}).value||'').trim();
  if(!reason) return showErr('Elige el motivo de la omisión.');
  if(reason==='otro' && !note) return showErr('Escribe el detalle de la omisión (elegiste «Otro»).');
  const body={date:monState.date, period_start:periodStart, reason, note, client_key:me.id+'-omit-'+monState.date+'-'+periodStart};
  try{
    const ok=await monSubmit('/api/employees/'+me.id+'/monitoreo/omisiones', body);
    monOmitOpen=null;
    showOk(ok ? 'Omisión de las '+periodStart+' registrada con su motivo.'
              : 'Sin conexión: tu omisión de las '+periodStart+' quedó guardada en tu teléfono y se enviará sola al volver el internet.');
    loadMonitoreo(true);
  }catch(e){ showErr(e.message); }
}

/* ---------- ADMIN: monitoreo de afluencia (Fase 1) ---------- */
const MON_REASONS_TXT='atendiendo_cliente, demostracion, cerrando_venta, comida, incidencia_tienda, problema_tecnico, otro';
let monAdminData=null;
function monSemBadge(s){
  if(!s) return '';
  const cls={excelente:'sem-excelente', aceptable:'sem-aceptable', seguimiento:'sem-seguimiento', atencion:'sem-atencion', sin_datos:'sem-sin'}[s.nivel]||'sem-sin';
  return '<span class="badge '+cls+'">'+esc(s.etiqueta)+'</span>';
}
function monFiltersQuery(){
  let q='start='+$('#monStart').value+'&end='+$('#monEnd').value;
  const emp=$('#monEmp').value, chain=$('#monChain').value, store=$('#monStore').value.trim();
  if(emp) q+='&employee_id='+encodeURIComponent(emp);
  if(chain) q+='&store_chain='+encodeURIComponent(chain);
  if(store) q+='&store_name='+encodeURIComponent(store);
  return q;
}
async function loadMonitoreoAdmin(){
  const start=$('#monStart').value, end=$('#monEnd').value;
  if(!start||!end) return showErr('Elige el rango de fechas.');
  try{
    const r=await api('/api/monitoreo/analisis?'+monFiltersQuery());
    renderMonitoreoAdmin(r);
  }catch(e){ showErr(e.message); }
  loadMonitoreoConfig();
}
function renderMonitoreoAdmin(r){
  monAdminData=r;
  const t=r.totals;
  $('#monCfgDurLabel').textContent=r.config.duration_min;
  $('#monSummary').innerHTML='<div class="emp"><div class="name">Resumen del rango</div>'
    +'<div style="margin-top:6px">Cumplimiento: <strong>'+(t.cumplimiento==null?'—':t.cumplimiento+'%')+'</strong> '+monSemBadge(t.semaforo)+'</div>'
    +'<div class="muted">Periodos exigibles: '+t.exigibles+' · Completados: '+t.completados+' · Omitidos: '+t.omitidos+' · Pendientes: '+t.pendientes+' · Incidencias: '+t.incidencias+' · Afluencia estimada total: <strong>'+t.estimada_diaria+'</strong> personas</div></div>';
  const days=r.days||[];
  $('#monDays').innerHTML = !days.length ? '<div class="empty"><div class="big">📊</div><p>Sin registros de asistencia con check-in en ese rango.</p></div>'
    : '<h3>Por día y promotor</h3><div class="table-wrap"><table><thead><tr><th>Fecha</th><th>Promotor</th><th>Tienda</th><th>Exig.</th><th>Compl.</th><th>Omit.</th><th>Cumpl.</th><th>Semáforo</th><th>Est. día</th></tr></thead><tbody>'
      + days.map(d=>'<tr><td>'+fmtDate(d.date)+(d.sin_salida?'<br><span class="badge mon-omit">Sin salida</span>':'')+'</td><td><strong>'+esc(d.employee_name)+'</strong></td><td>'+esc(storeLabel(d)||'—')+'</td><td>'+d.resumen.exigibles+'</td><td>'+d.resumen.completados+'</td><td>'+d.resumen.omitidos+'</td><td>'+(d.resumen.cumplimiento==null?'—':d.resumen.cumplimiento+'%')+'</td><td>'+monSemBadge(d.resumen.semaforo)+'</td><td>'+d.resumen.estimada_diaria+'</td></tr>').join('')
      + '</tbody></table></div>';
  const rows=[];
  for(const d of days) for(const p of d.periods) rows.push({d, p});
  $('#monTable').innerHTML = !rows.length ? ''
    : '<h3>Concentrado por periodo</h3><div class="table-wrap"><table><thead><tr><th>Fecha</th><th>Promotor / Tienda</th><th>Periodo</th><th>Estatus</th><th>Conteo</th><th>Est./hora</th><th>Motivo / Etiqueta</th><th></th></tr></thead><tbody>'
      + rows.map(({d, p})=>'<tr><td>'+fmtDate(d.date)+'</td><td><strong>'+esc(d.employee_name)+'</strong><br><span class="muted">'+esc(storeLabel(d)||'—')+'</span></td>'
        +'<td>'+p.period_start+'–'+p.period_end+'</td><td><span class="badge '+MON_BADGE[p.status]+'">'+MON_STATUS[p.status]+'</span></td>'
        +'<td>'+(p.status==='completado'?p.count:'—')+'</td><td>'+(p.estimada_hora==null?'—':p.estimada_hora)+'</td>'
        +'<td>'+(p.status==='omitido'? esc(p.omit_reason_label||'')+(p.omit_note?'<br><span class="muted small">'+esc(p.omit_note)+'</span>':'')+'<br><span class="badge mon-omit">'+esc(p.omit_tag||'')+'</span>' : '—')+'</td>'
        +'<td>'+(p.conteo_id?'<button class="btn ghost small" type="button" data-mon-fix="'+p.conteo_id+'">Corregir</button>':'')+'</td></tr>').join('')
      + '</tbody></table></div>';
}
$('#monTable').addEventListener('click', async e=>{
  const b=e.target.closest('button[data-mon-fix]'); if(!b) return;
  const id=Number(b.dataset.monFix);
  let found=null;
  for(const d of (monAdminData?monAdminData.days:[])) for(const p of d.periods) if(p.conteo_id===id) found={d, p};
  if(!found) return showErr('Vuelve a cargar el análisis para corregir.');
  const p=found.p, quien=found.d.employee_name;
  try{
    if(p.status==='completado'){
      const modo=prompt('Registro de las '+p.period_start+' de '+quien+': conteo actual '+p.count+'.\n\nEscribe el NUEVO CONTEO y acepta para corregirlo.\nDéjalo vacío y acepta para cambiarlo a OMISIÓN.', String(p.count));
      if(modo===null) return;
      if(modo.trim()===''){
        const rk=prompt('Motivo de la omisión (escribe la clave exacta):\n'+MON_REASONS_TXT, 'atendiendo_cliente');
        if(!rk) return;
        let note='';
        if(rk.trim()==='otro'){ note=prompt('Detalle de la omisión (obligatorio para «otro»):')||''; if(!note.trim()) return showErr('El motivo «otro» necesita detalle.'); }
        await api('/api/monitoreo/conteos/'+id,{method:'PUT', body:JSON.stringify({status:'omitido', omit_reason:rk.trim(), omit_note:note})});
      } else {
        const n=Number(modo); if(!Number.isInteger(n)||n<0) return showErr('El conteo debe ser un entero de 0 en adelante.');
        await api('/api/monitoreo/conteos/'+id,{method:'PUT', body:JSON.stringify({count:n})});
      }
    } else {
      const modo=prompt('Registro omitido de las '+p.period_start+' de '+quien+' ('+(p.omit_reason_label||'')+').\n\nEscribe el CONTEO real y acepta para marcarlo completado.\nDéjalo vacío y acepta para cambiar solo el motivo.', '');
      if(modo===null) return;
      if(modo.trim()===''){
        const rk=prompt('Nuevo motivo (escribe la clave exacta):\n'+MON_REASONS_TXT, p.omit_reason||'atendiendo_cliente');
        if(!rk) return;
        let note=p.omit_note||'';
        if(rk.trim()==='otro'){ note=prompt('Detalle de la omisión (obligatorio para «otro»):', note)||''; if(!note.trim()) return showErr('El motivo «otro» necesita detalle.'); }
        await api('/api/monitoreo/conteos/'+id,{method:'PUT', body:JSON.stringify({omit_reason:rk.trim(), omit_note:note})});
      } else {
        const n=Number(modo); if(!Number.isInteger(n)||n<0) return showErr('El conteo debe ser un entero de 0 en adelante.');
        await api('/api/monitoreo/conteos/'+id,{method:'PUT', body:JSON.stringify({status:'completado', count:n})});
      }
    }
    showOk('Corrección guardada. Quedó registrada en la auditoría.');
    loadMonitoreoAdmin();
  }catch(err){ showErr(err.message); }
});
$('#monFilterBtn').addEventListener('click', loadMonitoreoAdmin);
$('#monExportDetBtn').addEventListener('click', async ()=>{
  try{ await downloadBlob('/api/monitoreo/export.csv?tipo=detalle&'+monFiltersQuery(), 'monitoreo-afluencia-detalle.csv'); showOk('Detalle exportado en CSV (se abre en Excel).'); }
  catch(e){ showErr(e.message); }
});
$('#monExportConcBtn').addEventListener('click', async ()=>{
  try{ await downloadBlob('/api/monitoreo/export.csv?tipo=concentrado&'+monFiltersQuery(), 'monitoreo-afluencia-concentrado.csv'); showOk('Concentrado por sucursal exportado en CSV (se abre en Excel).'); }
  catch(e){ showErr(e.message); }
});
$('#monCorrBtn').addEventListener('click', async ()=>{
  try{
    const r=await api('/api/monitoreo/correcciones');
    const start=$('#monStart').value, end=$('#monEnd').value;
    const list=(r.correcciones||[]).filter(c=>(!start||c.date>=start)&&(!end||c.date<=end));
    $('#monCorrList').innerHTML = !list.length ? '<p class="muted">Sin correcciones en ese rango.</p>'
      : '<div class="table-wrap"><table><thead><tr><th>Cuándo</th><th>Promotor</th><th>Fecha / Periodo</th><th>Campo</th><th>Antes</th><th>Ahora</th><th>Por</th></tr></thead><tbody>'
      + list.map(c=>'<tr><td>'+esc(String(c.created_at||'').slice(0,16).replace('T',' '))+'</td><td>'+esc(c.employee_name||'')+'</td><td>'+fmtDate(c.date)+' '+esc(c.period_start)+'</td><td>'+esc(c.field)+'</td><td>'+esc(c.old_value==null?'—':c.old_value)+'</td><td>'+esc(c.new_value==null?'—':c.new_value)+'</td><td>'+esc(c.changed_by||'')+'</td></tr>').join('')
      + '</tbody></table></div>';
  }catch(e){ showErr(e.message); }
});
async function loadMonitoreoConfig(){
  try{
    const r=await api('/api/monitoreo/config');
    $('#monCfgDur').value=r.config.duration_min;
    $('#monCfgTol').value=r.config.tolerance_min;
    $('#monCfgDurLabel').textContent=r.config.duration_min;
  }catch(e){ /* la configuración es secundaria si falla la carga */ }
  renderMonToggles();
}
function renderMonToggles(){
  const box=$('#monEmpToggles'); if(!box) return;
  if(!employees.length){ box.innerHTML='<p class="muted">Aún no hay empleados.</p>'; return; }
  box.innerHTML=employees.map(e=>'<label style="display:flex;align-items:center;gap:10px;font-weight:600;margin:8px 0;cursor:pointer"><input type="checkbox" style="width:auto" data-mon-toggle="'+e.id+'" '+(e.monitoreo_enabled?'checked':'')+'> '+esc(e.name)+' <span class="muted small">'+esc(e.store||'')+'</span></label>').join('');
}
$('#monEmpToggles').addEventListener('change', async e=>{
  const cb=e.target.closest('input[data-mon-toggle]'); if(!cb) return;
  try{
    await api('/api/employees/'+cb.dataset.monToggle+'/monitoreo/activo',{method:'POST', body:JSON.stringify({enabled:cb.checked})});
    showOk('Monitoreo '+(cb.checked?'activado':'desactivado')+' para ese promotor.');
    loadEmployees();
  }catch(err){ showErr(err.message); cb.checked=!cb.checked; }
});
$('#monCfgSaveBtn').addEventListener('click', async ()=>{
  const d=Number($('#monCfgDur').value), t=Number($('#monCfgTol').value);
  try{
    const r=await api('/api/monitoreo/config',{method:'PUT', body:JSON.stringify({duration_min:d, tolerance_min:t})});
    $('#monCfgDurLabel').textContent=r.config.duration_min;
    showOk('Configuración del monitoreo guardada: conteo de '+r.config.duration_min+' min, tolerancia de '+r.config.tolerance_min+' min.');
  }catch(e){ showErr(e.message); }
});

/* ---------- inicio ---------- */
init();
