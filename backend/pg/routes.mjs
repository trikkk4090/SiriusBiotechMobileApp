import {withSpeakers,startMillis} from '../program.mjs';
import {statement,query,one,rows as select,transaction,lock} from './database.mjs';
import {fail,send,digest,iso as nowIso,readBody,readJson} from './http.mjs';
import {authenticate} from './auth.mjs';
import {pair} from './meetings.mjs';
import {mediaLimit,validateMedia,enforceQuota} from '../media.mjs';
import {publishedContent} from './content.mjs';
import {remember} from './lifecycle.mjs';
import {loadVenueRouting,makeVenueRoute} from '../venue-routing.mjs';
const venueRouting=loadVenueRouting();
const favoriteIds=async id=>(await select('SELECT session_id FROM program_favorites WHERE user_id=$1 ORDER BY session_id',id)).map(r=>r.session_id);
const chatPageSize = 100;

const chatMediaTypes = new Set([
  'image/jpeg', 'image/png', 'image/webp',
  'video/mp4', 'video/webm',
  'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/ogg', 'audio/wav', 'audio/webm',
]);
const chatPage = statement(`
  WITH page AS (
    SELECT * FROM (
      SELECT id, sender_id, recipient_id AS peer_id, body, sent_at
      FROM chat_messages WHERE sender_id=$1 AND id>$2 AND deleted_at IS NULL
      UNION ALL
      SELECT id, sender_id, sender_id AS peer_id, body, sent_at
      FROM chat_messages WHERE recipient_id=$3 AND id>$4 AND deleted_at IS NULL
    ) AS recent ORDER BY id LIMIT $5
  )
  SELECT page.*, COALESCE(p.full_name,CASE WHEN EXISTS(SELECT 1 FROM users WHERE id=page.peer_id AND account_status='deleted') THEN 'Удалённый пользователь' END) AS full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar, media.mime_type, change.revision
  FROM page LEFT JOIN active_profiles p ON p.user_id=page.peer_id
  LEFT JOIN chat_media media ON media.message_id=page.id
  JOIN chat_changes change ON change.message_id=page.id
  ORDER BY page.id
`);
const changedChatMessages = statement(`
  SELECT m.id, m.sender_id, m.body, m.sent_at, m.edited_at, m.deleted_at, c.revision,
    COALESCE(p.full_name,CASE WHEN EXISTS(SELECT 1 FROM users WHERE id IN (m.sender_id,m.recipient_id) AND account_status='deleted') THEN 'Удалённый пользователь' END) AS full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar,
    CASE WHEN m.sender_id=$1 THEN m.recipient_id ELSE m.sender_id END AS peer_id, media.mime_type
  FROM chat_changes c
  JOIN chat_messages m ON m.id=c.message_id
  LEFT JOIN active_profiles p ON p.user_id=CASE WHEN m.sender_id=$2 THEN m.recipient_id ELSE m.sender_id END
  LEFT JOIN chat_media media ON media.message_id=m.id
  WHERE c.revision>$3 AND c.revision<=$4 AND (m.sender_id=$5 OR m.recipient_id=$6)
  ORDER BY c.revision LIMIT $7`);
function chatMessage(row) {
  return {
    id: row.id, senderId: row.sender_id, text: row.body, sentAt: row.sent_at,
    ...(row.mime_type ? { mediaType: row.mime_type } : {}),
    ...(row.edited_at ? { editedAt: row.edited_at } : {}),
    ...(row.deleted_at ? { deleted: true } : {}),
    revision: row.revision,
    peer: {
      id: row.peer_id, fullName: row.full_name || 'Участник недоступен',
      organization: row.organization || '', hasAvatar: Boolean(row.has_avatar),
    },
  };
}

const recordChatChange = id=>query('INSERT INTO chat_changes(message_id) VALUES($1) ON CONFLICT(message_id) DO UPDATE SET revision=excluded.revision',[id]);
const revision = async id=>(await one('SELECT revision FROM chat_changes WHERE message_id=$1',id)).revision;
export async function routes(req,res,url,path,auth,participants){
    const contactRoute = /^\/api\/v1\/participants\/([a-f0-9]{32})\/contacts$/.exec(path);
    if (req.method === 'GET' && contactRoute) {
      const { id } = auth;
      const peerId = contactRoute[1];
      await pair(id,peerId);
      const peer = await statement(`SELECT u.email,p.phone,p.email_visibility,p.phone_visibility,
        EXISTS(SELECT 1 FROM meetings m WHERE m.status IN ('confirmed','completed') AND
          ((m.requester_id=$1 AND m.recipient_id=u.id) OR (m.recipient_id=$2 AND m.requester_id=u.id))) AS confirmed
        FROM users u JOIN active_profiles p ON p.user_id=u.id
        WHERE u.id=$3 AND u.id<>$4 AND u.account_status='active' AND p.completed=1`).get(id, id, peerId, id);
      if (!peer) fail(404, 'PARTICIPANT_NOT_FOUND', 'Участник недоступен.');
      const visible = rule => rule === 'everyone' || (rule === 'meeting' && peer.confirmed);
      return send(res, 200, {
        ...(visible(peer.email_visibility) ? { email: peer.email } : {}),
        ...(peer.phone && visible(peer.phone_visibility) ? { phone: peer.phone } : {}),
      });
    }

    const avatarRoute = /^\/api\/v1\/participants\/([a-f0-9]{32})\/avatar$/.exec(path);
    if (req.method === 'GET' && avatarRoute) {

      const row = await statement(`SELECT p.avatar_data FROM users u JOIN active_profiles p ON p.user_id=u.id
        WHERE u.id=$1 AND u.id<>$2 AND u.account_status='active' AND p.completed=1`).get(avatarRoute[1], auth.id);
      if (!row?.avatar_data) fail(404, 'AVATAR_NOT_FOUND', 'Фото недоступно.');
      res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'no-store' });
      return res.end(row.avatar_data);
    }

    if (req.method === 'GET' && path === '/api/v1/chats/messages') {
      const { id } = auth;
      const after = url.searchParams.get('after') ?? '0';
      const cursor = Number(after);
      if (!/^\d+$/.test(after) || !Number.isSafeInteger(cursor)) {
        fail(400, 'INVALID_CHAT_CURSOR', 'Неверный курсор истории сообщений.');
      }
      const rows = await chatPage.all(id, cursor, id, cursor, chatPageSize + 1);
      return send(res, 200, { messages: rows.slice(0, chatPageSize).map(chatMessage), hasMore: rows.length > chatPageSize });
    }

    if (req.method === 'GET' && path === '/api/v1/chats/changes') {
      const { id } = auth;
      const after = url.searchParams.get('after') ?? '0';
      const cursor = Number(after);
      if (!/^\d+$/.test(after) || !Number.isSafeInteger(cursor)) {
        fail(400, 'INVALID_CHAT_CURSOR', 'Неверный курсор истории сообщений.');
      }
      const upper = (await one('SELECT COALESCE(MAX(revision),0) AS revision FROM chat_changes')).revision;
      const rows = await changedChatMessages.all(id, id, cursor, upper, id, id, chatPageSize + 1);
      const hasMore = rows.length > chatPageSize;
      const messages = rows.slice(0, chatPageSize).map(chatMessage);
      return send(res, 200, { messages, hasMore, nextAfter: hasMore ? messages.at(-1).revision : Math.max(cursor, upper) });
    }

    const chatMessageRoute = /^\/api\/v1\/chats\/messages\/(\d+)$/.exec(path);
    if (chatMessageRoute && (req.method === 'PUT' || req.method === 'DELETE')) {
      const { id } = auth;
      const messageId = Number(chatMessageRoute[1]);
      const body = req.method === 'PUT' ? await readJson(req) : null;
      const message = await transaction(async() => {
        await lock('chat-order');
        const row = Number.isSafeInteger(messageId) && await statement(`
          SELECT m.*, p.full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar, media.mime_type, c.revision
          FROM chat_messages m JOIN chat_changes c ON c.message_id=m.id
          LEFT JOIN active_profiles p ON p.user_id=m.recipient_id
          LEFT JOIN chat_media media ON media.message_id=m.id
          WHERE m.id=$1 AND m.sender_id=$2`).get(messageId, id);
        if (!row) fail(404, 'CHAT_MESSAGE_NOT_FOUND', 'Сообщение недоступно.');
        row.peer_id = row.recipient_id;

        if (req.method === 'PUT') {
          await pair(id,row.recipient_id);
          if (row.deleted_at) fail(404, 'CHAT_MESSAGE_NOT_FOUND', 'Сообщение удалено.');
          const text = typeof body?.text === 'string' ? body.text.trim() : null;
          if (text === null || text.length > 4000 || (!text && !row.mime_type) || !Number.isSafeInteger(body?.revision)) {
            fail(400, 'INVALID_CHAT_MESSAGE', 'Проверьте текст сообщения.');
          }
          if (text === row.body) return chatMessage(row);
          if (body.revision !== row.revision) fail(409, 'CHAT_MESSAGE_CHANGED', 'Сообщение уже изменилось. Откройте его заново.');
          const editedAt = nowIso();
          await statement(`UPDATE chat_messages SET body=$1, edited_at=$2, original_body_hash=COALESCE(original_body_hash, $3)
            WHERE id=$4`).run(text, editedAt, digest(row.body), messageId);
          await recordChatChange(messageId);
          return chatMessage({ ...row, body: text, edited_at: editedAt, revision: await revision(messageId) });
        }

        if (row.deleted_at) return chatMessage(row);
        const deletedAt = nowIso();
        await statement("UPDATE chat_messages SET body='', deleted_at=$1, original_body_hash=NULL WHERE id=$2").run(deletedAt, messageId);
        await statement('DELETE FROM chat_media WHERE message_id=$1').run(messageId);
        await recordChatChange(messageId);
        remember({type:'message',id:messageId,sender:id});
        return chatMessage({ ...row, body: '', mime_type: null, deleted_at: deletedAt, revision: await revision(messageId) });
      });
      return send(res, 200, { message });
    }

    const chatMediaRoute = /^\/api\/v1\/chats\/media\/(\d+)$/.exec(path);
    if (req.method === 'GET' && chatMediaRoute) {
      const { id } = auth;
      const messageId = Number(chatMediaRoute[1]);
      const media = Number.isSafeInteger(messageId) && await statement(`
        SELECT media.mime_type, media.content FROM chat_media media
        JOIN chat_messages message ON message.id=media.message_id
        WHERE message.id=$1 AND (message.sender_id=$2 OR message.recipient_id=$3)`).get(messageId, id, id);
      if (!media) fail(404, 'CHAT_MEDIA_NOT_FOUND', 'Вложение недоступно.');
      res.writeHead(200, {
        'Content-Type': media.mime_type, 'Content-Length': media.content.length,
        'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
      });
      return res.end(media.content);
    }

    const chatRoute = /^\/api\/v1\/chats\/([a-f0-9]{32})\/messages(\/media)?$/.exec(path);
    if (req.method === 'POST' && chatRoute) {
      const { id } = auth;
      const peerId = chatRoute[1];
      const isMedia = Boolean(chatRoute[2]);
      const mimeType = isMedia ? req.headers['content-type']?.toLowerCase() : null;
      if (isMedia && !chatMediaTypes.has(mimeType)) {
        fail(415, 'CHAT_MEDIA_TYPE_UNSUPPORTED', 'Этот формат вложения не поддерживается.');
      }
      const body = isMedia ? null : await readJson(req);
      const text = typeof body?.text === 'string' ? body.text.trim() : '';
      const clientId = isMedia ? url.searchParams.get('clientId') : body?.clientId;
      if (typeof clientId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(clientId) ||
          (!isMedia && (!text || text.length > 4000))) {
        fail(400, 'INVALID_CHAT_MESSAGE', 'Проверьте идентификатор отправки и длину сообщения.');
      }
      const findPeer = statement(`SELECT p.full_name, p.organization, p.avatar_data IS NOT NULL AS has_avatar
        FROM active_profiles p JOIN users u ON u.id=p.user_id WHERE p.user_id=$1 AND p.completed=1 AND u.account_status='active'`);
      let peer = await findPeer.get(peerId);
      if (isMedia && (id === peerId || !peer)) fail(404, 'CHAT_PEER_NOT_FOUND', 'Участник недоступен для переписки.');
      const content = isMedia ? await readBody(req, mediaLimit) : null;
      if (content?.length === 0) fail(400, 'CHAT_MEDIA_EMPTY', 'Файл пуст.');
      const contentHash = content ? digest(content) : null;
      const previousMessage = statement(`SELECT message.*, media.mime_type, media.content_hash
        FROM chat_messages message LEFT JOIN chat_media media ON media.message_id=message.id
        WHERE message.sender_id=$1 AND message.client_id=$2`);
      if (content && !await previousMessage.get(id, clientId)) await validateMedia(content, mimeType, fail);
      const result = await transaction(async()=>{
      await pair(id,peerId,true);
      await authenticate(req);
      await lock('chat-order');
      peer = await findPeer.get(peerId);
      const existing = await previousMessage.get(id, clientId);
      if (existing?.deleted_at) fail(410, 'CHAT_MESSAGE_DELETED', 'Это сообщение было удалено.');
      if (existing && (existing.recipient_id !== peerId || (existing.original_body_hash ?? digest(existing.body)) !== digest(text) ||
          existing.mime_type !== mimeType || existing.content_hash !== contentHash)) {
        fail(409, 'CHAT_MESSAGE_CONFLICT', 'Идентификатор уже использован для другого сообщения.');
      }
      if (id === peerId || !peer) fail(404, 'CHAT_PEER_NOT_FOUND', 'Участник недоступен для переписки.');
      const sentAt = existing?.sent_at ?? nowIso();
      let messageId = existing?.id;
      if (!existing) {
        if(content) {
          const used=await one('SELECT coalesce(sum(octet_length(content)),0) total,coalesce(sum(octet_length(content)) FILTER(WHERE sender_id=$1),0) personal FROM chat_media JOIN chat_messages ON message_id=id',id);
          enforceQuota(used,content.length,fail);
        }
        const newId=(await one('INSERT INTO chat_messages(sender_id,recipient_id,client_id,body,sent_at) VALUES($1,$2,$3,$4,$5) RETURNING id',id,peerId,clientId,text,sentAt)).id;
          if (content) await statement('INSERT INTO chat_media VALUES($1,$2,$3,$4)').run(newId, mimeType, contentHash, content);
          await recordChatChange(newId);
        messageId=newId;
      }
      return { existing, message: chatMessage({
        ...peer, id: messageId, sender_id: id, peer_id: peerId, body: existing?.body ?? text, sent_at: sentAt, mime_type: mimeType,
        edited_at: existing?.edited_at, revision: await revision(messageId),
      }) };
      });
      return send(res,result.existing?200:201,{message:result.message});
    }

    if (req.method === 'GET' && ['/api/v1/news', '/api/v1/program'].includes(path)) {
      await authenticate(req);
      const kind = path === '/api/v1/news' ? 'posts' : 'sessions';
      const content = await publishedContent(kind, url.searchParams.get('refresh') === '1');
      if (kind === 'posts') return send(res, 200, content);
      // Resolve chat targets per viewer, without changing the shared panel response.
      const { id } = auth;
      const blocked = await select('SELECT CASE WHEN owner_id=$1 THEN peer_id ELSE owner_id END AS peer FROM blocks WHERE $1 IN (owner_id,peer_id)',id);
      const sessions = withSpeakers(content.sessions,await participants(),id,new Set(blocked.map(b=>b.peer)));
      return send(res, 200, { ...content, sessions, favoriteSessionIds: await favoriteIds(id) });
    }

    if (path === '/api/v1/users/me/favorites' && ['PUT', 'DELETE'].includes(req.method)) {
      const { id } = auth;
      const sessionId = url.searchParams.get('sessionId')?.trim();
      if (!sessionId) fail(400, 'INVALID_SESSION_ID', 'Укажите сессию программы.');
      if (req.method === 'PUT') {
        const { sessions } = await publishedContent('sessions');
        const session = sessions.find(s => s.id === sessionId);
        if (!session) {
          fail(404, 'SESSION_NOT_FOUND', 'Сессия недоступна. Обновите программу.');
        }
        await authenticate(req);
        await query('INSERT INTO program_favorites(user_id,session_id,added_ms,start_ms,title) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING',
          [id, sessionId, Date.now(), startMillis(session), session.title]);
      } else {
        await statement('DELETE FROM program_favorites WHERE user_id=$1 AND session_id=$2').run(id, sessionId);
      }
      return send(res, 200, { favoriteSessionIds: await favoriteIds(id) });
    }

    if (req.method === 'POST' && path === '/api/v1/venue/route') {
      await authenticate(req);
      const body = await readJson(req, 2048);
      const result = await makeVenueRoute(venueRouting, body);
      return send(res, 200, result);
    }

    if (req.method === 'PUT' && path === '/api/v1/users/me/contact-visibility') {
      const body = await readJson(req, 1024);
      const { id } = auth;
      const options = ['everyone', 'meeting', 'nobody'];
      if (!options.includes(body?.emailVisibility) || !options.includes(body?.phoneVisibility)) {
        fail(400, 'INVALID_VISIBILITY', 'Выберите видимость для почты и телефона.');
      }
      await statement('UPDATE profiles SET email_visibility=$1,phone_visibility=$2,updated_at=$3 WHERE user_id=$4')
        .run(body.emailVisibility, body.phoneVisibility, nowIso(), id);
      return send(res, 200, { emailVisibility: body.emailVisibility, phoneVisibility: body.phoneVisibility });
    }
    fail(404,'NOT_FOUND','Маршрут не найден.');
}
