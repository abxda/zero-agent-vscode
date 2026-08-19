const { spawn } = require('child_process');
const p = spawn('zero', ['acp'], { cwd: process.argv[2] });
let id = 0, pending = {};
let buf = '';
p.stdout.on('data', d => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i+1); if (line.trim()) onMsg(JSON.parse(line)); } });
p.stderr.on('data', d => process.stderr.write('[stderr] ' + d));
function send(o){ p.stdin.write(JSON.stringify(o)+'\n'); }
function call(method, params){ return new Promise((res, rej) => { const i = ++id; pending[i] = {res, rej}; send({jsonrpc:'2.0', id:i, method, params}); }); }
function onMsg(m){
  if (m.id !== undefined && (m.result !== undefined || m.error)) { const pr = pending[m.id]; delete pending[m.id]; m.error ? pr.rej(m.error) : pr.res(m.result); return; }
  if (m.method === 'session/update') { const u = m.params.update; if (u.sessionUpdate==='agent_message_chunk') process.stdout.write(u.content.text); else if (u.sessionUpdate==='agent_thought_chunk') process.stdout.write('\x1b[2m'+u.content.text+'\x1b[0m'); else console.log('\n[update]', JSON.stringify(u).slice(0,300)); return; }
  if (m.method === 'session/request_permission') { console.log('\n[PERMISSION]', JSON.stringify(m.params).slice(0,400)); send({jsonrpc:'2.0', id:m.id, result:{outcome:{outcome:'selected', optionId: m.params.options[0].optionId}}}); return; }
  console.log('[other]', JSON.stringify(m).slice(0,300));
}
(async () => {
  console.log('init:', JSON.stringify(await call('initialize', {protocolVersion:1, clientCapabilities:{fs:{readTextFile:false, writeTextFile:false}, terminal:false}, clientInfo:{name:'test', version:'0'}})));
  const s = await call('session/new', {cwd: process.argv[2], mcpServers: []});
  console.log('session:', JSON.stringify(s));
  const r = await call('session/prompt', {sessionId: s.sessionId, prompt:[{type:'text', text: process.argv[3]}]});
  console.log('\nresult:', JSON.stringify(r));
  p.kill();
})().catch(e => { console.error('ERR', e); p.kill(); });
