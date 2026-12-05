'use strict';
const $=id=>document.getElementById(id);
const hex=(n,w=2)=>n.toString(16).toUpperCase().padStart(w,'0');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const logLines=[], report=[];
function log(s){logLines.push((performance.now()/1000).toFixed(3)+' '+s);if(logLines.length>3000)logLines.shift()}
function status(s,c=''){$('status').textContent=s;$('status').className=c}
const note=s=>{report.push(new Date().toLocaleTimeString()+'  '+s);if(report.length>1000)report.shift()};

/* ---------- адаптер (Bluetooth / USB через Web Serial) ---------- */
let link=null, rx='', waiter=null, closeSerial=null;
function onText(t){rx+=t;const i=rx.indexOf('>');if(i>=0&&waiter){const r=rx.slice(0,i);rx='';waiter(r);waiter=null}}
function lost(){link=null;$('bConnect').hidden=false;status('Зв’язок з адаптером втрачено. Натисніть «Підключити».','bad')}
async function cmd(c,timeout=4000){
  if(!link)throw Error('Спочатку натисніть «Підключити»');
  rx='';log('→ '+c);
  const p=new Promise((res,rej)=>{const t=setTimeout(()=>{waiter=null;rej(Error('Адаптер не відповідає'))},timeout);waiter=v=>{clearTimeout(t);res(v)}});
  p.catch(()=>{});
  try{await link.write(c+'\r')}catch(e){log('! '+e.message);lost();throw Error('Зв’язок з адаптером втрачено. Натисніть «Підключити».')}
  const lines=(await p).split(/[\r\n]+/).map(s=>s.trim()).filter(s=>s&&s!==c);
  log('← '+lines.join(' | '));return lines;
}
async function at(c){const r=await cmd(c);if(r.includes('?'))throw Error('Адаптер не підтримує команду '+c);return r}
async function serialLink(){
  if(!navigator.serial)throw Error('Відкрийте сторінку в свіжому Chrome');
  if(closeSerial){const close=closeSerial;closeSerial=null;await close()}
  const port=await navigator.serial.requestPort();
  await port.open({baudRate:38400});
  const w=port.writable.getWriter(), rd=port.readable.getReader(), dec=new TextDecoder();
  let closed=false;
  (async()=>{try{for(;;){const{value,done}=await rd.read();if(done)break;onText(dec.decode(value))}}catch(e){log('! '+e.message)}if(!closed)lost()})();
  closeSerial=async()=>{closed=true;for(const f of [()=>rd.cancel(),()=>rd.releaseLock(),()=>w.abort(),()=>w.releaseLock(),()=>port.close()])try{await f()}catch(e){log('! '+e.message)}};
  return{write:s=>w.write(new TextEncoder().encode(s))};
}
async function connect(){
  link=null;status('Підключення…');
  link=await (window.demoLink?demoLink(onText):serialLink());
  await cmd('ATZ',6000);await sleep(300);
  for(const c of ['ATE0','ATL0','ATPBC001','ATSPB','ATH1','ATS0','ATCAF0','ATCFC0','ATAT0','ATST0F','ATAL'])await at(c);
  const volt=(await cmd('ATRV')).join(' ');
  $('bConnect').hidden=true;status('Підключено · '+volt+(window.demoLink?' · ДЕМО, дані вигадані':''),'ok');
}

// рядки "IIIDDDD..." -> байти кадрів
const frames=lines=>lines.filter(l=>/^[0-9A-F]{5,19}$/i.test(l)&&l.length%2===1).map(l=>l.slice(3).match(/../g).map(h=>parseInt(h,16)));
// count: скільки кадрів чекати. Блок повторює відповідь на відкриття каналу, доки не отримає
// параметри, тому без цієї цифри адаптер повертає керування запізно.
let countOk=true;
async function send(bytes,count){
  const got=await rawSend(bytes,count);
  if(got.some(f=>f.length===1&&f[0]===0xA3))got.push(...await rawSend([0xA1,0x0F,0xBF,0xFF,0x32,0xFF]));
  return got;
}
async function rawSend(bytes,count){
  const c=bytes.map(b=>hex(b)).join('');
  if(count&&countOk){
    const r=await cmd(c+count);
    if(!r.includes('?'))return frames(r);
    countOk=false;
  }
  return frames(await cmd(c));
}

/* ---------- VW TP 2.0 ---------- */
class Channel{
  constructor(dest){this.dest=dest;this.tx=0;this.rxSeq=0}
  async open(){
    await at('ATSH200');await at('ATCRA'+hex(0x200+this.dest,3));
    const r=(await send([this.dest,0xC0,0x00,0x10,0x00,0x03,0x01],1)).find(f=>f[1]===0xD0);
    if(!r)return false;
    await at('ATSH'+hex(r[4]|(r[5]<<8),3));await at('ATCRA'+hex(r[2]|(r[3]<<8),3));
    const p=await send([0xA0,0x0F,0xBF,0xFF,0x32,0xFF],1);
    if(!p.some(f=>f[0]===0xA1))throw Error('Блок не підтвердив параметри каналу');
    return true;
  }
  async request(data){
    const payload=[0,data.length,...data];
    let got=[], resend=false, interim=false;
    // 9x = блок ще не готовий прийняти запит: забрати його дані й повторити
    const transmit=async()=>{
      for(let i=0;i<payload.length;i+=7){
        const last=i+7>=payload.length;
        // 10 89: чекаємо рівно ACK і один кадр відповіді
        got=await send([(last?0x10:0x20)|this.tx,...payload.slice(i,i+7)],data[0]===0x10?2:0);
        const busy=got.find(f=>(f[0]>>4)===9);
        if(busy){this.tx=busy[0]&15;resend=true;return}
        this.tx=(this.tx+1)&15;
      }
      resend=false;
    };
    await transmit();
    let buf=[], need=null, idle=0;
    const end=Date.now()+12000;
    while(Date.now()<end){
      let ackDue=false,fresh=false;
      for(const f of got){
        const op=f[0]>>4, seq=f[0]&15;
        if(f[0]===0xA8)throw Error('Блок закрив канал');
        if(op>3)continue;
        if(!(op&2))ackDue=true;               // 0x0n, 0x1n чекають ACK
        if(seq!==this.rxSeq)continue;          // повтор кадру
        this.rxSeq=(seq+1)&15;idle=0;
        let d=f.slice(1);
        if(need===null){interim=!!(d[0]&0x80);need=((d[0]<<8)|d[1])&0x7FFF;d=d.slice(2)}
        buf.push(...d);
        if(op&1){                              // останній кадр повідомлення
          const msg=buf.slice(0,need);
          const pending=msg[0]===0x7F&&msg[2]===0x78;
          if(pending){buf=[];need=null;continue}
          if(msg[0]===0x5A&&msg.length>8&&!this.ident)this.ident=msg;
          got=await send([0xB0|this.rxSeq]);
          const mine=!resend&&!interim&&(msg[0]===data[0]+0x40||(msg[0]===0x7F&&msg[1]===data[0]));
          if(mine){await this.drain(got);return msg}
          buf=[];need=null;ackDue=false;fresh=true;   // чуже (додаткове) повідомлення: пропустити
          break;
        }
      }
      if(fresh)continue;
      if(ackDue)got=await send([0xB0|this.rxSeq]);
      else if(resend&&idle>=2){idle=0;await transmit()}
      else{ if(++idle>8)break; got=await send([0xA3]) }
    }
    throw Error('Блок не відповів на запит');
  }
  // забрати зайві кадри, щоб не збився лічильник
  async drain(got){
    for(let n=0;n<10;n++){
      let ack=false;
      for(const f of got){
        if((f[0]>>4)>3)continue;
        if(!((f[0]>>4)&2))ack=true;
        if((f[0]&15)===this.rxSeq)this.rxSeq=(this.rxSeq+1)&15;
      }
      if(!ack)return;
      got=await send([0xB0|this.rxSeq]);
    }
  }
  async kwp(data){
    const m=await this.request(data);
    if(m[0]===0x7F){const e=Error('Блок відхилив запит (код 0x'+hex(m[2])+')');e.nrc=m[2];throw e}
    if(m[0]!==data[0]+0x40)throw Error('Неочікувана відповідь');
    return m;
  }
  async close(){try{await send([0xA8])}catch(e){log('! '+e.message)}}
}
async function withModule(dest,fn){
  let ch=new Channel(dest), ok=false;
  for(let n=0;n<2&&!ok;n++){
    ch=new Channel(dest);
    try{ok=await ch.open()}catch(e){if(!link||n)throw e;log('! '+e.message)}
  }
  if(!ok)throw Error('Блок не відповідає. Увімкніть запалювання.');
  try{await ch.kwp([0x10,0x89]);return await fn(ch)}finally{await ch.close()}
}

/* ---------- декодування ---------- */
const F={
 1:['об/хв',(a,b)=>0.2*a*b],2:['%',(a,b)=>0.002*a*b],3:['°',(a,b)=>0.002*a*b],4:['° ВМТ (+ після, − до)',(a,b)=>(b-127)*0.01*a],
 5:['°C',(a,b)=>a*(b-100)*0.1],6:['В',(a,b)=>0.001*a*b],7:['км/год',(a,b)=>0.01*a*b],8:['',(a,b)=>0.1*a*b],9:['°',(a,b)=>(b-127)*0.02*a],
 12:['Ом',(a,b)=>0.001*a*b],13:['мм',(a,b)=>(b-127)*0.001*a],14:['бар',(a,b)=>0.005*a*b],15:['мс',(a,b)=>0.01*a*b],
 18:['мбар',(a,b)=>0.04*a*b],19:['л',(a,b)=>0.01*a*b],20:['%',(a,b)=>a*(b-128)/128],21:['В',(a,b)=>0.001*a*b],22:['мс',(a,b)=>0.001*a*b],
 23:['%',(a,b)=>a*b/256],24:['А',(a,b)=>0.001*a*b],25:['г/с',(a,b)=>b*1.421+a/182],26:['°C',(a,b)=>b-a],27:['°',(a,b)=>Math.abs(b-128)*0.01*a],
 34:['',(a,b)=>(b-128)*0.01*a],33:['%',(a,b)=>a?100*b/a:100*b],35:['л/год',(a,b)=>0.01*a*b],36:['км',(a,b)=>a*2560+b*10],39:['мг/хід',(a,b)=>a*b/256],
 49:['мг/хід',(a,b)=>a*b/40],51:['мг/хід',(a,b)=>a*(b-128)/255],64:['Ом',(a,b)=>a+b]};
function decode(t,a,b){
  const raw=`тип ${t}: ${a}, ${b}`;
  if(t===16)return{v:b.toString(2).padStart(8,'0'),u:'біти',raw};
  if(t===17)return{v:String.fromCharCode(a,b),u:'',raw};
  const f=F[t];if(!f)return{v:a+' / '+b,u:'сирі',raw};
  return{v:String(Math.round(f[1](a,b)*100)/100),u:f[0],raw};
}
function parseGroup(m){const out=[];for(let i=2;i+2<m.length;i+=3)if(m[i]!==0x25)out.push(decode(m[i],m[i+1],m[i+2]));else out.push({v:'—',u:'',raw:'порожньо'});return out}
const KNOWN={16725:'Датчик положення розподвала G40: неправдоподібний сигнал',532:'Напруга живлення (клема 30)',778:'Датчик кута повороту керма G85',1044:'Блок неправильно закодований',1314:'Блок двигуна: перевірте його помилки'};
function dtcName(code){
  const s=String(code).padStart(5,'0');
  if(code>=16384&&code<=17383)return s+' / P'+String(code-16384).padStart(4,'0')+(KNOWN[code]?' — '+KNOWN[code]:'');
  return s+(KNOWN[code]?' — '+KNOWN[code]:'');
}
function parseDtc(m){const out=[];if(m.length<2+3*m[1])throw Error('Відповідь про помилки неповна');for(let i=0;i<m[1];i++){const j=2+i*3;out.push({code:(m[j]<<8)|m[j+1],st:m[j+2]})}return out}
const readDtc=async ch=>parseDtc(await ch.kwp([0x18,0x02,0xFF,0x00]));
const ascii=a=>String.fromCharCode(...a.filter(c=>c>=32&&c<127)).replace(/\s+/g,' ').trim();

/* ---------- інтерфейс ---------- */
// блоки, що відповіли на цьому Caddy
const MODULES={0x01:'Двигун',0x03:'ABS / гальма',0x05:'Подушки безпеки',0x07:'Панель приладів',0x09:'Кермо (підсилювач)',0x14:'Імобілайзер',
 0x1F:'CAN-шлюз',0x20:'Бортова мережа',0x21:'Блок комфорту',0x22:'Двері водія',0x23:'Двері пасажира',0x2C:'Клімат'};
const results={};            // dest -> список помилок
let current=null, stop=false, seq=0, running=Promise.resolve();
// нова дія зупиняє попередню і чекає, доки та завершиться
function task(fn){
  const id=++seq;stop=true;
  running=running.then(async()=>{
    if(id!==seq)return;
    stop=false;
    try{await fn()}catch(e){status(e.message,'bad');log('! '+e.message)}
    $('bScan').textContent='Перевірити помилки всіх блоків';$('bScan').dataset.on='';
    $('bMain').textContent='Показати параметри';$('bMain').dataset.on='';
  });
  return running;
}
function el(tag,text,cls){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;return e}

function renderList(){
  $('mods').replaceChildren(...Object.entries(MODULES).map(([d,name])=>{
    const dest=+d, r=results[dest], b=el('button','','mod');
    const info=r===undefined?['›','mut']:r===null?['не прочитано','warn']:r.length?['помилок: '+r.length,'bad']:['без помилок','ok'];
    b.append(el('span',name),el('span',info[0],info[1]));b.onclick=()=>openModule(dest);return b;
  }));
}
function showDtc(list){
  if(list===undefined){$('dtcs').replaceChildren(el('div','Читаю…','mut'));$('bClr').disabled=true;return}
  $('dtcs').replaceChildren(...(!list?[el('div','Помилки не прочитано','warn')]:list.length?list.map(d=>el('div',dtcName(d.code),'dtc bad')):[el('div','Помилок немає','ok')]));
  $('bClr').disabled=!list||!list.length;
}
function remember(dest,list){
  results[dest]=list;renderList();
  note(MODULES[dest]+': '+(list===null?'помилки не прочитано':list.map(d=>dtcName(d.code)+' (статус 0x'+hex(d.st)+')').join('; ')||'помилок немає'));
}
async function readModule(dest){
  status(MODULES[dest]+': читаю помилки…');
  await withModule(dest,async ch=>{
    if(current===dest){
      try{await ch.kwp([0x1A,0x9B])}catch(e){if(!link)throw e;log('! '+e.message)}
      if(ch.ident)$('modIdent').textContent=ascii(ch.ident.slice(2));
    }
    const list=await readDtc(ch);remember(dest,list);if(current===dest)showDtc(list);
  });
}
function openModule(dest){
  current=dest;
  $('list').hidden=true;$('detail').hidden=false;scrollTo(0,0);
  $('modName').textContent=MODULES[dest];$('modIdent').textContent='';$('vals').replaceChildren();
  $('bMain').hidden=dest!==1;showDtc(results[dest]);
  task(async()=>{
    try{await readModule(dest)}catch(e){remember(dest,null);if(current===dest)showDtc(null);throw e}
    status('Готово','ok');
  });
}
async function scan(){
  $('bScan').textContent='Зупинити';$('bScan').dataset.on='1';
  for(const d of Object.keys(MODULES)){
    if(stop)return status('Перевірку зупинено');
    try{await readModule(+d)}catch(e){if(!link)throw e;remember(+d,null);log('! '+e.message)}
  }
  const bad=Object.values(results).filter(r=>r&&r.length).length, unread=Object.values(results).filter(r=>r===null).length;
  status(`Перевірено. Блоків з помилками: ${bad}`+(unread?`, не прочитано: ${unread}`:''),bad||unread?'bad':'ok');
}
async function clearDtc(){
  const dest=current;
  status('Стираю помилки…');
  await withModule(dest,async ch=>{
    await ch.kwp([0x14,0xFF,0x00]);
    const list=await readDtc(ch);remember(dest,list);showDtc(list);
    status(list.length?'Помилка лишилась: несправність є зараз':'Помилки стерто',list.length?'bad':'ok');
  });
}

/* ---------- параметри ---------- */
const LABELS={1:['Оберти','Подача палива','Поле 3 (тривалість)','Охолодна рідина'],
 4:['Оберти','Початок впорскування','Тривалість впорскування','Синхронізація розподвала'],
 13:['Корекція, циліндр 1','Корекція, циліндр 2','Корекція, циліндр 3','Корекція, циліндр 4']};
async function params(dest,groups){
  const shown={}, last={};
  let fails=0;
  $('vals').replaceChildren();
  while(!stop){
    try{
      await withModule(dest,async ch=>{
        while(!stop){
          for(const g of groups){
            if(stop)break;
            let v;
            try{v=parseGroup(await ch.kwp([0x21,g])).filter(x=>x.raw!=='порожньо')}
            catch(e){if(!e.nrc)throw e;v=null}
            fails=0;
            if(v&&dest===1&&g===4)for(const i of [2,3])if(v[i]&&v[i].raw.startsWith('тип 34:'))v[i].u='°';
            shown[g]=v?v.map((x,i)=>({...x,label:(dest===1&&LABELS[g]&&LABELS[g][i])||`Група ${g}, поле ${i+1}`})).slice(0,dest===1&&LABELS[g]?4:8)
                      :[{label:'Група '+g,v:'немає',u:''}];
            if(v&&(!last[g]||Date.now()-last[g]>3000)){last[g]=Date.now();note(`${MODULES[dest]} група ${g}: `+v.map(x=>x.v+' '+x.u+' ['+x.raw+']').join(' | '))}
            if(stop)break;
            $('vals').replaceChildren(...groups.flatMap(n=>shown[n]||[]).map(it=>{const d=el('div','','v');d.append(el('span',it.label,'mut'),el('b',it.v+' '+it.u));return d}));
            status('Параметри оновлюються','ok');
          }
          await sleep(100);
        }
      });
    }catch(e){
      if(!link||++fails>4)throw e;
      log('! '+e.message);status('Відновлюю зв’язок із блоком…');await sleep(500);
    }
  }
  status('Зупинено');
}
const halt=()=>task(async()=>status('Зупинено'));

/* ---------- кнопки ---------- */
$('bConnect').onclick=()=>task(connect);
$('bScan').onclick=()=>$('bScan').dataset.on?halt():task(scan);
$('bBack').onclick=()=>{current=null;$('detail').hidden=true;$('list').hidden=false;halt()};
$('bRead').onclick=()=>{const d=current;task(async()=>{await readModule(d);status('Готово','ok')})};
$('bClr').onclick=()=>{if(confirm('Стерти помилки блока «'+MODULES[current]+'»?'))task(clearDtc)};
$('bMain').onclick=()=>{
  if($('bMain').dataset.on)return halt();
  task(()=>{$('bMain').textContent='Зупинити';$('bMain').dataset.on='1';return params(1,[1,4,13])});
};
$('bGroup').onclick=()=>{const d=current,g=Math.min(255,Math.max(1,Math.trunc(+$('grp').value)||1));$('grp').value=g;task(()=>params(d,[g]))};
$('bStop').onclick=halt;
$('bSave').onclick=()=>{const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob(['ЗВІТ\n'+report.join('\n')+'\n\nЖУРНАЛ\n'+logLines.join('\n')],{type:'text/plain'}));
  a.download='caddy-zvit.txt';a.click();setTimeout(()=>URL.revokeObjectURL(a.href),10000)};
renderList();
if('serviceWorker' in navigator&&location.protocol==='https:')navigator.serviceWorker.register('sw.js');
