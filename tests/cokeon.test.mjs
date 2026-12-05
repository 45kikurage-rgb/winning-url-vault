import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {classifyValue} from '../src/core.js';
import {legacyCokeOnDuplicates,backfillCokeOnCodes} from '../src/cokeon-duplicates.js';
import {beginIntake,materializeIntake} from '../src/intake.js';

// Real SQLite over the production schema, same harness shape as intake.test.mjs.
function database(t) {
  const sql=new DatabaseSync(':memory:');sql.exec(readFileSync(new URL('../schema.sql',import.meta.url),'utf8'));
  t.after(()=>sql.close());
  const db={sql,
    prepare(query){const statement=sql.prepare(query);let args=[];return {
      bind(...values){args=values;return this;},
      async first(){return statement.get(...args)||null;},
      async all(){return {results:statement.all(...args)};},
      async run(){const result=statement.run(...args);return {meta:{changes:result.changes}};},
      execute(){return statement.run(...args);}
    };},
    async batch(statements){sql.exec('BEGIN');try {
      const results=statements.map(s=>s.execute());sql.exec('COMMIT');return results;
    }catch(error){sql.exec('ROLLBACK');throw error;}}
  };return db;
}
const daysAgo=n=>new Date(Date.now()-n*86400000).toISOString().replace('T',' ').slice(0,19);
const cokeUrl=code=>`https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=${code}`;
function insertItem(DB,{id,value,canonical=null,type='url',received=0,code=undefined}){
  DB.sql.prepare('INSERT INTO items(id,value,canonical_value,value_type,status,received_at,cokeon_code) VALUES (?,?,?,?,?,?,?)')
    .run(id,value,canonical??value,type,'received',daysAgo(received),code===undefined?null:code);
}

test('Coke ON links share a case-sensitive ticket identity with code-only input',()=>{
 const code='cdAb12Cd34Ef56';
 for(const path of ['linegift.html','couponcode.html']){
  const url=`https://c.cocacola.co.jp/spn/app/cp/${path}?source=line&couponcode=${code}#ticket`;
  const item=classifyValue(url);assert.equal(item.type,'cokeon');assert.equal(item.code,code);
  assert.equal(item.canonicalValue,classifyValue(code).canonicalValue);assert.equal(item.storedValue,url);
 }
 assert.notEqual(classifyValue('cdab12Cd34Ef56').canonicalValue,classifyValue(code).canonicalValue);
 for(const url of [
  'https://c.cocacola.co.jp/spn/app/cp/linegift.html',
  'https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=',
  'https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=cdSHORT',
  `https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=${code}&couponcode=${code}`,
  `https://c.cocacola.co.jp.evil.test/spn/app/cp/linegift.html?couponcode=${code}`,
  `https://user@c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=${code}`,
  `https://c.cocacola.co.jp:444/spn/app/cp/linegift.html?couponcode=${code}`,
  `https://c.cocacola.co.jp/spn/app/cp/other.html?couponcode=${code}`,
 ])assert.notEqual(classifyValue(url).type,'cokeon',url);
});


test('stamped codes resolve through the index regardless of age',async t=>{
  const DB=database(t),env={DB},code='cdAb12Cd34Ef56';
  insertItem(DB,{id:'old-stamped',value:cokeUrl(code),canonical:code,type:'cokeon',received:90,code});
  const found=await legacyCokeOnDuplicates(env,[cokeUrl(code)]);
  assert.equal(found.get(code),'old-stamped');
});

test('unstamped legacy rows are only duplicate-checked inside the 45-day window',async t=>{
  const DB=database(t),env={DB},recent='cdRe12Ce34Nt56',old='cdOl12DO34Ld56';
  insertItem(DB,{id:'legacy-recent',value:cokeUrl(recent),canonical:recent,received:44});
  insertItem(DB,{id:'legacy-old',value:cokeUrl(old),canonical:old,received:46});
  const found=await legacyCokeOnDuplicates(env,[cokeUrl(recent),cokeUrl(old)]);
  assert.equal(found.get(recent),'legacy-recent');
  assert.equal(found.has(old),false);
});

test('backfill stamps legacy rows oldest first, sentinel for non-tickets, then drains',async t=>{
  const DB=database(t),env={DB},codeA='cdAa12Aa34Aa56',codeB='cdBb12Bb34Bb56';
  insertItem(DB,{id:'row-b',value:cokeUrl(codeB),canonical:codeB,received:10});
  insertItem(DB,{id:'row-a',value:cokeUrl(codeA),canonical:codeA,received:60});
  // Matches the legacy URL filter but the code is malformed: not a ticket.
  insertItem(DB,{id:'row-bad',value:'https://c.cocacola.co.jp/spn/app/cp/linegift.html?couponcode=cdSHORT',canonical:'bad',received:30});
  insertItem(DB,{id:'row-other',value:'https://example.test/win',canonical:'https://example.test/win',received:5});
  const first=await backfillCokeOnCodes(env,2);
  assert.equal(first.stamped,2);
  // Oldest first: the 60-day row and the 30-day malformed row are stamped before the 10-day row.
  assert.equal(DB.sql.prepare('SELECT cokeon_code c FROM items WHERE id=?').get('row-a').c,codeA);
  assert.equal(DB.sql.prepare('SELECT cokeon_code c FROM items WHERE id=?').get('row-bad').c,'');
  assert.equal(DB.sql.prepare('SELECT cokeon_code c FROM items WHERE id=?').get('row-b').c,null);
  const rest=await backfillCokeOnCodes(env);
  assert.equal(rest.stamped,1);
  assert.equal(DB.sql.prepare('SELECT cokeon_code c FROM items WHERE id=?').get('row-b').c,codeB);
  assert.equal(DB.sql.prepare('SELECT cokeon_code c FROM items WHERE id=?').get('row-other').c,null);
  assert.deepEqual(await backfillCokeOnCodes(env),{stamped:0});
  // After backfill the 60-day ticket is protected through the index.
  const found=await legacyCokeOnDuplicates(env,[cokeUrl(codeA)]);
  assert.equal(found.get(codeA),'row-a');
});

test('intake stamps cokeon_code and a re-send of the same code is suppressed',async t=>{
  const DB=database(t),env={DB},code='cdNe12Wc34De56';
  const input={raw:{values:[cokeUrl(code)],text:''},values:[cokeUrl(code)],clientRequestId:crypto.randomUUID()};
  const {receipt}=await beginIntake(env,input,'admin');
  await materializeIntake(env,receipt);
  const row=DB.sql.prepare('SELECT cokeon_code c,value_type ty FROM items').get();
  assert.equal(row.ty,'cokeon');assert.equal(row.c,code);
  const again={raw:{values:[code],text:''},values:[code],clientRequestId:crypto.randomUUID()};
  const second=await beginIntake(env,again,'admin');
  await materializeIntake(env,second.receipt);
  assert.equal(DB.sql.prepare('SELECT COUNT(*) n FROM items').get().n,1);
});
