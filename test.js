const assert=require('node:assert/strict'), M=require('module'), load=M._load;
const files=new Map(), output=[];
let writes=0, response;
const elMock=()=>({style:{},empty(){},setText(){},createEl:(_,p)=>{if(p?.text)output.push(p.text);return elMock();},createDiv:()=>elMock(),addEventListener(){}});
const mock={Plugin:class{},PluginSettingTab:class{},Menu:class{addItem(){return this;}addSeparator(){return this;}showAtPosition(){}},Modal:class{
  contentEl=elMock(); open(){if(this.onOpen)this.onOpen();} close(){}
},Notice:class{constructor(text){output.push(text)}},normalizePath:x=>x,requestUrl:async o=>response(o)};
M._load=function(k,...rest){return k==='obsidian'?mock:load.call(this,k,...rest)};
const Plugin=require('./main'),{render,Api,rich,safeResponse}=Plugin._test;
M._load=load;
const put=(path,v)=>{assert(!files.has(path)); writes++;files.set(path,{path,...v})};
const plugin=new Plugin();
plugin.app={vault:{getAbstractFileByPath:p=>files.get(p),createFolder:p=>put(p,{children:[]}),
create:(p,text)=>put(p,{text}),createBinary:(p,bytes)=>put(p,{bytes}),
modifyBinary:(f,bytes)=>{f.bytes=bytes;writes++;},
readBinary:f=>f.bytes,read:f=>f.text,process:(f,cb)=>{f.text=cb(f.text);writes++}}};
plugin.settings={spaceId:'sp_demo_001',spaceName:'Study',destDir:'Feishu-Study',spaces:[],importedHashes:{},importedNodes:{},remoteTimes:{}};plugin.saveData=()=>writes++;
const run=content=>({text_run:{content}}),eq={equation:{content:'K_p'}};
const block=(block_id,key,elements,children=[])=>({block_id,[key]:{elements},children});
const root=(...children)=>({block_id:'doc',block_type:1,children});
async function test(){
assert.equal(rich([run('a'),eq],[]),'a$K_p$');
assert.equal(rich([{text_run:{content:'a[b]c',text_element_style:{link:{url:'https://example.com'}}}}],[]),'[a\\[b\\]c](<https://example.com>)');
assert.equal(render([root('a'),block('a','text',[eq])],'doc').text,'$$\nK_p\n$$\n\n');
assert.equal(render([root('a','e','b'),block('a','text',[run('和：')]),block('e','text',[run('')]),block('b','text',[eq])],'doc').text,'和：\n\n$$\nK_p\n$$\n\n');
assert.match(render([root('a'),block('a','bullet',[run('a')],['b']),block('b','ordered',[run('b')])],'doc').text,/    1\. b/);
assert.equal(render([root('c'),{block_id:'c',code:{elements:[run('print(1)')],style:{language:49}}}],'doc').text,'```python\nprint(1)\n```\n\n');
const fm=render([root('d1','t1','b1','b2','d2','h1'),{block_id:'d1',block_type:22},block('t1','text',[run('tags:')]),block('b1','bullet',[run('AI提示词')]),block('b2','bullet',[run('note')],['t2','t3']),block('t2','text',[run('title: AI-提示词-robot')]),block('t3','text',[run('author: demo')]),{block_id:'d2',block_type:22},block('h1','heading1',[run('Robot')])],'doc');
assert.equal(fm.text,'---\ntags:\n  - AI提示词\n  - note\ntitle: AI-提示词-robot\nauthor: demo\n---\n\n# Robot\n\n');
const table=render([root('t'),{block_id:'t',table:{property:{column_size:1,row_size:1},cells:['a']}},block('a','text',[run('x|y')])],'doc');
assert.equal(table.warnings.length,0);assert(table.text.includes('x\\|y'));
assert(render([root('x')],'doc').warnings.length);
assert.throws(()=>safeResponse({status:400,json:{code:131002}},'wiki'),/131002/);
const api=new Api('mock');let pages=0;
api.get=async(_,p)=>{assert.equal(p.page_size,'50');pages++;return {items:[pages],has_more:pages<3,page_token:String(pages)}};
assert.deepEqual(await api.pages('/'),[1,2,3]);
api.get=async()=>({has_more:true,page_token:'x'});await assert.rejects(api.pages('/'));
response=()=>({status:200,headers:{'content-type':'application/octet-stream'},arrayBuffer:new Uint8Array([1,2,3]).buffer});
await assert.rejects(api.media('f',{name:'t.exe'}));
let value='first',warn=false;
api.pages=async(path,p)=>path.includes('wiki')?[{node_token:p.parent_node_token?'child':'parent',title:'Test',has_child:!p.parent_node_token,obj_type:'docx',obj_token:'doc'}]:
[root('a','f',...(warn?['unknown']:[])),block('a','text',[run(value)]),{block_id:'f',file:{name:'../abc.pdf',token:'f'}}];
plugin.client=async()=>api;
await plugin.runImport(true);assert.equal(writes,0);assert(output.includes('Study 预检结果')&&output.includes('确认'));
await plugin.runImport();
const notes=[...files.values()].filter(f=>f.text);
assert.equal(notes.length,2);assert(notes[1].path.includes('Test/Test.md'));
assert.match(notes[0].text,/\.\/_assets\/[a-f0-9]{64}\.pdf/);
const before=writes;await plugin.runImport();assert.equal(writes,before+1);
notes[0].text='local'; value='second'; await plugin.runImport();
assert.equal(notes[0].text,'local');assert(notes[1].text.includes('second'));
warn=true;value='third';await plugin.runImport();assert(notes[1].text.includes('second'));
let count=writes;await plugin.runImport(true);assert.equal(writes,count+1);
warn=false;
plugin.settings.conflictPolicy='newest';
notes[0].stat={mtime:150000};
plugin.settings.remoteTimes[notes[0].path]=100000;
api.pages=async(path,p)=>path.includes('wiki')?[{node_token:'parent',title:'Test',has_child:false,obj_type:'docx',obj_token:'doc',obj_edit_time:'200'}]:
[root('a'),block('a','text',[run('remote newer')])];
await plugin.runImport();
assert.equal(notes[0].text,'remote newer\n\n');
notes[0].text='newer local';notes[0].stat.mtime=300000;
await plugin.runImport();
assert.equal(notes[0].text,'newer local');
const sheet={block_id:'s',block_type:30,sheet:{token:'book_part_tab'}};
api.pages=async path=>path.includes('wiki')?[{node_token:'s',title:'Sheet',obj_type:'docx',obj_token:'doc'}]:
 [root('s'),{...sheet}];
api.get=async path=>path.endsWith('/query')?{sheets:[{sheet_id:'tab',grid_properties:{row_count:501,column_count:27}}]}:
 {valueRange:{values:path.endsWith('A501:AA501')?[['末行',false]]:[['领域','应用案例',null],['流体力学',{text:'a|b\nc'}],[0,[{type:'embed-image',fileToken:'pic'}]]]}};
response=()=>({status:200,headers:{'content-type':'image/png'},arrayBuffer:new Uint8Array([4,5]).buffer});
count=writes;await plugin.runImport(true);assert.equal(count,writes);
await plugin.runImport();
const saved=files.get('Feishu-Study/Sheet.md').text;
assert(saved.startsWith('| 领域 | 应用案例 |\n| --- | --- |'));
assert(saved.includes('a\\|b<br>c')&&saved.includes('| 末行 | false |')&&saved.includes('| 0 | ![图片]'));
const assetsBeforeSkip=[...files.keys()].filter(k=>k.includes('/_assets/')).length;
api.pages=async path=>path.includes('wiki')?[{node_token:'s',title:'Sheet',obj_type:'docx',obj_token:'doc'}]:
 [root('s','unknown'),{...sheet}];
api.get=async path=>path.endsWith('/query')?{sheets:[{sheet_id:'tab',grid_properties:{row_count:1,column_count:1}}]}:
 {valueRange:{values:[[[{type:'embed-image',fileToken:'pic2'}]]]}};
response=()=>({status:200,headers:{'content-type':'image/png'},arrayBuffer:new Uint8Array([9,9,9]).buffer});
await plugin.runImport();
assert.equal([...files.keys()].filter(k=>k.includes('/_assets/')).length,assetsBeforeSkip);
api.pages=async path=>path.includes('wiki')?[{node_token:'s',title:'Sheet',obj_type:'docx',obj_token:'doc'}]:
 [root('s'),{...sheet}];
api.get=async()=>{throw Error('403')};
await plugin.runImport();assert.equal(files.get('Feishu-Study/Sheet.md').text,saved);
api.pages=async path=>path==='/wiki/v2/spaces'?[{space_id:'sp_work',name:'Work'},{space_id:'sp_draft',name:'Draft'}]:path.includes('sp_work')?[{node_token:'w1',title:'Doc',obj_type:'docx',obj_token:'doc'},{node_token:'f1',title:'Spec.pdf',obj_type:'file',obj_token:'ftok'}]:path.includes('sp_draft')?[{node_token:'d1',title:'Idea',obj_type:'docx',obj_token:'doc2'}]:path.includes('doc2')?[{block_id:'doc2',block_type:1,children:['a']},block('a','text',[{mention_doc:{title:'Doc',token:'w1',url:'https://example.feishu.cn/wiki/w1'}}])]:[root('a'),block('a','text',[run('multi space')])];
response=()=>({status:200,headers:{'content-type':'application/pdf'},arrayBuffer:new Uint8Array([7,8,9]).buffer});
const fetched=await plugin.fetchSpaces();
assert(fetched.some(x=>x.space_id==='sp_work')&&fetched.some(x=>x.space_id==='sp_draft'));
plugin.settings.spaces.forEach(x=>{x.enabled=x.space_id==='sp_work'||x.space_id==='sp_draft';});
await plugin.runImport();
assert.equal(files.get('Feishu-Work/Doc.md').text,'multi space\n\n');
assert(files.get('Feishu-Work/Spec.pdf')?.bytes?.byteLength===3);
assert.equal(files.get('Feishu-Draft/Idea.md').text,'[[Feishu-Work/Doc|Doc]]\n\n');
plugin.settings.remoteTimes['Feishu-Work/Doc.md']=500000;
let docFetched=false;
api.pages=async path=>{if(path.includes('/docx/')) docFetched=true; return path.includes('sp_work')?[{node_token:'w1',title:'Doc',obj_type:'docx',obj_token:'doc',obj_edit_time:'500'}]:[];};
await plugin.runImport();
assert.equal(docFetched,false);
await plugin.runImport(true);
assert.equal(docFetched,true);
plugin.settings.spaces=[{space_id:'sp1',name:'A',dest:'Feishu',enabled:true},{space_id:'sp2',name:'B',dest:'Feishu/Sub',enabled:true}];
assert.throws(()=>plugin.getTargets(),/嵌套/);
// Test fetchSpaces does not auto-enable when all disabled
plugin.settings.spaces=[{space_id:'sp_work',name:'Work',dest:'Feishu-Work',enabled:false}];
api.pages=async()=>[{space_id:'sp_work',name:'Work'}];
const refetched=await plugin.fetchSpaces();
assert.equal(refetched[0].enabled,false);
// Test missing asset restore when markdown content unchanged
const assetKey=[...files.keys()].find(k=>k.startsWith('Feishu-Study/_assets/')&&k.endsWith('.pdf'));
assert(assetKey);
const assetName=assetKey.split('/').pop();
files.get('Feishu-Study/Test.md').text='first\n\n[附件 abc.pdf](./_assets/'+assetName+')\n\n';
files.delete(assetKey);
plugin.settings.spaces=[{space_id:'sp_demo_001',name:'Study',dest:'Feishu-Study',enabled:true}];
plugin.settings.importedHashes['Feishu-Study/Test.md']=require('crypto').createHash('sha256').update(files.get('Feishu-Study/Test.md').text,'utf8').digest('hex');
plugin.settings.remoteTimes['Feishu-Study/Test.md']=900000;
api.pages=async path=>path.includes('wiki')?[{node_token:'parent',title:'Test',obj_type:'docx',obj_token:'doc',obj_edit_time:'900'}]:[root('a','f'),block('a','text',[run('first')]),{block_id:'f',file:{name:'abc.pdf',token:'f'}}];
response=()=>({status:200,headers:{'content-type':'application/pdf'},arrayBuffer:new Uint8Array([1,2,3]).buffer});
await plugin.runImport();
assert(files.has(assetKey));
assert.equal(render([root('bd'),{block_id:'bd',block_type:43,board:{token:'wb1'}}],'doc',{'board:wb1':'./_assets/wb.png'}).text,'![飞书画板](./_assets/wb.png)\n\n');
// Test v0.7.0 multi-account + encodeAddons + account isolation + quick-auth refresh
const {encodeAddons, getQuickAuthStatus, accountSecretId, makeQrDataUrl, QUICK_SCOPES, QUICK_SECRET_IDS} = Plugin._test;
const qrDataUrl = makeQrDataUrl('https://open.feishu.cn/page/launcher?user_code=TEST-1234&addons=abc');
assert(qrDataUrl.startsWith('data:image/svg+xml;base64,'));
assert(Buffer.from(qrDataUrl.split(',')[1], 'base64').toString('utf8').includes('<svg'));
const decodedAddons = JSON.parse(require('zlib').gunzipSync(Buffer.from(encodeAddons(QUICK_SCOPES).replace(/-/g,'+').replace(/_/g,'/'),'base64')).toString('utf8'));
assert.equal(decodedAddons.preset, false);
assert.deepEqual(decodedAddons.scopes.user, QUICK_SCOPES);
const secrets = new Map();
const assertValidSecretKey = (k) => { if (!/^[a-z0-9-]+$/.test(k)) throw new Error('Invalid SecretStorage key: ' + k); };
plugin.app.secretStorage = { getSecret: k => { assertValidSecretKey(k); return secrets.get(k)||''; }, setSecret: (k,v) => { assertValidSecretKey(k); secrets.set(k,v); } };
assert(/^[a-z0-9-]+$/.test(accountSecretId('user:ou_ABC_123', 'appSecret')));
assert(/^[a-z0-9-]+$/.test(accountSecretId('user:ou_ABC_123', 'userToken')));
assert(/^[a-z0-9-]+$/.test(accountSecretId('user:ou_ABC_123', 'refreshToken')));
plugin.settings.authMode = 'quick';
plugin.settings.accounts = [];
// Add Account A and Account B simultaneously
plugin.setAccountSecret('user:ou_1', 'appSecret', 'sec1');
plugin.setAccountSecret('user:ou_1', 'userToken', 'uat_a');
plugin.setAccountSecret('user:ou_1', 'refreshToken', 'rt_a');
plugin.upsertQuickAccount({ id:'user:ou_1', openId:'ou_1', appId:'cli_q1', userName:'Alice', expiresAt: Date.now() + 3600000 });
plugin.syncAccountBucket();
plugin.settings.importedHashes['Feishu-A/Doc.md'] = 'h1';

plugin.setAccountSecret('user:ou_2', 'appSecret', 'sec2');
plugin.setAccountSecret('user:ou_2', 'userToken', 'old_uat_b');
plugin.setAccountSecret('user:ou_2', 'refreshToken', 'rt_b1');
plugin.upsertQuickAccount({ id:'user:ou_2', openId:'ou_2', appId:'cli_q2', userName:'Bob', expiresAt: Date.now() - 1000 });
plugin.syncAccountBucket();
assert.equal(plugin.settings.importedHashes['Feishu-A/Doc.md'], undefined);

// Refresh Bob's expired token
response = (opts) => opts.url.includes('/authen/v2/oauth/token') ? {status:200, json:{access_token:'new_uat_b', refresh_token:'rt_b2', expires_in:7200}} : {status:404, json:{}};
const realClient = Plugin.prototype.client;
const quickApi = await realClient.call(plugin);
assert.equal(quickApi.token, 'new_uat_b');
assert.equal(secrets.get(accountSecretId('user:ou_2', 'userToken')), 'new_uat_b');
assert.equal(secrets.get(accountSecretId('user:ou_2', 'refreshToken')), 'rt_b2');
assert.equal(getQuickAuthStatus(plugin.settings, plugin).state, 'connected');

// Switch back to Alice -> Alice's tracking and token are intact
await plugin.switchQuickAccount('user:ou_1');
assert.equal(plugin.settings.importedHashes['Feishu-A/Doc.md'], 'h1');
assert.equal(secrets.get(accountSecretId('user:ou_1', 'userToken')), 'uat_a');

// Remove Alice -> Bob remains intact and active
await plugin.removeQuickAccount('user:ou_1');
assert.equal(secrets.get(accountSecretId('user:ou_1', 'userToken')), '');
assert.equal(plugin.getActiveAccount().id, 'user:ou_2');
assert.equal(secrets.get(accountSecretId('user:ou_2', 'userToken')), 'new_uat_b');

// Test disconnect race on Bob: in-flight refresh must NOT write tokens back
plugin.getActiveAccount().expiresAt = Date.now() - 1000;
let releaseRefresh;
response = () => new Promise(resolve => { releaseRefresh = () => resolve({status:200, json:{access_token:'stale_uat', refresh_token:'stale_rt', expires_in:7200}}); });
const pendingRefresh = realClient.call(plugin);
await plugin.removeQuickAccount('user:ou_2');
releaseRefresh();
await assert.rejects(pendingRefresh, /已切换或断开/);
assert.equal(secrets.get(accountSecretId('user:ou_2', 'userToken')), '');
assert.equal(getQuickAuthStatus(plugin.settings, plugin).state, 'disconnected');

// Test mid-sync account switch: must abort without writing files or polluting Account B
plugin.upsertQuickAccount({ id:'user:ou_a', openId:'ou_a', appId:'cli_a', userName:'A', expiresAt: Date.now() + 3600000 });
plugin.syncAccountBucket();
plugin.settings.spaces = [{ space_id:'sp_a', name:'A', dest:'Feishu-A', enabled:true }];
let releaseA;
api.pages = (path) => path.includes('wiki')
  ? Promise.resolve([{ node_token:'aNode', title:'sample', obj_type:'docx', obj_token:'docA', obj_edit_time:'1000' }])
  : new Promise(resolve => { releaseA = () => resolve([root('p1'), block('p1', 'text', [run('from A')])]); });
const syncPromise = plugin.runImport();
await new Promise(r => setTimeout(r, 10));
plugin.upsertQuickAccount({ id:'user:ou_b', openId:'ou_b', appId:'cli_b', userName:'B', expiresAt: Date.now() + 3600000 });
plugin.bumpSession();
plugin.syncAccountBucket();
releaseA();
await syncPromise;
assert.equal(files.has('Feishu-A/sample.md'), false);
assert.equal(plugin.settings.importedNodes['Feishu-A/sample.md'], undefined);
// Test legacy migration clears old user/refresh tokens and recovers v0.7.0 accounts
secrets.set(QUICK_SECRET_IDS.appSecret, 'legacy_sec');
secrets.set(QUICK_SECRET_IDS.userToken, 'legacy_uat');
secrets.set(QUICK_SECRET_IDS.refreshToken, 'legacy_rt');
plugin.settings.accounts = [{ id:'user:ou_leg', openId:'ou_leg', appId:'cli_leg', userName:'Leg', expiresAt: Date.now() + 3600000 }];
plugin.settings.quickAuth = { appId:'cli_leg', openId:'ou_leg', userName:'Leg', expiresAt: Date.now() + 3600000 };
plugin.migrateQuickAccounts();
assert.equal(plugin.getAccountSecret('user:ou_leg', 'userToken'), 'legacy_uat');
assert.equal(secrets.get(QUICK_SECRET_IDS.userToken), '');
assert.equal(secrets.get(QUICK_SECRET_IDS.refreshToken), '');
// Test v0.8.1 write-lock guard, real OAuth scope check, mid-push relock abort & markdownToFeishuBlocks
const {markdownToFeishuBlocks, scopesForMode, hasWriteScopes} = Plugin._test;
assert(scopesForMode('readonly').every(s => s.includes('read')));
assert(scopesForMode('readwrite').includes('docx:document'));
assert.equal(hasWriteScopes('wiki:wiki:readonly docx:document:readonly'), false);
assert.equal(hasWriteScopes('offline_access wiki:wiki docx:document'), true);
plugin.upsertQuickAccount({ id:'user:ou_ro', openId:'ou_ro', appId:'cli_ro', userName:'MainRO', permissionMode:'readonly', writeUnlocked:false, scope:'wiki:wiki:readonly docx:document:readonly', expiresAt: Date.now() + 3600000 });
assert.throws(() => plugin.assertWriteAllowed(), /只读账号/);
// Readwrite mode but only readonly OAuth scope -> must reject
plugin.upsertQuickAccount({ id:'user:ou_fake_rw', openId:'ou_fake_rw', appId:'cli_rw', userName:'FakeRW', permissionMode:'readwrite', writeUnlocked:true, scope:'wiki:wiki:readonly docx:document:readonly', expiresAt: Date.now() + 3600000 });
assert.throws(() => plugin.assertWriteAllowed(), /缺少写入权限/);
// Real readwrite scope but locked -> must reject, then unlock -> allow
plugin.upsertQuickAccount({ id:'user:ou_rw', openId:'ou_rw', appId:'cli_rw', userName:'NewRW', permissionMode:'readwrite', writeUnlocked:false, scope:'offline_access wiki:wiki docx:document', expiresAt: Date.now() + 3600000 });
assert.throws(() => plugin.assertWriteAllowed(), /写入保护锁/);
plugin.getActiveAccount().writeUnlocked = true;
assert.equal(plugin.assertWriteAllowed().id, 'user:ou_rw');
// Mid-push relock test: must abort BEFORE creating document
let createdNodeCalled = false;
plugin.clientForAccount = async () => {
  await new Promise(r => setTimeout(r, 10));
  return { post: async () => { createdNodeCalled = true; return { node: { obj_token: 'doc_new' } }; } };
};
const pushFile = { path: 'Note.md', basename: 'Note', extension: 'md', text: '# Hi' };
const dest = plugin.getActiveAccount();
plugin.settings.accountStates[dest.id] = {spaces:[{space_id:'sp_b', name:'StudyB'}]};
const pushP = plugin.executePushNote(pushFile, 'user:ou_rw', 'sp_b', 'StudyB');
plugin.getActiveAccount().writeUnlocked = false;
await assert.rejects(pushP, /写入保护锁/);
assert.equal(createdNodeCalled, false);
delete plugin.clientForAccount;
dest.writeUnlocked = true;
plugin.setAccountSecret(dest.id,'appSecret','mock-secret');
plugin.setAccountSecret(dest.id,'userToken','mock-B');
plugin.setAccountSecret(dest.id,'refreshToken','mock-refresh');
plugin.settings.activeAccountId = 'user:ou_ro';
const push = (space='sp_b', file=pushFile) => plugin.executePushNote(file,dest.id,space,'StudyB');
const calls=[];
response=o=>{calls.push(o);return {status:503,json:{code:503}}};
await assert.rejects(push(''),/重新选择/);
await assert.rejects(push('sp_a'),/重新选择/);
assert.equal(calls.length,0);
await assert.rejects(push(),/避免重复推送/);
assert.equal(calls.length,1);
assert.equal(calls[0].headers.Authorization,'Bearer mock-B');
assert(calls[0].url.endsWith('/spaces/sp_b/nodes'));
const okNode={status:200,json:{code:0,data:{node:{obj_token:'mockdoc'}}}};
let batches=0;
response=o=>{
  if(o.url.endsWith('/nodes')) return okNode;
  batches++;
  return {status:502,json:{code:502}};
};
await assert.rejects(push(),/已确认写入 0\/1/);
assert.equal(batches,1);
response=o=>{
  if(o.url.endsWith('/nodes')) return okNode;
  dest.writeUnlocked=false;
  plugin.bumpSession();
  return {status:200,json:{code:0,data:{}}};
};
await assert.rejects(push('sp_b',{...pushFile,text:'line\n'.repeat(51)}),/50\/51/);
dest.writeUnlocked=true;
dest.expiresAt=1;
let refreshCalls=0;
response=o=>{
  refreshCalls++;
  assert(o.url.endsWith('/oauth/token'));
  return {status:200,json:{access_token:'read-only',scope:'wiki:wiki:readonly docx:document:readonly',expires_in:7200}};
};
await assert.rejects(push(),/缺少写入权限/);
assert.equal(refreshCalls,1);
assert.equal(dest.writeUnlocked,false);
assert.equal(dest.scope,'wiki:wiki:readonly docx:document:readonly');
const fb = markdownToFeishuBlocks('---\ntitle: t\n---\n# H1\n- item\n> quote\n```js\n1+1\n```\n---\nhello');
assert.equal(fb.length, 6);
assert.equal(fb[0].block_type, 3);
assert.equal(fb[1].block_type, 12);
assert.equal(fb[2].block_type, 15);
assert.equal(fb[3].block_type, 14);
assert.equal(fb[4].block_type, 22);
assert.equal(fb[5].block_type, 2);
// Knowledge-space creation: isolate B from A, including late responses.
const creator = new Plugin();
const ro={id:'A',permissionMode:'readonly'};
const rw={id:'B',appId:'test',permissionMode:'readwrite',scope:'wiki:wiki docx:document',writeUnlocked:false,expiresAt:Date.now()+3600000};
creator.settings={authMode:'quick',accounts:[ro,rw],activeAccountId:'A'};
creator.getAccountSecret=id=>id+'-test';
let posts=0;
const space={space_id:'123',name:'Study'};
const created={status:200,json:{code:0,data:{space}}};
response=o=>{
  posts++;
  assert.equal(o.headers.Authorization,'Bearer B-test');
  assert.equal(o.method,'POST');
  assert(o.url.endsWith('/wiki/v2/spaces'));
  assert.equal(JSON.parse(o.body).name,'Study');
  return created;
};
await assert.rejects(creator.createWikiSpace('Study'),/只读/);
creator.settings.activeAccountId='B';
await assert.rejects(creator.createWikiSpace('Study'),/保护锁/);
rw.writeUnlocked=true;
await assert.rejects(creator.createWikiSpace('Study','A'),/确认目标账号/);
await assert.rejects(creator.createWikiSpace('  '),/名称/);
assert.equal(posts,0);
creator.fetchSpaces=async()=>[space];
const first=creator.createWikiSpace(' Study ');
await assert.rejects(creator.createWikiSpace('Study'),/重复提交/);
assert.equal((await first).space.space_id,'123');
assert.equal(posts,1);
creator.fetchSpaces=async()=>{throw Error('offline')};
assert.match((await creator.createWikiSpace('Study')).message,/已为.*创建知识库.*刷新未完成.*无需再次创建/);
creator.fetchSpaces=async()=>[];
assert.match((await creator.createWikiSpace('Study')).message,/暂未显示/);
assert.equal(posts,3);
response=()=>{posts++;return {status:503,json:{code:503}}};
await assert.rejects(creator.createWikiSpace('Study'),/未确认创建成功/);
assert.equal(posts,4);
let refreshed=false;
creator.fetchSpaces=async()=>{refreshed=true;return []};
response=()=>{creator.bumpSession();creator.settings.activeAccountId='A';return created};
assert.match((await creator.createWikiSpace('Study')).message,/已为「B」创建.*无需再次创建/);
assert.equal(refreshed,false);
// Test v0.9.0 collectLocalFolderTree + executeBatchPush (auto-create space + hierarchy + pushedNodes)
const {collectLocalFolderTree, countTreeNodes} = Plugin._test;
const mockVault = {
  getAbstractFileByPath: (p) => p === 'Alice-Study' ? {
    name: 'Alice-Study', path: 'Alice-Study', children: [
      { name: '_assets', path: 'Alice-Study/_assets', children: [] },
      { name: 'ML.md', basename: 'ML', extension: 'md', path: 'Alice-Study/ML.md', text: '# ML' },
      { name: 'ML', path: 'Alice-Study/ML', children: [
        { name: 'CNN.md', basename: 'CNN', extension: 'md', path: 'Alice-Study/ML/CNN.md', text: 'CNN body' }
      ] },
      { name: 'Intro.md', basename: 'Intro', extension: 'md', path: 'Alice-Study/Intro.md', text: 'Intro body' }
    ]
  } : null,
  read: async (f) => f.text,
  createFolder: async () => {},
  create: async () => {}
};
const tree = collectLocalFolderTree(mockVault, 'Alice-Study');
assert.equal(countTreeNodes(tree), 3);
assert.equal(tree[0].title, 'ML');
assert.equal(tree[0].file.path, 'Alice-Study/ML.md');
assert.equal(tree[0].children[0].title, 'CNN');
const batchPlugin = new Plugin();
batchPlugin.app = { vault: mockVault };
const bAcct = { id:'user:ou_b', openId:'ou_b', appId:'cli_b', userName:'Bob', permissionMode:'readwrite', scope:'wiki:wiki docx:document', writeUnlocked:true, expiresAt: Date.now()+3600000 };
batchPlugin.settings = { authMode:'quick', accounts:[bAcct], activeAccountId:'user:ou_b', accountStates:{}, spaces:[] };
batchPlugin.getAccountSecret = () => 'tok_b';
batchPlugin.saveData = async () => {};
let nodeSeq = 0;
const createdParents = [];
response = (o) => {
  if (o.url.endsWith('/wiki/v2/spaces')) return { status:200, json:{ code:0, data:{ space:{ space_id:'sp_new', name:'Study' } } } };
  if (o.url.endsWith('/nodes')) {
    const body = JSON.parse(o.body);
    createdParents.push({ title: body.title, parent: body.parent_node_token || '' });
    nodeSeq++;
    return { status:200, json:{ code:0, data:{ node:{ node_token:'nt_'+nodeSeq, obj_token:'doc_'+nodeSeq } } } };
  }
  return { status:200, json:{ code:0, data:{} } };
};
const batchRes = await batchPlugin.executeBatchPush({ localDir:'Alice-Study', targetAccountId:'user:ou_b', autoCreateSpace:true, newSpaceName:'Study' });
assert.equal(batchRes.spaceId, 'sp_new');
assert.equal(batchRes.createdCount, 3);
assert.equal(batchRes.skippedCount, 0);
assert.equal(batchRes.failedCount, 0);
assert.equal(createdParents.find(x => x.title === 'CNN').parent, 'nt_1');
assert(batchPlugin.settings.accountStates['user:ou_b'].pushedNodes['sp_new::Alice-Study/ML/CNN.md']);
const prevResp = response;
// Remote scan 403 must abort immediately without creating any duplicate nodes
let dupCreates = 0;
response = (o) => {
  if (!o.method && o.url.includes('/nodes')) return { status:403, json:{ code:403 } };
  if (o.method === 'POST' && o.url.includes('/nodes')) dupCreates++;
  return prevResp(o);
};
await assert.rejects(batchPlugin.executeBatchPush({ localDir:'Alice-Study', targetAccountId:'user:ou_b', targetSpaceId:'sp_new', targetSpaceName:'Study', autoCreateSpace:false }), /核对目标知识库已有节点失败/);
assert.equal(dupCreates, 0);
// Re-locking during vault.read() must abort BEFORE creating any node
let relockCreates = 0;
const origRead = mockVault.read;
mockVault.read = async (f) => { bAcct.writeUnlocked = false; return origRead(f); };
response = (o) => {
  if (!o.method && o.url.includes('/nodes')) return { status:200, json:{ code:0, data:{ items:[], has_more:false } } };
  if (o.method === 'POST' && o.url.includes('/nodes')) relockCreates++;
  return prevResp(o);
};
await assert.rejects(batchPlugin.executeBatchPush({ localDir:'Alice-Study', targetAccountId:'user:ou_b', targetSpaceId:'sp_new', targetSpaceName:'Study', autoCreateSpace:false }), /写入保护锁/);
assert.equal(relockCreates, 0);
mockVault.read = origRead;
bAcct.writeUnlocked = true;
// Re-running batch push on same space skips all 3 when remote nodes still exist
response = (o) => {
  if (!o.method && o.url.includes('/nodes')) {
    return { status:200, json:{ code:0, data:{ items:[{node_token:'nt_1'},{node_token:'nt_2'},{node_token:'nt_3'}], has_more:false } } };
  }
  return prevResp(o);
};
const batchRes2 = await batchPlugin.executeBatchPush({ localDir:'Alice-Study', targetAccountId:'user:ou_b', targetSpaceId:'sp_new', targetSpaceName:'Study', autoCreateSpace:false });
assert.equal(batchRes2.createdCount, 0);
assert.equal(batchRes2.skippedCount, 3);
// When remote nodes are deleted on Feishu, re-running batch push re-uploads all 3
response = (o) => (!o.method && o.url.includes('/nodes')) ? { status:200, json:{ code:0, data:{ items:[], has_more:false } } } : prevResp(o);
const batchRes3 = await batchPlugin.executeBatchPush({ localDir:'Alice-Study', targetAccountId:'user:ou_b', targetSpaceId:'sp_new', targetSpaceName:'Study', autoCreateSpace:false });
assert.equal(batchRes3.createdCount, 3);
assert.equal(batchRes3.skippedCount, 0);
// Test inline formatting & todo block
const richBlocks = markdownToFeishuBlocks('- [x] **bold** `code` [link](https://example.com) $x^2$');
assert.equal(richBlocks[0].block_type, 17);
assert.equal(richBlocks[0].todo.style.done, true);
assert(richBlocks[0].todo.elements.some(e => e.text_run?.text_element_style?.bold));
assert(richBlocks[0].todo.elements.some(e => e.text_run?.text_element_style?.inline_code));
assert(richBlocks[0].todo.elements.some(e => e.text_run?.text_element_style?.link?.url === 'https://example.com'));
assert(richBlocks[0].todo.elements.some(e => e.equation?.content === 'x^2'));
// Test v0.9.3 centered display math, code language, local image & Markdown table
const advBlocks = markdownToFeishuBlocks('$$\nq = \\begin{bmatrix} q_1 \\\\ q_2 \\end{bmatrix}\n$$\n![飞书图片](./_assets/pic1.png)\n```python\nprint(1)\n```\n| A | B |\n| --- | --- |\n| 1 | 2 |');
assert.equal(advBlocks.length, 4);
assert.equal(advBlocks[0].text.elements[0].equation.content, 'q = \\begin{bmatrix} q_1 \\\\ q_2 \\end{bmatrix}');
assert.equal(advBlocks[0].text.style.align, 2);
assert.equal(advBlocks[1]._image.relPath, '_assets/pic1.png');
assert.equal(advBlocks[2].code.style.language, 49);
assert.equal(advBlocks[3]._table.cols, 2);
assert.equal(advBlocks[3]._table.rows.length, 2);

{
// Re-run an interrupted batch against a simulated remote tree.
const opts={localDir:'Alice-Study',targetAccountId:bAcct.id,targetSpaceId:'sp_new'};
const bucket=batchPlugin.settings.accountStates[bAcct.id];
bucket.pushedNodes={};
const remote=[], saved=[];
let stopOnce=true, empty=false, patches=0, docWrites=0;
batchPlugin.saveData=async()=>saved.push(JSON.stringify(bucket.pushedNodes));
const fakeApi={
  pages:async()=>remote,
  post:async(path,body)=>{
    if(path.endsWith('/nodes')){
      const node={node_token:'n'+remote.length,obj_token:'d'+remote.length,obj_type:'docx',title:body?.title||''};
      remote.push(node); return {node};
    }
    docWrites++;
    if(stopOnce){stopOnce=false;throw Error('timeout');}
    return {children:[{block_id:'img'+docWrites}]};
  },
  get:async path=>{
    const block_id=path.split('/').pop();
    return {block:{block_id,children:empty?[]:['occupied'],image:{}}};
  },
  uploadDocxImage:async()=> 'mock-image',
  patch:async()=>{patches++}
};
batchPlugin.clientForAccount=async()=>fakeApi;
const interrupted=await batchPlugin.executeBatchPush(opts);
assert.equal(interrupted.failedCount,1);
assert.equal(interrupted.skippedCount,1);
assert.equal(JSON.parse(saved[0])['sp_new::Alice-Study/ML.md'].status,'pending');
assert.equal((await batchPlugin.executeBatchPush(opts)).partialCount,1);
assert.equal(remote.length,3);
empty=true;
await batchPlugin.executeBatchPush(opts);
assert.equal(remote.length,3);
assert.equal(bucket.pushedNodes['sp_new::Alice-Study/ML.md'].status,'completed');
bucket.pushedNodes={};
bucket.importedNodes={};
remote.length=0;
mockVault.read=async()=> '![pic](./_assets/pic.png)';
assert.equal((await batchPlugin.executeBatchPush(opts)).partialCount,3);
const one=await batchPlugin.executePushNote(tree[0].file,bAcct.id,'sp_new','Study');
assert.deepEqual(one.failedImages,['_assets/pic.png']);
const lookup=mockVault.getAbstractFileByPath;
mockVault.getAbstractFileByPath=path=>path.endsWith('pic.png')?{path}:lookup(path);
mockVault.readBinary=async()=>new Uint8Array([1,2]).buffer;
const beforeRepair=remote.length;
assert.equal((await batchPlugin.executeBatchPush(opts)).partialCount,0);
assert.equal(patches,3);
assert.equal(remote.length,beforeRepair);
await batchPlugin.executeBatchPush(opts);
assert.equal(patches,3);
mockVault.read=async()=> '| A | B |\n| --- | --- |\n| 1 | 2 |';
await assert.rejects(batchPlugin.executePushNote(tree[0].file,bAcct.id,'sp_new','Study'),/缺少单元格 ID/);
}
console.log('OK: offline sync, preview, assets, pagination, rendering, local edits, warnings, v0.9.5 recovery & image repair');
}
test().catch(e=>{console.error(e,output);process.exitCode=1});
