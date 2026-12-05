'use strict';
const $=id=>document.getElementById(id);
const hex=(n,w=2)=>n.toString(16).toUpperCase().padStart(w,'0');
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const logLines=[], report=[];
function log(s){logLines.push((performance.now()/1000).toFixed(3)+' '+s);if(logLines.length>3000)logLines.shift();const p=$('log');p.textContent=logLines.slice(-150).join('\n');p.scrollTop=p.scrollHeight}
function status(s,c=''){$('status').textContent=s;$('status').className=c}

/* ---------- транспорт ---------- */
let link=null, rx='', waiter=null;
function onText(t){rx+=t;const i=rx.indexOf('>');if(i>=0&&waiter){const r=rx.slice(0,i);rx='';waiter(r);waiter=null}}
async function cmd(c,timeout=4000){
  if(!link)throw Error('Спочатку підключіть адаптер');
  rx='';log('→ '+c);
  const p=new Promise((res,rej)=>{const t=setTimeout(()=>{waiter=null;rej(Error('Адаптер не відповідає'))},timeout);waiter=v=>{clearTimeout(t);res(v)}});
  p.catch(()=>{});
  await link.write(c+'\r');
  const lines=(await p).split(/[\r\n]+/).map(s=>s.trim()).filter(s=>s&&s!==c);
  log('← '+lines.join(' | '));return lines;
}
async function at(c){const r=await cmd(c);if(r.includes('?'))throw Error('Адаптер не підтримує команду «'+c+'». Потрібен якісніший ELM327/STN.');return r}

let closeSerial=null;
async function serialLink(){
  if(!navigator.serial)throw Error('Цей браузер не вміє Web Serial. Відкрийте в Chrome (свіжа версія).');
  if(closeSerial){await closeSerial();closeSerial=null}
  const port=await navigator.serial.requestPort();
  await port.open({baudRate:+$('baud').value});
  const w=port.writable.getWriter(), rd=port.readable.getReader(), dec=new TextDecoder();
  (async()=>{try{for(;;){const{value,done}=await rd.read();if(done)break;onText(dec.decode(value))}}catch(e){log('! '+e.message)}link=null;status('Зв’язок з адаптером втрачено','bad')})();
  closeSerial=async()=>{for(const f of [()=>rd.cancel(),()=>rd.releaseLock(),()=>w.abort(),()=>w.releaseLock(),()=>port.close()])try{await f()}catch(e){log('! '+e.message)}};
  return{write:s=>w.write(new TextEncoder().encode(s))};
}
async function bleLink(){
  if(!navigator.bluetooth)throw Error('Цей браузер не вміє Web Bluetooth.');
  const u=n=>'0000'+n+'-0000-1000-8000-00805f9b34fb';
  const services=[u('fff0'),u('ffe0'),u('18f0'),'e7810a71-73ae-499d-8c15-faa9aef0c3f2'];
  const dev=await navigator.bluetooth.requestDevice({acceptAllDevices:true,optionalServices:services});
  const gatt=await dev.gatt.connect();
  let wr,nt;
  for(const s of await gatt.getPrimaryServices()){
    const cs=await s.getCharacteristics();
    const n=cs.find(c=>c.properties.notify||c.properties.indicate), w=cs.find(c=>c.properties.write||c.properties.writeWithoutResponse);
    if(n&&w){nt=n;wr=w;break}
  }
  if(!wr)throw Error('Не знайдено канал даних BLE на цьому адаптері');
  const dec=new TextDecoder();
  nt.addEventListener('characteristicvaluechanged',e=>onText(dec.decode(e.target.value)));
  await nt.startNotifications();
  dev.addEventListener('gattserverdisconnected',()=>{link=null;status('Bluetooth відключився','bad')});
  return{write:async s=>{const b=new TextEncoder().encode(s);for(let i=0;i<b.length;i+=20){const part=b.slice(i,i+20);
    if(wr.properties.write)await wr.writeValueWithResponse(part);else await wr.writeValueWithoutResponse(part)}}};
}

async function connect(factory){
  link=null;status('Підключення…');
  link=await factory();
  await cmd('ATZ',6000);await sleep(300);
  await at('ATE0');await at('ATL0');
  const id=(await at('ATI')).join(' '), volt=(await cmd('ATRV')).join(' ');
  $('adapter').textContent='Адаптер: '+id+' · напруга бортмережі: '+volt;
  mode='';status('Підключено. Увімкніть запалювання.','ok');
}

/* ---------- режими адаптера ---------- */
let mode='';
async function modeTp(){
  if(mode==='tp')return;
  mode='';
  for(const c of ['ATPBC001','ATSPB','ATH1','ATS0','ATCAF0','ATCFC0','ATAT0','ATST0F','ATAL'])await at(c);
  mode='tp';
}
async function modeObd(){
  if(mode==='obd')return;
  for(const c of ['ATD','ATE0','ATL0','ATSP6','ATH0','ATS0','ATCAF1','ATCFC1','ATAT1','ATSTFF','ATSH7DF','ATCRA7E8'])await at(c);
  mode='obd';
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
    await modeTp();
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
  const ch=new Channel(dest);
  if(!await ch.open())throw Error('Блок 0x'+hex(dest)+' не відповідає. Запалювання увімкнене?');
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
const KNOWN={532:'Напруга живлення (клема 30)',778:'Датчик кута повороту керма G85',1044:'Блок неправильно закодований',1314:'Блок двигуна: перевірте його помилки'};
function dtcName(code){
  const s=String(code).padStart(5,'0');
  if(code>=16384&&code<=17383)return s+' / P'+String(code-16384).padStart(4,'0');
  return s+(KNOWN[code]?' — '+KNOWN[code]:'');
}
function parseDtc(m){const out=[];if(m.length<2+3*m[1])throw Error('Відповідь про помилки неповна');for(let i=0;i<m[1];i++){const j=2+i*3;out.push({code:(m[j]<<8)|m[j+1],st:m[j+2]})}return out}
const readDtc=async ch=>parseDtc(await ch.kwp([0x18,0x02,0xFF,0x00]));
const ascii=a=>String.fromCharCode(...a.filter(c=>c>=32&&c<127)).replace(/\s+/g,' ').trim();

/* ---------- інтерфейс ---------- */
const NAMES={0x01:'Двигун',0x02:'Коробка передач',0x03:'ABS / гальма',0x05:'Подушки безпеки',0x07:'Панель приладів',0x09:'Електропідсилювач керма',0x14:'Імобілайзер',0x1F:'CAN-шлюз',0x20:'Бортова мережа',0x21:'Блок комфорту',0x22:'Двері водія',0x23:'Двері пасажира'};
let current=null, stop=false, busy=false;
async function task(fn){
  if(busy){status('Зачекайте або натисніть «Стоп»','bad');return}
  busy=true;stop=false;
  try{await fn()}catch(e){status(e.message,'bad');log('! '+e.message)}
  busy=false;
}
function el(tag,text,cls){const e=document.createElement(tag);e.textContent=text;if(cls)e.className=cls;return e}
function cards(box,items){box.replaceChildren(...items.map(it=>{const d=el('div','','v');d.append(el('span',it.label,'mut'),el('b',it.v+' '+it.u),el('span',it.raw||'','mut'));return d}))}
function note(s){report.push(new Date().toLocaleTimeString()+'  '+s)}

async function scan(list){
  $('mods').replaceChildren();$('modCard').hidden=true;
  let found=0;
  for(const dest of list){
    if(stop)break;
    if(!link)throw Error('Зв’язок з адаптером втрачено. Підключіться знову.');
    status(`Пошук блоків: 0x${hex(dest)}, знайдено ${found}`);
    const ch=new Channel(dest);
    try{
      if(!await ch.open())continue;
      let ident='',dtc=null;
      try{await ch.kwp([0x10,0x89]);
        try{ident=ascii((await ch.kwp([0x1A,0x9B])).slice(2))}catch(e){log('! '+e.message)}
        try{dtc=await readDtc(ch)}catch(e){log('! '+e.message)}
      }finally{await ch.close()}
      found++;
      const name=`${NAMES[dest]||'Блок'} (0x${hex(dest)})`;
      const info=dtc===null?'помилки не прочитано':'помилок: '+dtc.length;
      const b=el('button',`${name} · ${info}\n${ident}`,'mod');b.style.whiteSpace='pre-line';
      b.onclick=()=>{current={dest,name};document.querySelectorAll('.mod').forEach(x=>x.classList.remove('sel'));b.classList.add('sel');
        $('modCard').hidden=false;$('modName').textContent=name;$('bCheck').hidden=dest!==1;$('modIdent').textContent=ident;$('vals').replaceChildren();$('allOut').hidden=true;showDtc(dtc)};
      $('mods').append(b);
      if(dest===1){b.click();}
      note(`${name} ${ident} | ${info} ${(dtc||[]).map(d=>dtcName(d.code)).join('; ')}`);
    }catch(e){log(`! 0x${hex(dest)}: ${e.message}`)}
  }
  status(found?`Знайдено блоків: ${found}. Натисніть на блок.`:'Жоден блок не відповів. Перевірте запалювання й адаптер.',found?'ok':'bad');
}
function showDtc(list){
  if(list===null){$('dtcs').replaceChildren(el('div','Натисніть «Прочитати помилки»','mut'));return}
  $('dtcs').replaceChildren(...(list.length?list.map(d=>el('div',`${dtcName(d.code)} · статус 0x${hex(d.st)}`,'bad')):[el('div','Помилок немає','ok')]));
}
async function live(){
  const seen=$('grp'), seenVals={};
  await withModule(current.dest,async ch=>{
    while(!stop){
      const g=Math.min(255,Math.max(1,+seen.value||1));
      try{const values=parseGroup(await ch.kwp([0x21,g]));
        const text=values.map(x=>x.v+' '+x.u+' ['+x.raw+']').join(' | ');
        if(!seenVals[g]||Date.now()-seenVals[g]>3000){seenVals[g]=Date.now();note(`${current.name} група ${g}: ${text}`)}
        cards($('vals'),values.map((x,i)=>({...x,label:`Група ${g}, поле ${i+1}`})));status('Живі дані. «Стоп» — зупинити.','ok')}
      catch(e){if(!e.nrc)throw e;$('vals').replaceChildren(el('div','Групи '+g+' немає','mut'))}
      await sleep(150);
    }
  });
  status('Зупинено');
}
const LABELS={1:['Оберти','Подача палива','Поле 3 (тривалість)','Охолодна рідина'],
 4:['Оберти','Початок впорскування','Тривалість впорскування','Синхронізація розподвала'],
 13:['Корекція, циліндр 1','Корекція, циліндр 2','Корекція, циліндр 3','Корекція, циліндр 4']};
async function check(){
  const last={}, shown={};
  let fails=0;
  while(!stop){
    try{
      await withModule(current.dest,async ch=>{
        while(!stop){
          for(const g of [1,4,13]){
            if(stop)break;
            let v;
            try{v=parseGroup(await ch.kwp([0x21,g])).slice(0,4)}
            catch(e){if(!e.nrc)throw e;shown[g]=[{label:'Група '+g,v:'немає',u:''}];continue}
            if(g===4)for(const i of [2,3])if(v[i]&&v[i].raw.startsWith('тип 34:'))v[i].u='°';
            shown[g]=v.map((x,i)=>({...x,label:LABELS[g][i]}));fails=0;
            if(!last[g]||Date.now()-last[g]>3000){last[g]=Date.now();note(`${current.name} група ${g}: `+v.map(x=>x.v+' '+x.u+' ['+x.raw+']').join(' | '))}
            cards($('vals'),[1,4,13].flatMap(n=>shown[n]||[]));status('Перевірка двигуна триває. «Стоп» — зупинити.','ok');
          }
        }
      });
    }catch(e){
      if(!link||e.nrc||++fails>4)throw e;
      log('! '+e.message+' — перепідключаю блок');status('Зв’язок із блоком перервався, відновлюю…');await sleep(500);
    }
  }
  status('Зупинено. Натисніть «Зберегти звіт».','ok');
}
async function allGroups(){
  const out=$('allOut');out.hidden=false;out.textContent='';
  await withModule(current.dest,async ch=>{
    for(let g=1;g<=255&&!stop;g++){
      status(`Читаю групу ${g}/255`);
      try{const line=`${String(g).padStart(3,'0')}: `+parseGroup(await ch.kwp([0x21,g])).map(x=>x.v+' '+x.u).join(' | ');out.textContent+=line+'\n';note(current.name+' '+line)}
      catch(e){if(!e.nrc)throw e}
    }
  });
  status('Готово','ok');
}

/* ---------- OBD-II ---------- */
async function obd(c){
  const lines=await cmd(c,8000);
  // багатокадрові відповіді мають префікси "0:", "1:"
  const multi=lines.some(l=>/^\d:/.test(l));
  const rows=multi?[lines.filter(l=>/^[0-9A-F]:/i.test(l)).map(l=>l.slice(2)).join('')]:lines;
  return rows.filter(l=>/^([0-9A-F]{2})+$/i.test(l)).map(l=>l.match(/../g).map(h=>parseInt(h,16)));
}
const PIDS=[['0C','Оберти','об/хв',d=>(d[0]*256+d[1])/4],['05','Охолодна рідина','°C',d=>d[0]-40],['0F','Повітря на впуску','°C',d=>d[0]-40],
 ['0D','Швидкість','км/год',d=>d[0]],['04','Навантаження','%',d=>Math.round(d[0]*100/255)],['0B','Тиск у колекторі','кПа',d=>d[0]],
 ['10','Витрата повітря','г/с',d=>(d[0]*256+d[1])/100],['42','Напруга блока','В',d=>(d[0]*256+d[1])/1000]];
async function obdLive(){
  await modeObd();let active=PIDS.slice();
  while(!stop){
    const items=[];
    for(const p of active.slice()){
      if(stop)break;
      const r=(await obd('01'+p[0])).find(f=>f[0]===0x41&&f[1]===parseInt(p[0],16));
      if(r)items.push({label:p[1],v:p[3](r.slice(2)),u:p[2]});else active=active.filter(x=>x!==p);
    }
    if(!items.length){if(!stop)throw Error('Двигун не відповідає на OBD-II');break}
    cards($('obdVals'),items);status('OBD-II: живі дані','ok');await sleep(100);
  }
  status('Зупинено');
}
async function obdDtc(){
  await modeObd();
  const resp=(await obd('03')).filter(f=>f[0]===0x43);
  if(!resp.length)throw Error('Немає відповіді на читання помилок');
  const codes=[];
  for(const f of resp)for(let i=0;i<f[1];i++){const h=f[2+i*2],l=f[3+i*2];if(l===undefined)break;
    codes.push('PCBU'[h>>6]+((h>>4)&3)+hex(h&15,1)+hex(l))}
  $('obdDtc').replaceChildren(...(codes.length?codes.map(c=>el('div',c,'bad')):[el('div','Помилок немає','ok')]));
  note('OBD-II помилки: '+(codes.join(', ')||'немає'));status('Готово','ok');
}

/* ---------- кнопки ---------- */
$('bSerial').onclick=()=>task(()=>connect(serialLink));
$('bBle').onclick=()=>task(()=>connect(bleLink));
$('bDemo').onclick=()=>task(async()=>{await connect(async()=>demoLink(onText));status('ДЕМО: усі дані вигадані','bad')});
$('bScan').onclick=()=>task(()=>scan(Array.from({length:0x7F},(_,i)=>i+1)));
$('bEngine').onclick=()=>task(()=>scan([1]));
$('bStop').onclick=()=>{stop=true};
$('bDtc').onclick=()=>task(()=>withModule(current.dest,async ch=>{const d=await readDtc(ch);showDtc(d);note(current.name+' помилки: '+(d.map(x=>dtcName(x.code)).join('; ')||'немає'));status('Готово','ok')}));
$('bClr').onclick=()=>{if(confirm('Стерти помилки блока «'+current.name+'»? Спершу збережіть звіт.'))task(()=>withModule(current.dest,async ch=>{await ch.kwp([0x14,0xFF,0x00]);showDtc(await readDtc(ch));status('Стирання виконано','ok')}))};
$('bLive').onclick=()=>task(live);
$('bCheck').onclick=()=>task(check);
$('bStop2').onclick=()=>{stop=true};
$('bPrev').onclick=()=>{$('grp').value=Math.max(1,+$('grp').value-1)};
$('bNext').onclick=()=>{$('grp').value=Math.min(255,+$('grp').value+1)};
$('bAll').onclick=()=>task(allGroups);
$('bObd').onclick=()=>task(obdLive);
$('bObdDtc').onclick=()=>task(obdDtc);
$('bObdClr').onclick=()=>{if(confirm('Стерти помилки двигуна через OBD-II?'))task(async()=>{await modeObd();if(!(await obd('04')).some(f=>f[0]===0x44))throw Error('Стирання не підтверджено');status('Помилки стерто','ok')})};
// кнопка «Стоп» потрібна і для OBD
$('bObd').after(Object.assign(el('button','Стоп','d'),{onclick:()=>{stop=true}}));
$('bSave').onclick=()=>{const a=document.createElement('a');
  a.href=URL.createObjectURL(new Blob(['ЗВІТ\n'+report.join('\n')+'\n\nЖУРНАЛ\n'+logLines.join('\n')],{type:'text/plain'}));
  a.download='caddy-zvit.txt';a.click()};
if('serviceWorker' in navigator&&location.protocol==='https:')navigator.serviceWorker.register('sw.js');

/* ---------- симулятор адаптера й авто (демо) ---------- */
function demoLink(out){
  let sh=0,dest=0,txSeq=0,queue=[],obdMode=false,t=0,expired=false,st=200,late=[],n=0,wait=0;
  const mods={1:'DEMO ENGINE',3:'DEMO ABS',0x1F:'DEMO GATEWAY'};
  const line=(id,d)=>hex(id,3)+d.map(x=>hex(x)).join('');
  const str=s=>[...s].map(c=>c.charCodeAt(0));
  function answer(q){
    t++;
    if(q[0]===0x10)return[0x50,q[1]];
    if(q[0]===0x1A)return[0x5A,0x9B,...str(mods[dest])];
    if(q[0]===0x18)return dest===1?[0x58,2,0x41,0x2B,0x23,0x02,0x14,0x23]:[0x58,0];
    if(q[0]===0x14)return[0x54,0xFF,0x00];
    if(q[0]===0x21)return q[1]<=4||q[1]===13?[0x61,q[1],1,40,100+t%10, 5,10,190, 6,100,138, 18,250,100]:[0x7F,0x21,0x31];
    return[0x7F,q[0],0x11];
  }
  // кадри відповіді; блок з 3 кадрів, далі чекає ACK
  function pack(msg,flag=0){const p=[flag,msg.length,...msg],fr=[];for(let i=0,n=0;i<p.length;i+=7,n++){
    const last=i+7>=p.length,op=last?1:(n%3===2?0:2);fr.push([(op<<4)|txSeq,...p.slice(i,i+7)]);txSeq=(txSeq+1)&15}return fr}
  function burst(){const o=[];while(queue.length){const f=queue.shift();o.push(line(0x300,f));if((f[0]>>4)<2)break}return o}
  // як на авто: якщо адаптер мовчить довше 100 мс, блок повторює кадр і закриває канал
  function deadline(o,count){
    if(count)return o.slice(0,+('0x'+count));
    const l=o[o.length-1];
    if(st<100||!l||'01'.indexOf(l[3])<0)return o;
    expired=true;return[...o,l,l,line(0x300,[0xA8])];
  }
  let acc=[];
  function run(c){
    if(c.startsWith('AT')){
      if(c==='ATZ'){obdMode=false;return['ELM327 v1.5 DEMO']}
      if(c.startsWith('ATST'))st=parseInt(c.slice(4),16)*4;
      if(c==='ATI')return['ELM327 v1.5 DEMO'];if(c==='ATRV')return['12.4V'];
      if(c.startsWith('ATSH'))sh=parseInt(c.slice(4),16);
      if(c==='ATSP6')obdMode=true;if(c==='ATSPB')obdMode=false;
      return['OK'];
    }
    const count=!obdMode&&c.length%2?c.slice(-1):'';if(count)c=c.slice(0,-1);
    const b=c.match(/../g).map(h=>parseInt(h,16));
    if(obdMode){
      if(c==='03')return['4301012B'];if(c==='04')return['44'];
      const v={'0C':[0x0D,0x20],'05':[0x7E],'0F':[0x3C],'0D':[0],'04':[0x30],'0B':[0x65],'10':[0x07,0xD0]}[c.slice(2)];
      return v?['41'+c.slice(2)+v.map(x=>hex(x)).join('')]:['NO DATA'];
    }
    if(sh===0x200){dest=b[0];txSeq=0;queue=[];acc=[];late=[];expired=!count;const ok=line(0x200+dest,[0,0xD0,0,3,0x40,7,1]);return mods[dest]?(count?[ok]:Array(11).fill(ok)):['NO DATA']}
    if(expired)return['NO DATA'];
    if(b[0]===0xA1){wait=0;return['NO DATA']}
    if(wait&&++wait>6){expired=true;return[line(0x300,[0xA8])]}
    if(b[0]===0xA3&&late.length){queue=late;late=[];return[line(0x300,[0xA1,0x0F,0x8A,0xFF,0x4A,0xFF]),...burst()]}
    if(b[0]===0xA0||b[0]===0xA3)return[line(0x300,[0xA1,0x0F,0x8A,0xFF,0x4A,0xFF])];
    if(b[0]===0xA8)return[line(0x300,[0xA8])];
    if((b[0]>>4)===0xB)return queue.length?deadline(burst(),count):['NO DATA'];
    const op=b[0]>>4;acc.push(...b.slice(1));
    if(op!==1)return['NO DATA'];
    const q=acc.slice(2,2+acc[1]);acc=[];
    if(late.length)return[line(0x300,[0x90|(b[0]&15)])];
    const early=q[0]===0x18&&dest===3?[...pack([0x58,1],0x80),...pack([0x58],0x80)]:[];
    queue=[...early,...pack(answer(q))];
    if(q[0]===0x1A&&dest===3)queue.push(...pack([0x5A,0x9B,...str('EXTRA PART')]));
    if(q[0]===0x1A&&dest===0x1F)late=pack([0x5A]);
    const out=deadline([line(0x300,[0xB0|((b[0]+1)&15)]),...burst()],count);
    if(!wait&&++n%5===0){wait=1;out.push(line(0x300,[0xA3]))}
    return out;
  }
  return{write:async s=>{const r=run(s.trim());setTimeout(()=>out(r.join('\r')+'\r\r>'),3)}};
}
