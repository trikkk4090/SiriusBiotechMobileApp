import test from 'node:test';
import assert from 'node:assert/strict';
import {publishedSessions, withSpeakers, startMillis} from './program.mjs';
import {pushPage} from './push.mjs';

test('only program alerts include a display title, even in a mixed batch',()=>{
  const actions = ['program15','program5','message','reminder','pending'];
  const {events} = pushPage(actions.map((action,id)=>({id,action,programTitle:'  Название\nсекции  '})),0);
  assert.deepEqual(events.map(e=>e.programTitle),['Название секции','Название секции',undefined,undefined,undefined]);
  assert.deepEqual(pushPage([{id:6,action:'program5',programTitle:null}],5).events,[{id:6,action:'program5'}]);
});

test('a long reminder title ends on a complete character without changing the program',()=>{
  const prefix = 'Я'.repeat(511) + '💡';
  const row = {id:7,action:'program15',programTitle:prefix + ' продолжение'};
  const {events} = pushPage([row],6);
  assert.equal(events[0].programTitle, prefix);
  assert.equal(row.programTitle, prefix + ' продолжение');
});

const session = {
  id: 'main', status:'ADAPTED2027', title:'Test', date:'2027-05-21', start_time:'09:30',
  speakers:[{name:'Алёна Петрова',role:'moderator',affiliation:'Студия',code:'private'}],
  talks:[{speakers:[{name:'Алёна Петрова'}, {name:'Иван Примеров',position:'Директор'}]}],
  description:'Программа'
};
const profile={user_id:'test',full_name:'Петрова Алена',organization:'НКО',position_status:'Организатор',has_avatar:true};

test('panel and talk speakers retain public roles and positions only',()=>{
  const published=publishedSessions([session,{...session,status:'DRAFT'}]);
  assert.equal(published.length,1);
  assert.deepEqual(published[0].speakers,['Алёна Петрова','Иван Примеров']);
  assert.equal(published[0].speakerDetails[1].position,'Директор');
  assert.equal(published[0].startTime,'09:30');
  assert.equal(startMillis(published[0]),Date.parse('2027-05-21T06:30Z'));
  assert.equal(startMillis({...published[0],startTime:'29:07'}),null);
  assert.ok(!JSON.stringify(published).includes('private'));
  assert.equal(publishedSessions([{...session,speaker:'Иван Иванов',talks:[],speakers:null}])[0].speakers[0],'Иван Иванов');
});
test('only an unambiguous active speaker other than the viewer gets a chat link',()=>{
  const shared=publishedSessions([session]);
  const chat=(profiles,id='other',block)=>withSpeakers(shared,profiles,id,block)[0].speakerDetails[0];
  assert.deepEqual(chat([profile]),{name:'Алёна Петрова',role:'moderator',affiliation:'Студия',
    userId:'test',position:'Организатор',organization:'НКО',hasAvatar:true});
  assert.equal(chat([profile],'test').userId,undefined);
  assert.equal(chat([profile],'other',new Set(['test'])).userId,undefined);
  assert.equal(chat([profile,{...profile,user_id:'twin'}]).userId,undefined);
  assert.equal(chat([{...profile,full_name:'А. Петрова'}]).userId,undefined);
  assert.equal(shared[0].speakerDetails[0].userId,undefined);
});
