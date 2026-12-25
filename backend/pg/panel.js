'use strict';
const $=id=>document.getElementById(id);
const statusNames={pending:'Возможная',confirmed:'Принята',declined:'Отклонена',withdrawn:'Отозвана',expired:'Истекла',completed:'Завершена',cancelled:'Отменена'};
for(const [value,label] of Object.entries(statusNames))$('status').add(new Option(label,value));
let token='',people=[],meetings=[],settings,editing,timeout;
function idle(){
  clearTimeout(timeout);
  if(token) timeout=setTimeout(()=>location.reload(),1800000);
}
const show=message=>$('info').textContent=message;
function logout(){token='';$('main').hidden=true;$('login').hidden=false;}
async function api(path,data,method=data?'POST':'GET'){
  const r=await fetch('/admin/api/'+path,{method,headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:data instanceof File?data:JSON.stringify(data)});
  if(r.status===401)logout();
  if(r.ok)idle();
  if(r.status===204)return;
  const result=await r.json();
  if(!r.ok)throw Error(result.error.message);
  return result;
}
const run=fn=>async event=>{
  event?.preventDefault();show('');
  try{await fn();}catch(e){show(e.message);}
};
function button(label,fn){
  const b=document.createElement('button');b.textContent=label;b.onclick=run(fn);return b;
}
function table(id,headers,items){
  const t=$(id);t.replaceChildren();
  for(const row of [headers,...items]){
    const tr=t.insertRow();
    for(const value of row)tr.insertCell().append(value??'');
  }
}
const matches=(text,id)=>text.toLowerCase().includes($(id).value.trim().toLowerCase());
async function access(email,action){
  if(['revoke','block'].includes(action)&&!confirm('Закрыть доступ и отменить будущие встречи участника '+email+'?'))return;
  await api('participants',{email,action});await page('people');
}
function users(){
  table('users',['Почта','Регистрация','Допуск','Блокировка'],people.filter(p=>matches(p.email+' '+(p.full_name||''),'filter')).map(p=>[
    p.email,p.completed?p.full_name:p.id?'Анкета не заполнена':'Нет аккаунта',
    button(p.enabled?'Отозвать':'Вернуть',()=>access(p.email,p.enabled?'revoke':'grant')),
    button(p.blocked?'Разблокировать':'Заблокировать',()=>access(p.email,p.blocked?'unblock':'block'))]));
}
const msk=t=>new Date(Date.parse(t)+10800000).toISOString().slice(0,16);
function bookings(){
  table('bookings',['№','Время','Стол','Пара','Тема','Статус','Причина',''],meetings.filter(m=>
    matches(m.person_a+' '+m.person_b,'person')&&msk(m.starts_at).startsWith($('day').value)&&(!$('desk').value||m.table_id===$('desk').value)&&
    (!$('status').value||m.status===$('status').value)).map(m=>[
      m.id,msk(m.starts_at).replace('T',' '),m.table_id,m.person_a+' / '+m.person_b,m.topic,statusNames[m.status],m.reason,
      ['pending','confirmed'].includes(m.status)&&Date.parse(m.starts_at)>Date.now()?button('Отменить',async()=>{
        const reason=prompt('Причина отмены для участников');
        if(reason){await api('cancel',{id:m.id,version:m.version,reason});await page('meet');}
      }):'']));
}
async function page(name){
  document.querySelectorAll('section').forEach(s=>s.hidden=s.id!==name);
  if(name==='people'){people=await api('participants');users();}
  if(name==='meet'){meetings=await api('meetings');bookings();}
  if(name==='forum'){
    settings=await api('forum');
    for(const e of $('settings').elements)if(e.name){
      const v=settings[e.name];
      if(e.name==='draft')e.checked=v;
      else if(e.name==='closed')e.value=v.map(x=>msk(x.startsAt).replace('T',' ')+' '+(x.table||'')).join('\n');
      else e.value=e.name==='closeAt'&&v?msk(v):v??'';
    }
  }
  if(name==='content'){
    const kind=$('kind').value;
    $('publish').reset();
    table('records',['Заголовок','',''],(await api(kind)).map(r=>[r.title,
      button('Изменить',()=>{editing=r.id;$('record').value=JSON.stringify(r,null,2);}),
      button('Удалить',async()=>{if(confirm('Удалить запись?')){await api(kind+'/'+r.id,undefined,'DELETE');await page(name);}})]));
  }
}
$('settings').onsubmit=run(async()=>{
  const b={};
  for(const e of $('settings').elements)if(e.name){
    const v=e.value.trim();
    b[e.name]=e.name==='draft'?e.checked:e.type==='number'?(v?Number(v):null):['dates','tables'].includes(e.name)?v.split(',').map(x=>x.trim()):
      e.name==='closeAt'&&v?v+':00+03:00':e.name==='closed'?(v?v.split('\n').map(line=>{
        const [d,t,table]=line.trim().split(/\s+/);return {startsAt:new Date(d+'T'+t+':00+03:00').toISOString(),table};
      }):[]):v;
  }
  await api('forum',b);show('Настройки сохранены');
});
$('publish').onreset=()=>editing=null;
$('publish').onsubmit=run(async()=>{
  await api($('kind').value+(editing?'/'+editing:''),JSON.parse($('record').value),editing?'PUT':'POST');await page('content');
});
$('kind').onchange=run(()=>page('content'));
$('filter').oninput=users;
for(const k of ['desk','person','day','status'])$(k).oninput=bookings;
$('add').onsubmit=run(async()=>{await access($('email').value,'grant');$('email').value='';});
$('upload').onsubmit=run(async()=>{
  const r=await api('import',$('file').files[0]);await page('people');
  show('Добавлено '+r.added+'. Строки с ошибками '+(r.errors.join(', ')||'—')+'. Дубли '+(r.duplicates.join(', ')||'—'));
});
$('login').onsubmit=run(async()=>{
  const key=$('key').value;$('key').value='';
  const r=await api('login',{key});token=r.token;idle();
  $('login').hidden=true;$('main').hidden=false;$('local').hidden=!r.local;await page('people');
});
$('exit').onclick=run(async()=>{try{await api('logout',{});}finally{location.reload();}});
for(const b of document.querySelectorAll('[data-page]'))b.onclick=run(()=>page(b.dataset.page));
