import { one, rows, query, transaction, lock } from './database.mjs';
import { fail, check, iso } from './http.mjs';

const halfHour = 1800000;
const active = "status IN ('pending','confirmed')";
export const forum = async (share=false) => (await one('SELECT settings FROM forum WHERE id=1'+(share?' FOR SHARE':''))).settings;
const time = (day,hhmm) => Date.parse(day+'T'+hhmm+':00+03:00');
export function schedule(settings, now=Date.now()) {
  const slots = [];
  for (const day of settings.dates) {
    for (let t=time(day,settings.open);t+halfHour<=time(day,settings.close);t+=halfHour) {
      if (t<=now) continue;
      const startsAt = new Date(t).toISOString();
      const tables = settings.tables.filter(table=>!settings.closed.some(b=>b.startsAt===startsAt && (!b.table || b.table===table)));
      if (tables.length) slots.push({startsAt,tables});
    }
  }
  return slots;
}
const participant = /^[0-9a-f]{32}$/;
export async function pair(a,b,write=false) {
  if (typeof b!=='string' || !participant.test(b) || a===b) fail(404,'MEETING_PEER_NOT_FOUND','Участник недоступен.');
  const found = await rows(`SELECT u.id FROM users u JOIN active_profiles p ON u.id=p.user_id
    WHERE u.id=ANY($1) AND u.account_status='active' AND p.completed=1 ORDER BY u.id`+(write?' FOR UPDATE OF u':''),[a,b]);
  if (found.length!==2) fail(404,'MEETING_PEER_NOT_FOUND','Участник недоступен.');
  if (await one('SELECT 1 FROM blocks WHERE (owner_id=$1 AND peer_id=$2) OR (owner_id=$2 AND peer_id=$1)',a,b))
    fail(403,'BLOCKED','Действие недоступно из-за блокировки.');
}
const pending = (a,b) => one(`SELECT * FROM meetings WHERE status='pending' AND starts_at>$3 AND
  ((requester_id=$1 AND recipient_id=$2) OR (requester_id=$2 AND recipient_id=$1))`,a,b,iso());

export async function expire() {
  const now=Date.now();
  await query(`UPDATE meetings SET status=CASE status WHEN 'pending' THEN 'expired' ELSE 'completed' END,
    actor='system',changed_at=now(),version=version+1
    WHERE (status='pending' AND starts_at<=$1) OR (status='confirmed' AND starts_at<=$2)`,
    [new Date(now).toISOString(),new Date(now-halfHour).toISOString()]);
  await query(`INSERT INTO notices(user_id,meeting_id,version,action)
    SELECT unnest(ARRAY[requester_id,recipient_id]),id,version,'reminder' FROM meetings
    WHERE status='confirmed' AND starts_at>$1 AND starts_at<=$2 ON CONFLICT DO NOTHING`,
    [iso(),new Date(now+900000).toISOString()]);
}
export async function cancelFor(id,reason,actor,pendingPeer=null) {
  await query(`UPDATE meetings SET status='cancelled',reason=$2,actor=$3,changed_at=now(),version=version+1
    WHERE $1 IN (requester_id,recipient_id) AND starts_at>$4 AND ${active}
    AND ($5::text IS NULL OR (status='pending' AND $5 IN (requester_id,recipient_id)))`,[id,reason,actor,iso(),pendingPeer]);
}
function view(m,id) {
  const peerId = m.requester_id===id?m.recipient_id:m.requester_id;
  return {id:m.id,version:m.version,topic:m.topic,message:m.note,reason:m.reason,status:m.status==='pending' && m.starts_at<=iso()?'expired':
      m.status==='confirmed' && Date.parse(m.starts_at)+halfHour<=Date.now()?'completed':m.status,
    outgoing:(m.proposer||m.requester_id)===id,startsAt:m.starts_at,tableId:m.table_id,changedAt:m.changed_at,
    peer:{id:peerId,fullName:m.full_name||(m.removed?'Удалённый пользователь':'Участник недоступен'),
      organization:m.organization||'',hasAvatar:!!m.has_avatar}};
}
export async function list(id,meetingId=null) {
  const data = await rows(`SELECT m.*,p.full_name,p.organization,p.avatar_data IS NOT NULL AS has_avatar,u.account_status='deleted' AS removed
    FROM meetings m JOIN users u ON u.id=CASE WHEN requester_id=$1 THEN recipient_id ELSE requester_id END
    LEFT JOIN active_profiles p ON p.user_id=u.id
    WHERE $1 IN (requester_id,recipient_id) AND ($2::int IS NULL OR m.id=$2) ORDER BY m.starts_at,m.id`,id,meetingId);
  return data.map(m=>view(m,id));
}
export async function availability(id,peerId,editing,settings) {
  await pair(id,peerId);
  const existing = await pending(id,peerId);
  const counter = editing && existing && String(existing.id)===editing && existing.proposer!==id;
  const busy = await rows(`SELECT starts_at,resource FROM resources WHERE starts_at>$1 AND meeting_id<>$2 AND (resource LIKE 'table:%' OR resource=ANY($4))
    UNION ALL SELECT starts_at,'user:'||user_id FROM unavailable WHERE user_id=ANY($3) AND starts_at>$1`,
    iso(),counter?existing.id:0,[id,peerId],['user:'+id,'user:'+peerId]);
  const taken = new Set(busy.map(r=>r.starts_at+r.resource));
  const slots = schedule(settings||await forum()).filter(s=>![id,peerId].some(u=>taken.has(s.startsAt+'user:'+u)))
    .map(s=>({...s,tables:s.tables.filter(n=>!taken.has(s.startsAt+'table:'+n))})).filter(s=>s.tables.length);
  return {slots,durationMinutes:30,pendingMeeting:existing&&!counter?(await list(id,existing.id))[0]:null};
}
export async function personal(id,body) {
  return transaction(async()=>{
    const settings=await forum(true);
    await one('SELECT id FROM users WHERE id=$1 FOR UPDATE',id);
    const choices=schedule(settings).map(s=>s.startsAt);
    if (body) {
      const selected=body.starts;
      check(Array.isArray(selected)&&selected.length>0&&selected.length<=choices.length&&selected.every(t=>choices.includes(t))&&typeof body.close==='boolean','Выберите доступные интервалы.');
      if (body.close) {
        if(await one('SELECT 1 FROM resources WHERE resource=$1 AND starts_at=ANY($2)','user:'+id,selected))
          fail(409,'BUSY','Сначала закройте заявку или отмените встречу.');
        await query('INSERT INTO unavailable SELECT $1,unnest($2::text[]) ON CONFLICT DO NOTHING',[id,selected]);
      } else await query('DELETE FROM unavailable WHERE user_id=$1 AND starts_at=ANY($2)',[id,selected]);
    }
    return {choices,closed:(await rows('SELECT starts_at FROM unavailable WHERE user_id=$1',id)).map(r=>r.starts_at)};
  });
}
async function available(settings,a,b,body,except=0) {
  if(!schedule(settings).some(s=>s.startsAt===body.startsAt && s.tables.includes(body.tableId)))
    fail(409,'MEETING_SLOT_UNAVAILABLE','Выберите свободный слот и стол заново.');
  const collision=await one(`SELECT
    EXISTS(SELECT 1 FROM resources WHERE starts_at=$1 AND resource=ANY($2) AND meeting_id<>$3
      UNION ALL SELECT 1 FROM unavailable WHERE starts_at=$1 AND user_id=ANY($4)) AS busy,
    EXISTS(SELECT 1 FROM resources WHERE starts_at=$1 AND resource=$5 AND meeting_id<>$3) AS taken`,
    body.startsAt,['user:'+a,'user:'+b],except,[a,b],'table:'+body.tableId);
  if(collision.busy) fail(409,'MEETING_PARTICIPANT_BUSY','Выберите другое время.');
  if(collision.taken) fail(409,'MEETING_TABLE_BUSY','Стол занят. Выберите другой стол.');
}
async function checkLimits(settings,a,b) {
  if(settings.outgoing && (await one(`SELECT count(*) n FROM meetings WHERE requester_id=$1 AND
    (created_at AT TIME ZONE 'Europe/Moscow')::date=(now() AT TIME ZONE 'Europe/Moscow')::date`,a)).n>=settings.outgoing)
    fail(409,'DAILY_LIMIT','Достигнут дневной лимит заявок.');
  if(settings.incoming && (await one(`SELECT count(*) n FROM meetings WHERE status='pending' AND starts_at>$2
    AND $1 IN (requester_id,recipient_id) AND proposer<>$1`,b,iso())).n>=settings.incoming)
    fail(409,'INCOMING_LIMIT','У адресата достигнут лимит входящих заявок.');
}

export async function change(id,mid,action,body,admin=null,session=null) {
  try {
    return await transaction(async()=>{
      const context=await one(`SELECT settings,EXISTS(SELECT 1 FROM sessions WHERE token_hash=$1 AND user_id=$2 AND expires_at>$3) valid
        FROM forum WHERE id=1 FOR SHARE`,session,id,Date.now());
      if(!admin&&!context.valid)fail(401,'SESSION_EXPIRED','Сеанс завершён.');
      const settings=context.settings;
      if(!admin&&settings.closeAt&&Date.parse(settings.closeAt)<=Date.now())fail(403,'CLOSED','Доступ к форуму закрыт.');
      const create=action==='create', counter=action==='counter';
      const key=body.clientId, actor=admin?'admin:'+admin:id;
      const payload={mid,action,body};
      if(!admin) {
        check(typeof key==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(key),'Неверный идентификатор запроса.');
        await lock('request:'+id+key);
        const retry=await one('SELECT meeting_id,payload=$3::jsonb AS same FROM meeting_requests WHERE user_id=$1 AND client_id=$2',id,key,payload);
        if(retry) {
          if(!retry.same) fail(409,'REUSED','Этот запрос уже обработан.');
          return {meeting:(await list(id,retry.meeting_id))[0]};
        }
      }
      let target=mid, created=false;
      if(create) {
        const b=body.peerId;
        await pair(id,b,true);
        const prev=await one(`SELECT id,starts_at FROM meetings WHERE status='pending' AND
          ((requester_id=$1 AND recipient_id=$2) OR (requester_id=$2 AND recipient_id=$1)) FOR UPDATE`,id,b);
        const now=iso();
        if(prev && prev.starts_at<=now){
          await query("UPDATE meetings SET status='expired',actor='system',version=version+1,changed_at=now() WHERE id=$1",[prev.id]);
        }
        if(prev && prev.starts_at>now) target=prev.id;
        else {
          check(typeof body.topic==='string' && body.topic.trim() && body.topic.length<=160,'Укажите тему встречи до 160 символов.');
          check(typeof (body.message??'')==='string' && (body.message??'').length<=1000,'Сообщение слишком длинное.');
          await checkLimits(settings,id,b);
          await available(settings,id,b,body);
          const result=await one(`INSERT INTO meetings(requester_id,recipient_id,proposer,client_id,starts_at,table_id,topic,note,status,actor)
            VALUES($1,$2,$1,$3,$4,$5,$6,$7,'pending',$1) RETURNING id`,id,b,key,body.startsAt,body.tableId,body.topic.trim(),(body.message||'').trim());
          target=result.id; created=true;
        }
      } else {
        if(!Number.isSafeInteger(mid)) fail(404,'NOT_FOUND','Встреча не найдена.');
        const meta=await one('SELECT * FROM meetings WHERE id=$1',mid);
        if(!meta || (!admin && ![meta.requester_id,meta.recipient_id].includes(id))) fail(404,'NOT_FOUND','Встреча не найдена.');
        if(counter || action==='accept') await pair(meta.requester_id,meta.recipient_id,true);
        const m=await one('SELECT * FROM meetings WHERE id=$1 FOR UPDATE',mid);
        if(m.version!==body.version || m.starts_at<=iso() || !['pending','confirmed'].includes(m.status))
          fail(409,'STALE','Предложение изменилось или время уже наступило. Обновите встречи.');
        const outgoing=m.proposer===id;
        const allowed=m.status==='pending'?(outgoing?['withdraw']:['accept','decline','counter']):['cancel'];
        if(!(admin?action==='cancel':allowed.includes(action))) fail(403,'FORBIDDEN','Недоступное действие.');
        const reason=String(body.reason||'').trim();
        if(action==='cancel') check(reason.length>0 && reason.length<=500,'Укажите причину отмены до 500 символов.');
        if(counter) {
          check(body.startsAt!==m.starts_at,'Выберите другое время.');
          await available(settings,m.requester_id,m.recipient_id,body,mid);
        }
        if(action==='accept') {
          const held=await one('SELECT count(*) n FROM resources WHERE meeting_id=$1 AND starts_at=$2 AND resource=ANY($3)',mid,m.starts_at,
            ['user:'+m.requester_id,'user:'+m.recipient_id,'table:'+m.table_id]);
          if(Number(held.n)!==3) fail(409,'LOST','Резерв больше недоступен.');
        }
        const status={accept:'confirmed',decline:'declined',withdraw:'withdrawn',cancel:'cancelled',counter:'pending'}[action];
        await query(`UPDATE meetings SET status=$2,actor=$3,reason=$4,version=version+1,changed_at=now(),
          starts_at=$5,table_id=$6,proposer=$7 WHERE id=$1`,[mid,status,actor,action==='cancel'?reason:'',
          counter?body.startsAt:m.starts_at,counter?body.tableId:m.table_id,counter?id:m.proposer]);
        if(admin) return {ok:true};
      }
      await query('INSERT INTO meeting_requests VALUES ($1,$2,$3,$4)',[id,key,target,payload]);
      return {created,meeting:(await list(id,target))[0]};
    });
  } catch(e) {
    if(e.code==='23505') fail(409,'MEETING_TABLE_BUSY','Резерв уже занят. Обновите доступные столы и время.');
    throw e;
  }
}
