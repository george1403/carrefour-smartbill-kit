const path = require('path'); const ROOT = path.join(__dirname, '../..');
const { chromium } = require(path.join(ROOT, 'node_modules/playwright')); const fs = require('fs'), Module = require('module');
const { srv, state, setCodes, setBad } = require('./server.js');
const swPath = path.join(ROOT, 'src/smartbillWeb.js'); const m = new Module(swPath, module); m.filename = swPath; m.paths = Module._nodeModulePaths(path.join(ROOT, 'src'));
m._compile(fs.readFileSync(swPath, 'utf8') + '\nmodule.exports.Guard = Guard;', swPath); const { Guard } = m.exports;
const R = require(path.join(ROOT, 'src/productResolver.js'));
const res = []; const T = (n, ok, ev) => { res.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'} ${n}${ev ? ' :: ' + ev : ''}`); };
(async () => {
  await new Promise(r => srv.listen(8443, r));
  let browser = await chromium.launch({ args: ['--host-resolver-rules=MAP cloud.smartbill.ro 127.0.0.1:8443, MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'] });
  let ctx = await browser.newContext({ ignoreHTTPSErrors: true }); const guard = new Guard(() => {}); guard.loginPhase = false; await guard.attach(ctx);
  let page = await ctx.newPage(); const fresh = async () => { 
    try {
      await page.close().catch(() => {}); 
      page = await ctx.newPage(); 
    } catch (e) {
      // R3: browser/context may be closed after guard block, recreate
      try {
        await browser.close().catch(() => {});
      } catch {}
      browser = await chromium.launch({ args: ['--host-resolver-rules=MAP cloud.smartbill.ro 127.0.0.1:8443, MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'] });
      ctx = await browser.newContext({ ignoreHTTPSErrors: true });
      await guard.attach(ctx);
      page = await ctx.newPage();
    }
  }; const log = () => {};
  const profile = { cfg: { smartbill: { carrefourUnit: 'A' } } };
  const line = { name: 'TEST PRODUS NOU 400G', ean: '739113583999', carrefourCode: '14534999', vat: 11, price: 21.61, unitCode: 'A' };
  const W = () => state.writes[state.writes.length - 1];
  // A. create, account WITH product codes (Delios-like)
  setCodes(true); let plan = R.planAutoCreate(line, profile, log); let err = null;
  try { await R.createProduct(page, guard, plan, { log }); } catch (e) { err = e; }
  T('A1 createProduct completes on real-DOM fixture (codes visible)', !err, err && err.message.slice(0, 200));
  T('A1-plan planAutoCreate Cota TVA label matches the real option "11 %"', plan['Cota TVA'] === '11 %', JSON.stringify(plan['Cota TVA']));
  if (err) { await fresh(); plan = { ...plan, 'Cota TVA': '11 %' }; err = null; try { await R.createProduct(page, guard, plan, { log }); } catch (e) { err = e; } T('A1b same create with label patched to "11 %"', !err, err && err.message.slice(0, 160)); }
  const a = W() && W().kind === 'add' ? W().p : null;
  T('A2 body addProduct= with name/code/price>0/unit/VAT 11 %/RON', !!a && a.name === line.name && a.code === line.ean && parseFloat(a.price) > 0 && a.um === 'A' && a.vat === '11 %' && a.currency === 'RON - Leu', JSON.stringify(a));
  T('A3 unit picked from autocomplete', !!a && a.umPicked === true);
  T('A4 description has EAN + CF code', !!a && /739113583999/.test(a.description) && /14534999/.test(a.description), a && a.description);
  T('A5 guard: 0 blocked, exactly 1 write allowed', guard.blocked.length === 0 && guard.writes.length === 1, `blocked=${guard.blocked.length} writes=${guard.writes.length}`);
  T('A6 guard.writeRe restored to null after create', guard.writeRe === null);
  // B. create, account WITHOUT product codes (partner shape) 
  setCodes(false); await fresh(); const n0 = state.writes.length; err = null; plan = R.planAutoCreate({ ...line, name: 'TEST PRODUS NOU 150G', ean: '739113583888', carrefourCode: '14534888' }, profile, log); plan['Cota TVA'] = '11 %';
  try { await R.createProduct(page, guard, plan, { log }); } catch (e) { err = e; }
  const b = state.writes.length > n0 ? W().p : null;
  T('B1 create on account without #product_code works, identifiers only in Descriere', !err && !!b && b.code === '' && /739113583888/.test(b.description), err ? err.message.slice(0, 160) : JSON.stringify(b));
  // C. fix
  setCodes(true);
  const fixes = [{ field: 'Cod', to: '739113583031' }, { field: 'Descriere', to: '14534188' }];
  let n = state.writes.length; err = null; try { await R.fixProduct(page, guard, '29317678', fixes, { name: 'SARATELE CHIMEN 400G', log }); } catch (e) { err = e; }
  let e1 = state.writes.length > n ? W().p : null;
  T('C1 fixProduct 2-click flow on page-1 product, sends editProduct=', !err && !!e1 && e1.id === '29317678', err ? err.message.slice(0, 200) : JSON.stringify(e1));
  T('C2 empty Cod filled with EAN, non-empty Descriere (CF code) not overwritten, name/price untouched', !!e1 && e1.code === '739113583031' && e1.description === '14534188' && e1.name === 'SARATELE CHIMEN 400G' && e1.price === '21.61', JSON.stringify(e1));
  n = state.writes.length; err = null; try { await R.fixProduct(page, guard, '29317700', [{ field: 'Cod', to: '739113583055' }, { field: 'Descriere', to: '14534190' }], { name: 'SARATELE FENICUL CARBUNE 400G', log }); } catch (e) { err = e; }
  e1 = state.writes.length > n ? W().p : null;
  T('C3 non-empty Cod "SKU-ORIG" NOT overwritten, empty Descriere filled', !err && !!e1 && e1.code === 'SKU-ORIG' && e1.description === '14534190', err ? err.message.slice(0, 200) : JSON.stringify(e1));
  n = state.writes.length; err = null; try { await R.fixProduct(page, guard, '29317999', fixes, { name: 'SARATELE LATE ROW', log }); } catch (e) { err = e; }
  T('C4 fixProduct on a product beyond first 50 rows (catalog 425 rows; partner has 425)', !err && state.writes.length > n, err ? err.message.slice(0, 200) : 'ok');
  // D. no-code account: fix of Cod
  setCodes(false); n = state.writes.length; err = null; try { await R.fixProduct(page, guard, '29317678', [{ field: 'Cod', to: '739113583031' }], { name: 'SARATELE CHIMEN 400G', log }); } catch (e) { err = e; }
  T('D1 no-code account, Cod-only fix must NOT issue a write (field hidden => nothing to change)', !err && state.writes.length === n, `writes sent=${state.writes.length - n} err=${err && err.message.slice(0, 100)}`);
  // E. a write that the guard blocks (save sends an unexpected body) must be DETECTED: error thrown, 0 writes reach the server
  setBad(true); setCodes(true); await fresh(); let nb = guard.blocked.length; n = state.writes.length; err = null; try { await R.fixProduct(page, guard, '29000010', [{ field: 'Cod', to: '739113583031' }], { name: 'PRODUS FILLER 10', log }); } catch (e) { err = e; }
  T('E1 fixProduct: guard-blocked save is detected (throws) and nothing is written', !!err && state.writes.length === n, err ? err.message.slice(0, 140) : 'NO ERROR (blocked write reported as success)');
  T('E1b guard.blocked grew for the unexpected body', guard.blocked.length > nb, `blocked=${guard.blocked.length - nb}`);
  T('E1c guard.writeRe restored after failed fix', guard.writeRe === null);
  await fresh(); nb = guard.blocked.length; n = state.writes.length; err = null; try { await R.createProduct(page, guard, R.planAutoCreate({ ...line, name: 'BAD SAVE', ean: '739113500001', carrefourCode: '1' }, profile, log), { log }); } catch (e) { err = e; }
  T('E2 createProduct: guard-blocked save is detected (throws) and nothing is written', !!err && state.writes.length === n, err ? err.message.slice(0, 140) : 'NO ERROR');
  T('E2c guard.writeRe restored after failed create', guard.writeRe === null);
  setBad(false);
  console.log(`\nguard: blocked=${JSON.stringify(guard.blocked.map(x => x.method + ' ' + x.url))} writes=${guard.writes.length}; posts to fixture ajax: ${state.posts.length}; add/edit writes: ${state.writes.map(w => w.kind).join(',')}`);
  const passed = res.filter(Boolean).length;
  console.log(`DOMFIX ${passed}/${res.length}`);
  // R5.6-1: exit 1 on any failure (was always 0)
  await browser.close(); srv.close(); process.exit(passed === res.length ? 0 : 1);
})().catch(e => { console.error('HARNESS ERROR', e); process.exit(2); });
