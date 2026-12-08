// Local DOM-fixture of SmartBill Nomenclator>Produse built from selcheck/2-add-modal.json + 3-edit-modal.json (real ids/labels/options).
// Serves https://cloud.smartbill.ro/* ONLY via chromium --host-resolver-rules (nothing leaves the box). Records every POST.
const https = require('https'), fs = require('fs');
const catalog = [];
for (let i = 0; i < 425; i++) catalog.push({ id: String(29000000 + i), name: 'PRODUS FILLER ' + i, code: '', description: '', price: '10.00', um: 'buc', vat: '11 %', cur: 'RON - Leu' });
catalog[3] = { id: '29317678', name: 'SARATELE CHIMEN 400G', code: '', description: '14534188', price: '21.61', um: 'buc', vat: '11 %', cur: 'RON - Leu' };       // page 1, empty Cod, Descriere has CF code (partner shape)
catalog[4] = { id: '29317700', name: 'SARATELE FENICUL CARBUNE 400G', code: 'SKU-ORIG', description: '', price: '23.05', um: 'buc', vat: '11 %', cur: 'RON - Leu' };   // Cod set (must NOT be overwritten), Descriere empty
catalog[300] = { id: '29317999', name: 'SARATELE LATE ROW', code: '', description: '', price: '5.00', um: 'buc', vat: '11 %', cur: 'RON - Leu' };   // beyond first 50 rows
const state = { writes: [], posts: [], codesVisible: true, bad: false };
const vatOpts = ['11 %', '13.50 %', '6 %', '22 %', '20 %', '0 %'], curOpts = ['RON - Leu', 'EUR - Euro', 'USD - Dolar'];
const opts = a => a.map(o => `<option value="${o}">${o}</option>`).join('');
const html = () => `<!doctype html><html><head><meta charset=utf8><title>Nomenclatoare Produse</title><style>.modal{display:none}.modal.in{display:block}</style></head><body>
<button id="show_add_product_modal" class="btn btn-primary">Produs</button>
<input id="search_field" class="form-control" type="text" placeholder="Cautare rapida (ex: factura 0001)">
<table id="products_datatable"><thead><tr><th></th><th>Denumire</th><th>Descriere</th><th>Cod</th><th>Pret standard</th><th>U.M.</th><th>Actiuni</th></tr></thead><tbody></tbody></table>
<div id="add-product-modal" class="modal fade"><h4>Adaugare produs</h4>
 <input id="add_product_name" class="cloud-input" type="text"><textarea id="add_product_description" class="product_description"></textarea>
 <div id="code_wrap" style="${state.codesVisible ? '' : 'display:none'}"><input id="product_code" class="cloud-input" type="text"></div>
 <input id="add_product_price" class="cloud-input input-numeric-validation" type="text">
 <input id="add_product_um" name="add_product_um" class="cloud-input ui-autocomplete-input" type="text" autocomplete="off">
 <select id="add_product_currency" name="add_product_currency">${opts(curOpts)}</select><select id="add_product_vat_code" name="add_product_vat_code">${opts(vatOpts)}</select>
 <input type="radio" id="adaugare_nomenclator_produs_da" name="add_product_vat_included" value="true"><input type="radio" id="adaugare_nomenclator_produs_nu" name="add_product_vat_included" value="false" checked>
 <a id="add_product" class="btn btn-primary btn-emitere" href="javascript:void(0);">Adauga produs</a></div>
<div id="view-edit-modal" class="modal fade"><h4 id="vt">Vizualizare date produs</h4><input type="hidden" id="view_product_id">
 <input id="view_product_name" class="disabled" type="text"><textarea id="view_product_description" class="product_description disabled"></textarea>
 <div style="${state.codesVisible ? '' : 'display:none'}"><input id="view_product_code" class="disabled" type="text"></div>
 <input id="view_product_price" class="disabled" type="text"><input id="view_product_um" name="view_product_um" class="disabled ui-autocomplete-input" type="text">
 <select id="view_product_currency" class="disabled">${opts(curOpts)}</select><select id="view_product_vat_code" class="disabled">${opts(vatOpts)}</select>
 <button class="btn btn-primary editBtn">Modifica produs</button></div>
<ul class="ui-autocomplete ui-menu" style="display:none"></ul>
<script>
const $=s=>document.querySelector(s); const post=(b)=>fetch('/nomenclator/produse/ajax/',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded'},body:b}).then(r=>r.json());
async function load(q){const j=await post('sEcho=1&iDisplayStart=0&iDisplayLength=50&sSearch='+encodeURIComponent(q||''));
 $('#products_datatable tbody').innerHTML=j.rows.map(r=>'<tr><td><input type=checkbox class=id_check value="'+r.id+'"></td><td>'+r.name+'</td><td>'+r.description+'</td><td>'+r.code+'</td><td>'+r.price+'</td><td>'+r.um+'</td><td><a class="nom_edit" value="'+r.id+'">edit</a></td></tr>').join('');
 document.querySelectorAll('a.nom_edit').forEach((a,i)=>a.onclick=()=>{const r=j.rows[i];$('#view_product_id').value=r.id;$('#view_product_name').value=r.name;$('#view_product_description').value=r.description;$('#view_product_code').value=r.code;$('#view_product_price').value=r.price;$('#view_product_um').value=r.um;$('#view_product_currency').value=r.cur;$('#view_product_vat_code').value=r.vat;$('#vt').textContent='Vizualizare date produs';document.querySelector('.editBtn').textContent='Modifica produs';$('#view-edit-modal').className='modal fade in';});}
load(''); $('#search_field').addEventListener('keyup',e=>load(e.target.value)); $('#search_field').addEventListener('input',e=>load(e.target.value));
$('#show_add_product_modal').onclick=()=>{$('#add-product-modal').className='modal fade in'};
$('#add_product_um').addEventListener('input',e=>{const ul=document.querySelector('ul.ui-autocomplete');ul.innerHTML=['A','buc','PCE','kg'].filter(u=>u.toLowerCase().startsWith(e.target.value.toLowerCase())).map(u=>'<li class="ui-menu-item"><div>'+u+'</div></li>').join('');ul.style.display='block';ul.querySelectorAll('li').forEach(li=>li.onclick=()=>{e.target.value=li.textContent;e.target.dataset.picked='1';ul.style.display='none'})});
$('#add_product').onclick=async()=>{const um=$('#add_product_um');const p={name:$('#add_product_name').value,description:$('#add_product_description').value,code:$('#product_code').value,price:$('#add_product_price').value,um:um.value,umPicked:!!um.dataset.picked,currency:$('#add_product_currency').value,vat:$('#add_product_vat_code').value,vatIncluded:document.querySelector('[name=add_product_vat_included]:checked').value};
 const j=await post(${state.bad?"'addProductX='":"'addProduct='"}+encodeURIComponent(JSON.stringify(p)));if(j.successfully){$('#add-product-modal').className='modal fade';load('')}};
document.querySelector('.editBtn').onclick=async e=>{const b=e.target;if(b.textContent==='Modifica produs'){document.querySelectorAll('#view-edit-modal .disabled').forEach(x=>x.classList.remove('disabled'));b.textContent='Salveaza produs';$('#vt').textContent='Modificare date produs';return}
 const p={id:$('#view_product_id').value,name:$('#view_product_name').value,description:$('#view_product_description').value,code:$('#view_product_code').value,price:$('#view_product_price').value,um:$('#view_product_um').value,currency:$('#view_product_currency').value,vat:$('#view_product_vat_code').value};
 const j=await post(${state.bad?"'editProductX='":"'editProduct='"}+encodeURIComponent(JSON.stringify(p)));if(j.successfully){$('#view-edit-modal').className='modal fade';load('')}};
</script></body></html>`;
const srv = https.createServer({ key: fs.readFileSync(__dirname + '/key.pem'), cert: fs.readFileSync(__dirname + '/cert.pem') }, (req, res) => {
  let b = ''; req.on('data', d => b += d); req.on('end', () => {
    if (req.method === 'GET' && req.url.startsWith('/nomenclator/produse/')) { res.setHeader('content-type', 'text/html'); return res.end(html()); }
    if (req.method === 'POST' && req.url.startsWith('/nomenclator/produse/ajax/')) {
      state.posts.push(b.slice(0, 2000));
      if (/^addProduct=/.test(b)) { const p = JSON.parse(decodeURIComponent(b.slice(11))); state.writes.push({ kind: 'add', p }); if (!(parseFloat(p.price) > 0)) return res.end(JSON.stringify({ successfully: false, error: 'pret' }));
        catalog.unshift({ id: String(30000000 + state.writes.length), name: p.name, code: p.code, description: p.description, price: p.price, um: p.um, vat: p.vat, cur: p.currency }); return res.end('{"successfully":true}'); }
      if (/^editProduct=/.test(b)) { const p = JSON.parse(decodeURIComponent(b.slice(12))); state.writes.push({ kind: 'edit', p }); const c = catalog.find(x => x.id === p.id); if (c) Object.assign(c, { description: p.description, code: p.code || c.code }); return res.end('{"successfully":true}'); }
      const q = new URLSearchParams(b); const s = (q.get('sSearch') || '').toLowerCase(); const rows = catalog.filter(c => !s || (c.name + c.description + c.code + (process.env.DOM_SEARCH_ID === '1' ? c.id : '')).toLowerCase().includes(s)).slice(0, 50);
      return res.end(JSON.stringify({ rows }));
    }
    res.statusCode = 404; res.end('nf');
  });
});
module.exports = { srv, state, catalog, setCodes: v => { state.codesVisible = v; }, setBad: v => { state.bad = v; } };
if (require.main === module) srv.listen(8443, () => console.log('listening'));
