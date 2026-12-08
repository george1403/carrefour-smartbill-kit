// Fixture test (offline, no SmartBill): runs the REAL source segments of src/fillInvoice.js (dates+delivery address block, and the
// final due-date check) against a DOM modelled on Alexandru's screenshot (client with zero delivery addresses: hidden
// #client_delivery_address_input.no-display + link "+ Adauga adresa de livrare").
// usage: node scripts/test-address-due-fixture.js [kitRoot=.]
const KIT = process.argv[2] || '.'; const fs = require('fs'), path = require('path'), os = require('os');
const { chromium } = require('playwright');
// ---- build an instrumented copy of fillInvoice.js whose module scope exposes the two real segments
const src = fs.readFileSync(KIT + '/src/fillInvoice.js', 'utf8').split('\n');
const iA = src.findIndex(l => /await setDate\(page, '', plan\.issueDate/.test(l)), eA = src.findIndex(l => /\/\/ series \(set after client\/address/.test(l));
const iB = src.findIndex(l => /final due date check before save/.test(l)), eB = src.findIndex((l, i) => i > iB && /if \(opts\.probeSave && !issue\)/.test(l));
if (iA < 0 || eA < 0) throw new Error('segment A markers not found'); const segA = src.slice(iA, eA).join('\n'); const segB = iB >= 0 ? src.slice(iB, eB).join('\n') : null;
const kitRoot = path.resolve(KIT); const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'fixt-')); fs.cpSync(kitRoot + '/src', tmp + '/src', { recursive: true }); fs.symlinkSync(kitRoot + '/node_modules', tmp + '/node_modules'); fs.cpSync(kitRoot + '/data', tmp + '/data', { recursive: true }); fs.copyFileSync(kitRoot + '/package.json', tmp + '/package.json');
fs.appendFileSync(tmp + '/src/fillInvoice.js', `\nmodule.exports.__segA = async function (page, ctx) { const { cfg, cf, order, plan, result, s, issue, log, disc, shot, out } = ctx;\n${segA}\n};\n` +
  (segB ? `module.exports.__segB = async function (page, ctx) { const { plan, log } = ctx;\n${segB}\n};\n` : ''));
const FI = require(tmp + '/src/fillInvoice.js');
// ---- fixture page (mock order with store GLN)
const order = { store: { gln: '5942100000019', name: 'Carrefour Bucuresti', street: 'Str. Exemplu 123', city: 'Sector 2', county: 'Bucuresti', rawCity: 'Bucuresti Sector 2' } };
const HTML = mode => `<html><body>
<input id="client_name" value="CARREFOUR ROMANIA SA">
<div id="datesblock">Data <input id="day"><input id="month"><input id="year"> Termen <input id="due_day"><input id="due_month"><input id="due_year"></div>
<div class="modal" id="mod_decoy" style="display:none"><div class="modal-header">${/decoy/.test(mode) ? '<span>Adauga adresa de livrare</span>' : '<h4 class="modal-title">Adauga adresa de livrare</h4>'}</div>
 <div class="modal-body"><input id="mida-name"><input id="mida-address"><input id="mida-county-input" class="ac"><input id="mida-city-input" class="ac"><input id="mida-location-id"><input id="mida-location-type-id-input" class="ac">
 <a class="btn btn-secondary" id="ren">Renunta</a><a class="btn btn-primary" id="addbtn">Adauga</a></div></div>
${/nolink/.test(mode) ? '' : '<a id="lnk" href="#">+ Adauga adresa de livrare</a>'}
<input type="text" id="client_delivery_address_input" class="form-control ui-autocomplete-input ${/hasaddr/.test(mode) ? '' : 'no-display'}" autocomplete="off" value="${/stale|unsel|notsaved/.test(mode) ? 'Fara adresa de livrare' : ''}">
<style>.no-display{display:none}.modal.in{display:block}</style>
<script>
window.__S = { list: [], sel: null };
window.$ = { ajax: () => ({ done(cb) { setTimeout(() => cb({ addresses: JSON.parse(JSON.stringify(window.__S.list)) })); return this; }, fail() { return this; } }) };
window.SmartBill = { require: () => ({ setDeliveryAddress(a) { window.__S.sel = a.id; const i = document.getElementById('client_delivery_address_input'); i.classList.remove('no-display'); i.value = a.description; }, getSelectedDeliveryAddrId() { return window.__S.sel; } }) };
const $ = id => document.getElementById(id); const mode = ${JSON.stringify(mode)};
function plus(n, from) { const d = new Date(from); d.setDate(d.getDate() + n); return d; }
const pad = n => String(n).padStart(2, '0');
function setDue(d) { $('due_day').value = pad(d.getDate()); $('due_month').value = pad(d.getMonth() + 1); $('due_year').value = d.getFullYear(); }
function issue() { return new Date(+$('year').value, +$('month').value - 1, +$('day').value); }
['day', 'month', 'year'].forEach(k => $(k).addEventListener('change', () => { if (/transient/.test(mode)) setTimeout(() => setDue(plus(30, issue())), 2000); }));
['due_day', 'due_month', 'due_year'].forEach(k => $(k).addEventListener('change', () => { if (/persistent/.test(mode)) setTimeout(() => setDue(plus(30, issue())), 700); }));
function openModal() { $('mod_decoy').className = 'modal in'; $('mod_decoy').style.display = 'block'; }
if ($('lnk')) $('lnk').onclick = e => { e.preventDefault(); openModal(); };
$('addbtn').onclick = () => {
  if (/stale|unsel|notsaved/.test(mode)) { // models the REAL no-address page: input stays the hidden default, the address lives in SmartBill's own state
    if (/notsaved/.test(mode)) { const e = document.createElement('div'); e.className = 'has-error'; e.textContent = 'Judetul este invalid'; $('mod_decoy').querySelector('.modal-body').appendChild(e); return; }
    window.__S.list.push({ id: 777, description: $('mida-name').value, locationId: $('mida-location-id').value, address: $('mida-address').value });
    window.__S.sel = /stale/.test(mode) ? 777 : null; $('mod_decoy').style.display = 'none'; $('mod_decoy').className = 'modal'; return; }
  $('mod_decoy').style.display = 'none';  $('mod_decoy').className = 'modal'; $('client_delivery_address_input').classList.remove('no-display'); $('client_delivery_address_input').value = $('mida-name').value + ' ' + $('mida-location-id').value; };
$('ren').onclick = () => { $('mod_decoy').style.display = 'none'; };
// autocomplete for the three #mida-*-input fields + "add new" row for the has-addresses variant
function ul(items) { document.querySelectorAll('ul.ui-autocomplete').forEach(u => u.remove()); const u = document.createElement('ul'); u.className = 'ui-autocomplete'; items.forEach(([t, cls, fn]) => { const li = document.createElement('li'); li.className = cls || 'ui-menu-item'; li.textContent = t; li.onclick = fn; u.appendChild(li); }); document.body.appendChild(u); }
document.querySelectorAll('.ac').forEach(i => i.addEventListener('input', () => ul([[i.id.includes('county') ? 'Bucuresti' : i.id.includes('city') ? 'Sector 2' : '0088 - GLN', 'ui-menu-item', () => { i.value = i.id.includes('county') ? 'Bucuresti' : i.id.includes('city') ? 'Sector 2' : '0088'; document.querySelectorAll('ul.ui-autocomplete').forEach(u => u.remove()); }]])));
$('client_delivery_address_input').addEventListener('click', () => { if (/hasaddr/.test(mode)) ul([['+ Adauga adresa noua', 'client-add-new', () => { document.querySelectorAll('ul.ui-autocomplete').forEach(u => u.remove()); openModal(); }]]); });
// SmartBill's default state after the client is picked: due = issue + 30 (the 30 de zile term)
setDue(plus(30, new Date('2026-12-08')));
</script></body></html>`;
let pass = 0, fail = 0; const T = (n, ok, ev) => { ok ? pass++ : fail++; console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${ev ? ' :: ' + ev : ''}`); };
const mkCtx = (out0, issueDate = '2026-12-08', dueDate = '2026-12-15') => ({ out: out0 || fs.mkdtempSync(path.join(require('os').tmpdir(), 'fx-out-')), cfg: { smartbill: { carrefourClientId: 37331012 } }, cf: { client: {} }, order, plan: { issueDate, dueDate, series: 'VF' }, result: {}, s: { guard: {} }, issue: true, log: m => LOG.push(m), disc: '/nonexistent', shot: async () => '' });
let LOG = [];
(async () => {
  const br = await chromium.launch(); const run = async (mode, ctx, seg = '__segA') => { LOG = []; const pg = await br.newPage(); await pg.setContent(HTML(mode)); const t0 = Date.now(); let err = null;
    try { await FI[seg](pg, ctx); } catch (e) { err = e; } const dueV = await pg.evaluate(() => ['due_day', 'due_month', 'due_year'].map(i => document.getElementById(i).value).join('/')).catch(() => '?'); const addr = await pg.inputValue('#client_delivery_address_input').catch(() => '?'); await pg.close(); return { err, ms: Date.now() - t0, dueV, addr, ctx }; };
  // A: delivery address
  let r = await run('plain', mkCtx()); T('A1 no-address client: link -> modal -> address added, no hang', !r.err && r.ctx.result.deliveryAddress === 'adaugata la clientul Carrefour', r.err ? r.err.message.slice(0, 200) : `${r.ms} ms, address="${r.addr}"`);
  r = await run('plain-decoy', mkCtx()); T('A2 (decoy) hidden modal title <span>"Adauga adresa de livrare" earlier in DOM than the link (decoy) -> still works', !r.err && r.ctx.result.deliveryAddress === 'adaugata la clientul Carrefour', r.err ? r.err.message.slice(0, 200) : `${r.ms} ms`);
  const o3 = fs.mkdtempSync(path.join(require('os').tmpdir(), 'fx-a3-')); r = await run('nolink', mkCtx(o3)); const dumpHint = r.err && /98-adresa/.test(r.err.message); T('A3 no input AND no link -> clear RO NEEDS_HUMAN error (not ReferenceError / not Playwright timeout), HTML dump written', !!r.err && r.err.code === 'NEEDS_HUMAN' && /Clientul nu are adrese/.test(r.err.message) && fs.existsSync(path.join(o3, '98-adresa-blocat.html')) && r.ms < 8000, r.err ? `(${r.ms} ms, dump=${fs.existsSync(path.join(o3, '98-adresa-blocat.html'))}) ` +  `${r.err.code || r.err.name}: ${r.err.message.slice(0, 160)}` : 'no error thrown');
  r = await run('hasaddr', mkCtx()); T('A4 regression: client WITH addresses (input visible, dropdown "add new") still works', !r.err && r.ctx.result.deliveryAddress === 'adaugata la clientul Carrefour', r.err ? r.err.message.slice(0, 200) : `${r.ms} ms`);
  const o5 = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-a5-')); r = await run('plain-stale', mkCtx(o5)); T('A5 REAL no-address page: address saved + selected inside SmartBill, hidden input keeps "Fara adresa de livrare" -> must succeed (verify by selected id, not input text)', !r.err && /adaugata/.test(String(r.ctx.result.deliveryAddress)), r.err ? r.err.message.slice(0, 160) : `${r.ms} ms, ${r.ctx.result.deliveryAddress}`);
  r = await run('plain-unsel', mkCtx(o5)); T('A6 REAL no-address page: address saved but NOT selected -> kit must select it with SmartBill setDeliveryAddress and verify getSelectedDeliveryAddrId', !r.err && /adaugata/.test(String(r.ctx.result.deliveryAddress)), r.err ? r.err.message.slice(0, 160) : `${r.ms} ms, ${r.ctx.result.deliveryAddress}`);
  const o7 = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-a7-')); r = await run('plain-notsaved', mkCtx(o7)); T('A7 modal save rejected (validation error, nothing saved) -> NEEDS_HUMAN RO error that quotes the modal error + HTML dump 98-adresa-blocat.html, no silent success', !!r.err && r.err.code === 'NEEDS_HUMAN' && /Judetul este invalid/.test(r.err.message + (fs.existsSync(path.join(o7, '98-adresa-blocat.html')) ? fs.readFileSync(path.join(o7, '98-adresa-blocat.html'), 'utf8') : '')) && fs.existsSync(path.join(o7, '98-adresa-blocat.html')), r.err ? `${r.err.code || r.err.name}: ${r.err.message.slice(0, 140)}` : 'no error');
  // D: due date
  r = await run('hasaddr', mkCtx()); T('D0 baseline: SmartBill default 30d term is overridden -> due 15/12/2026', !r.err && r.dueV === '15/12/2026', `due=${r.dueV}`);
  r = await run('hasaddr-transient', mkCtx()); T('D1 SmartBill re-applies +30d ~2 s after the issue-date change -> retry ends at issue+7', !r.err && r.dueV === '15/12/2026', r.err ? r.err.message.slice(0, 160) : `due=${r.dueV}, log=${LOG.filter(x => /setDate/.test(x)).join(' | ')}`);
  r = await run('hasaddr-persistent', mkCtx()); T('D2 SmartBill resets after EVERY due change -> aborts with clear NEEDS_HUMAN (no silent 30-day draft)', !!r.err && r.err.code === 'NEEDS_HUMAN' && /scadenta/i.test(r.err.message), r.err ? r.err.message.slice(0, 140) : `no error, due=${r.dueV}`);
  if (segB) { r = await run('hasaddr', mkCtx(), '__segB'); T('D3 final pre-save check: due still default 30d (reset after our fill) -> throws', !!r.err && r.err.code === 'NEEDS_HUMAN', r.err ? r.err.message.slice(0, 120) : 'no error');
    const pg = await br.newPage(); await pg.setContent(HTML('hasaddr')); await pg.evaluate(() => { due_day.value = '15'; due_month.value = '12'; due_year.value = '2026'; }); let e2 = null; try { await FI.__segB(pg, mkCtx()); } catch (e) { e2 = e; } T('D4 final pre-save check passes when due = issue+7', !e2, e2 && e2.message.slice(0, 100)); await pg.close(); }
  else T('D3/D4 final pre-save due check present', false, 'segment not found');
  console.log(`\n${pass} pass, ${fail} fail`); await br.close(); process.exit(fail ? 1 : 0);
})();
