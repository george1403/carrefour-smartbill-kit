'use strict';
/**
 * Test suite for XML verification (checkDraftXml) v0.2.2 fixes
 */
const fs = require('fs');
const path = require('path');

const results = [];
function T(id, name, fn) {
  const t0 = Date.now();
  let ok = false, evidence = '';
  try {
    evidence = String(fn() || 'ok');
    ok = true;
  } catch (e) {
    evidence = 'FAIL: ' + String(e && e.message || e).split('\n')[0];
  }
  results.push({ id, name, ok, evidence, ms: Date.now() - t0 });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name} :: ${evidence}`);
}

const assert = (c, m) => { if (!c) throw new Error(m); };

// v0.2.2 PR7-REVIEW: use REAL checkDraftXml from src/fillInvoice.js (already exported)
const { checkDraftXml } = require('../src/fillInvoice');

// OLD MOCK (removed per PR7-REVIEW):
/*
function checkDraftXml_OLD(x, order, unitCode = 'XPP') {
  // Strip XML comments and empty xmlns attributes
  const xml = x.replace(/<!--[\s\S]*?-->/g, '').replace(/\s+xmlns=""/g, '');
  
  const items = [...xml.matchAll(/<cac:InvoiceLine\b[^>]*>([\s\S]*?)<\/cac:InvoiceLine>/g)].map(m => m[1]);
  const names = items.map(b => {
    const m = b.match(/<cac:Item>[\s\S]*?<cbc:Name>([^<]*)<\/cbc:Name>/);
    return m ? m[1].trim() : '';
  });
  const units = items.map(b => {
    const m = b.match(/<cbc:InvoicedQuantity[^>]*unitCode="([^"]+)"/);
    return m ? m[1] : null;
  });
  
  // BT-13: OrderReference/ID with optional xmlns
  const bt13Match = xml.match(/<cac:OrderReference(?:\s[^>]*)?>[\s\S]*?<cbc:ID>([^<]*)<\/cbc:ID>/);
  const bt13OrderRef = bt13Match ? bt13Match[1].trim() : null;
  
  // BT-71: DeliveryLocation > ID schemeID="0088" directly
  const bt71Match = xml.match(/<cac:DeliveryLocation>[\s\S]*?<cbc:ID\s+schemeID="0088">([^<]*)<\/cbc:ID>/);
  const bt71DeliveryId = bt71Match ? bt71Match[1].trim() : null;
  
  // BT-46: buyer PartyIdentification ID J40/...
  const bt46Match = xml.match(/<cac:AccountingCustomerParty>[\s\S]*?<cac:PartyIdentification>[\s\S]*?<cbc:ID>([^<]*J40[^<]*)<\/cbc:ID>/);
  const bt46BuyerReg = bt46Match ? bt46Match[1] : null;
  
  // BT-156: buyer item id
  const bt156ItemIds = items.map(b => {
    const m = b.match(/<cac:BuyersItemIdentification>[\s\S]*?<cbc:ID>([^<]*)<\/cbc:ID>/);
    return m ? m[1].trim() : null;
  });
  
  // BT-157: EAN per line
  const bt157Eans = items.map(b => {
    const m = b.match(/<cac:Item>[\s\S]*?<cac:StandardItemIdentification>[\s\S]*?<cbc:ID\s+schemeID="0160">([^<]*)<\/cbc:ID>/);
    return m ? m[1].trim() : null;
  });
  
  // Series/number
  const seriesMatch = xml.match(/<cbc:ID>([^<]+)<\/cbc:ID>/);
  const seriesNumber = seriesMatch ? seriesMatch[1] : null;
  
  // Due date check
  const issueDateMatch = xml.match(/<cbc:IssueDate>(\d{4}-\d{2}-\d{2})<\/cbc:IssueDate>/);
  const dueDateMatch = xml.match(/<cbc:DueDate>(\d{4}-\d{2}-\d{2})<\/cbc:DueDate>/);
  const dueDays = order.dueDays || 7;
  let dueDateOk = false;
  if (issueDateMatch && dueDateMatch) {
    const issueDate = new Date(issueDateMatch[1]);
    const dueDate = new Date(dueDateMatch[1]);
    const diff = Math.round((dueDate - issueDate) / (1000 * 60 * 60 * 24));
    dueDateOk = diff === dueDays;
  }
  
  const errors = [];
  if (!bt13OrderRef) errors.push('BT-13 (OrderReference/ID) lipseste');
  else if (bt13OrderRef !== String(order.orderNo).replace(/^0+/, '')) errors.push(`BT-13 gresit: asteptat ${order.orderNo}, gasit ${bt13OrderRef}`);
  if (!bt71DeliveryId) errors.push('BT-71 (Delivery GLN schemeID=0088) lipseste');
  else if (bt71DeliveryId !== String(order.store.gln)) errors.push(`BT-71 gresit: asteptat ${order.store.gln}, gasit ${bt71DeliveryId}`);
  if (!bt46BuyerReg) errors.push('BT-46 (PartyIdentification ID J40) lipseste');
  if (!seriesNumber) errors.push('Serie/numar lipseste');
  if (!dueDateOk) errors.push(`Data scadenta gresita: asteptata ${dueDays} zile`);
  
  if (errors.length) throw Object.assign(new Error(`XML e-Factura incomplet: ${errors.join('; ')}`), { xmlErrors: errors });
  
  return { bt13OrderRef, bt71DeliveryId, bt46BuyerReg, seriesNumber, dueDateOk };
}
*/

const ROOT = path.join(__dirname, '..');

// === Tests ===
// v0.2.2 PR7-REVIEW: real checkDraftXml returns object with boolean keys
T('X01', 'Valid Carrefour XML passes all checks', () => {
  const xml = fs.readFileSync(path.join(ROOT, 'test-data', 'xml-valid-carrefour.xml'), 'utf8');
  const order = {
    orderNo: '206008',
    store: { gln: '2200000123456' },
    lines: [{ name: 'SARATELE CHIMEN 400G', ean: '739113583031', carrefourCode: '14534188' }],
    dueDays: 7,
  };
  
  const result = checkDraftXml(xml, order, 'XPP', 'TEST');
  assert(result['BT-13 (order ref)'] === true, 'BT-13 order ref');
  assert(result['BT-71 (delivery GLN 0088)'] === true, 'BT-71 delivery GLN');
  assert(result['BT-46 (buyer J40)'] === true, 'BT-46 buyer reg');
  assert(result['series/number'] === true, 'series/number');
  assert(result['due date'] === true, 'due date');
  assert(Object.values(result).every(v => v === true), 'all checks pass');
  
  return 'all BT fields verified';
});

T('X02', 'XML with missing BT-13 fails', () => {
  const xml = fs.readFileSync(path.join(ROOT, 'test-data', 'xml-missing-bt13.xml'), 'utf8');
  const order = {
    orderNo: '206008',
    store: { gln: '2200000123456' },
    lines: [{ name: 'SARATELE CHIMEN 400G', ean: '739113583031' }],
    dueDays: 7,
  };
  
  try {
    checkDraftXml(xml, order);
    throw new Error('Should have thrown');
  } catch (e) {
    assert(e.message.includes('BT-13'), 'BT-13 error');
    assert(e.code === 'NEEDS_HUMAN', 'NEEDS_HUMAN code');
    return 'BT-13 missing detected';
  }
});

T('X03', 'XML with wrong order number fails', () => {
  const xml = fs.readFileSync(path.join(ROOT, 'test-data', 'xml-valid-carrefour.xml'), 'utf8');
  const order = {
    orderNo: '999999', // Wrong order number
    store: { gln: '2200000123456' },
    lines: [{ name: 'SARATELE CHIMEN 400G', ean: '739113583031' }],
    dueDays: 7,
  };
  
  try {
    checkDraftXml(xml, order);
    throw new Error('Should have thrown');
  } catch (e) {
    assert(e.message.includes('BT-13'), 'BT-13 error');
    assert(e.message.includes('999999') || e.message.includes('gresit'), 'order mismatch');
    return 'wrong order number detected';
  }
});

T('X04', 'XML with comments and xmlns stripped correctly', () => {
  const xmlWithComments = `<?xml version="1.0"?>
<!-- CURSOR_AGENT_PR_BODY_BEGIN -->
<Invoice>
  <cbc:ID>TEST123456</cbc:ID>
  <cbc:IssueDate>2024-01-15</cbc:IssueDate>
  <cbc:DueDate>2024-01-22</cbc:DueDate>
  <cac:OrderReference xmlns="">
    <cbc:ID>206008</cbc:ID>
  </cac:OrderReference>
  <cac:AccountingCustomerParty>
    <cac:Party>
      <cac:PartyIdentification>
        <cbc:ID>J40/7766/2007</cbc:ID>
      </cac:PartyIdentification>
    </cac:Party>
  </cac:AccountingCustomerParty>
  <cac:Delivery>
    <cac:DeliveryLocation>
      <cbc:ID schemeID="0088">2200000123456</cbc:ID>
    </cac:DeliveryLocation>
  </cac:Delivery>
</Invoice>
<!-- CURSOR_AGENT_PR_BODY_END -->`;
  
  const order = {
    orderNo: '206008',
    store: { gln: '2200000123456' },
    lines: [],
    dueDays: 7,
  };
  
  const result = checkDraftXml(xmlWithComments, order, 'XPP', 'TEST');
  assert(result['BT-13 (order ref)'] === true, 'BT-13 found after stripping');
  
  return 'comments and xmlns stripped';
});

// === Summary ===
console.log('\n=== XML Verification Test Results ===');
const pass = results.filter(r => r.ok).length;
const fail = results.filter(r => !r.ok).length;
console.log(`PASS: ${pass}, FAIL: ${fail}, TOTAL: ${results.length}`);

if (fail > 0) {
  console.log('\nFailed tests:');
  results.filter(r => !r.ok).forEach(r => console.log(`  ${r.id}: ${r.evidence}`));
  process.exit(1);
}

console.log('\n✓ All XML verification tests passed!');
