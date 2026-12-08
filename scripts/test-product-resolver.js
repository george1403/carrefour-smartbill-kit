'use strict';
/**
 * Test suite for productResolver.js (v0.2.2)
 * Tests EAN/code-only matching, duplicate resolution, auto-create planning.
 */
const fs = require('fs');
const path = require('path');
const { normalizeCatalog, matchProduct, proposeFix, planAutoCreate, gtin } = require('../src/productResolver');

const results = [];
const logs = [];
function log(msg) { logs.push(msg); if (process.env.VERBOSE) console.log(msg); }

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

// Load test fixtures
const ROOT = path.join(__dirname, '..');
const earlyPath = path.join(ROOT, 'test-data', 'movis', 'discovered-smartbill-early.json');
const latePath = path.join(ROOT, 'test-data', 'movis', 'discovered-smartbill-late.json');

if (!fs.existsSync(earlyPath) || !fs.existsSync(latePath)) {
  console.error('FATAL: Test fixtures missing. Expected:');
  console.error('  - test-data/movis/discovered-smartbill-early.json');
  console.error('  - test-data/movis/discovered-smartbill-late.json');
  process.exit(1);
}

const earlyRaw = JSON.parse(fs.readFileSync(earlyPath, 'utf8'));
const lateRaw = JSON.parse(fs.readFileSync(latePath, 'utf8'));

// === GTIN Normalization Tests ===
T('G01', 'GTIN normalization: strip leading zeros', () => {
  assert(gtin('0739113583031') === '739113583031', '0739113583031');
  assert(gtin('739113583031') === '739113583031', '739113583031');
  assert(gtin('00000123456789') === '123456789', 'multiple leading zeros');
  return 'GTIN normalized';
});

T('G02', 'GTIN validation: 8-14 digits only', () => {
  assert(gtin('12345678') === '12345678', '8 digits');
  assert(gtin('1234567890123') === '1234567890123', '13 digits');
  assert(gtin('12345') === null, '5 digits');
  assert(gtin('123456789012345') === null, '15 digits');
  assert(gtin('ABC123') === null, 'alphanumeric');
  return 'GTIN validation works';
});

// === Catalog Normalization Tests ===
T('N01', 'normalizeCatalog: detect columns by content (shifted headers)', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  assert(catalog.length === 9, `expected 9 products, got ${catalog.length}`);
  
  const chimen400 = catalog.find(p => p.id === '17146110');
  assert(chimen400, 'chimen 400g found');
  assert(chimen400.name === "Movi's Saratele cu chimen 400g", 'name');
  assert(chimen400.codes.some(c => c.raw === '0739113583031'), 'EAN in codes');
  assert(chimen400.codes.some(c => c.gtin === '739113583031'), 'GTIN normalized');
  
  return `normalized ${catalog.length} products`;
});

T('N02', 'normalizeCatalog: extract codes from multiple columns', () => {
  const catalog = normalizeCatalog(lateRaw, log);
  const chimen400 = catalog.find(p => p.id === '29317678');
  
  assert(chimen400.codes.length >= 1, 'at least 1 code');
  assert(chimen400.codes.some(c => c.raw === '14534188'), 'Carrefour code found');
  
  return `extracted ${chimen400.codes.length} code(s)`;
});

T('N03', 'normalizeCatalog: detect unit class (pieces vs weight)', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  const pce = catalog.find(p => p.id === '17146110');
  const kg = catalog.find(p => p.id === '17076893');
  
  assert(pce.unit === 'pieces' || pce.unit === null, 'BUC -> pieces or null');
  assert(kg.unit === 'weight', 'KG -> weight');
  
  return 'unit classes detected';
});

// === Matching Tests (Early Catalog - EAN in Descriere) ===
T('R01', 'Early catalog: CHIMEN 400G matches by EAN -> 17146110', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: '739113583031',
    carrefourCode: '14534188',
    vat: 11,
    price: 10.5,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  assert(result.match === 'ean', `expected 'ean', got '${result.match}'`);
  assert(result.chosen.id === '17146110', `expected 17146110, got ${result.chosen.id}`);
  
  return `matched ${result.chosen.id} by EAN`;
});

T('R02', 'Late catalog: CHIMEN 400G matches by carrefourCode -> 29317678, proposes EAN fix', () => {
  const catalog = normalizeCatalog(lateRaw, log);
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: '739113583031',
    carrefourCode: '14534188',
    vat: 11,
    price: 10.5,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  // Should match by carrefourCode since EAN not in catalog
  assert(result.match === 'carrefourCode', `expected 'carrefourCode', got '${result.match}'`);
  assert(result.chosen.id === '29317678', `expected 29317678, got ${result.chosen.id}`);
  
  // Check if fix is proposed
  const fix = proposeFix(result.chosen, line, log);
  assert(fix && fix.fixes.some(f => f.field === 'Cod' && f.to === '739113583031'), 'EAN fix proposed');
  
  return `matched ${result.chosen.id}, fix proposed`;
});

T('R03', 'CHIMEN 150G matches correctly in both catalogs', () => {
  const early = normalizeCatalog(earlyRaw, log);
  const late = normalizeCatalog(lateRaw, log);
  
  const lineEarly = {
    name: 'SARATELE CHIMEN 150G',
    ean: '739113583079',
    carrefourCode: '14534187',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const r1 = matchProduct(lineEarly, early, {}, log);
  assert(r1.chosen.id === '17706809', `early: expected 17706809, got ${r1.chosen.id}`);
  
  const r2 = matchProduct(lineEarly, late, {}, log);
  assert(r2.chosen.id === '29317629', `late: expected 29317629, got ${r2.chosen.id}`);
  
  return 'both catalogs matched correctly';
});

T('R04', 'FETA MASLINE 400G never matches BOIA IUTE (17076893)', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  const line = {
    name: 'SARATELE FETA MASLINE 400G',
    ean: '739113583024',
    carrefourCode: '14534186',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  assert(result.chosen.id === '17383060', `expected 17383060, got ${result.chosen.id}`);
  assert(result.chosen.id !== '17076893', 'must NOT match BOIA IUTE');
  
  return `matched ${result.chosen.id}, not 17076893`;
});

T('R05', 'CHIMEN BOIA IUTE 400G matches correctly, not raw BOIA IUTE', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  const line = {
    name: 'SARATELE CHIMEN BOIA IUTE 400G',
    ean: '739113583055',
    carrefourCode: '14534192',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  assert(result.chosen.id === '17706568', `expected 17706568, got ${result.chosen.id}`);
  assert(result.chosen.id !== '17076893', 'must NOT match raw BOIA IUTE');
  
  return `matched ${result.chosen.id}`;
});

T('R06', 'FENICUL CARBUNE 400G matches correctly', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  const line = {
    name: 'SARATELE FENICUL CARBUNE 400G',
    ean: '739113583062',
    carrefourCode: '14534190',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  assert(result.chosen.id === '17706381', `expected 17706381, got ${result.chosen.id}`);
  
  return `matched ${result.chosen.id}`;
});

T('R07', 'Mixed catalog (early+late): EAN wins over carrefourCode', () => {
  // Simulate a catalog with both early (EAN in Descriere) and late (CF code in Descriere) rows
  const mixed = [...earlyRaw, ...lateRaw];
  const catalog = normalizeCatalog(mixed, log);
  
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: '739113583031',
    carrefourCode: '14534188',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  // EAN should match early row (17146110) first
  assert(result.match === 'ean', 'EAN match wins');
  assert(result.chosen.id === '17146110', 'early row matched by EAN');
  
  return 'EAN match prioritized';
});

T('R08', 'Duplicate rows with same EAN + identical attrs -> lowest ID, duplicatesIgnored', () => {
  // Create duplicate: same product twice with different IDs
  const dup1 = { ...earlyRaw[0], "ID produs": "17146110" };
  const dup2 = { ...earlyRaw[0], "ID produs": "17146999" };
  const catalog = normalizeCatalog([dup1, dup2], log);
  
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: '739113583031',
    carrefourCode: '14534188',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  assert(result.chosen.id === '17146110', 'lowest ID chosen');
  assert(result.duplicatesIgnored && result.duplicatesIgnored.includes('17146999'), 'duplicate ignored');
  
  return `chose ${result.chosen.id}, ignored ${result.duplicatesIgnored.join(', ')}`;
});

T('R09', 'EAN on both KG bulk + PCE pack -> PCE preferred (unit tie-break)', () => {
  // Create scenario: same EAN on KG and PCE products
  const kg = { ...earlyRaw[8], Descriere: '0739113583031' }; // BOIA IUTE KG
  const pce = { ...earlyRaw[0] }; // chimen 400g PCE
  const catalog = normalizeCatalog([kg, pce], log);
  
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: '739113583031',
    unitCode: 'XPP', // pieces
    vat: 11,
  };
  
  const result = matchProduct(line, catalog, {}, log);
  assert(result.chosen.unit === 'pieces' || result.chosen.unit === null, 'PCE product chosen');
  assert(result.chosen.id === pce["ID produs"], 'PCE product, not KG');
  
  return `chose PCE product ${result.chosen.id}`;
});

T('R10', 'No code match, similar names -> missing -> create plan', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  const line = {
    name: 'SARATELE NOI INEXISTENTE 500G',
    ean: '999999999999',
    carrefourCode: 'NEW123',
    vat: 11,
    price: 15.0,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  assert(result.match === 'missing', `expected 'missing', got '${result.match}'`);
  assert(result.needsCreate === true, 'needs create flag set');
  
  const plan = planAutoCreate(line, {}, log);
  assert(plan.Denumire === line.name, 'name in plan');
  assert(plan.Cod === line.ean, 'EAN as Cod');
  // v0.2.2 PR7-REVIEW: Descriere includes BOTH EAN and CF code
  assert(plan.Descriere.includes(line.ean), 'EAN in Descriere');
  assert(plan.Descriere.includes(line.carrefourCode), 'CF code in Descriere');
  
  return `missing, create plan: ${plan.Denumire}`;
});

T('R11', 'Pin with contradicting EAN -> pin ignored, fallback to EAN match', () => {
  const catalog = normalizeCatalog(earlyRaw, log);
  const pins = { '739113583031': '17706381' }; // Wrong pin: chimen EAN -> fenicul product
  
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: '739113583031',
    carrefourCode: '14534188',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, pins, log);
  // Pin should be rejected due to EAN mismatch, fallback to EAN match
  assert(result.match === 'ean', 'pin rejected, EAN match used');
  assert(result.chosen.id === '17146110', 'correct product by EAN');
  
  return `pin rejected, matched ${result.chosen.id} by EAN`;
});

// === Reproduce Original v0.2.1 Error ===
T('V021', 'Reproduce v0.2.1 error: fuzzy name matching picks wrong products', () => {
  // Simulate old fuzzy matching behavior: would match FENICUL/FETA based on "SARATELE...400G" tokens
  const catalog = normalizeCatalog(lateRaw, log);
  
  // In v0.2.1, this would ambiguously match multiple "SARATELE...400G" products by name tokens
  // In v0.2.2, with EAN/code-only matching, it should cleanly match by carrefourCode
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: null, // No EAN provided (simulating incomplete data)
    carrefourCode: '14534188',
    vat: 11,
    unitCode: 'XPP',
  };
  
  const result = matchProduct(line, catalog, {}, log);
  
  // v0.2.2 should match by carrefourCode only, not by fuzzy name
  assert(result.match === 'carrefourCode', 'matched by code, not fuzzy name');
  assert(result.chosen.id === '29317678', 'correct product');
  assert(result.match !== 'conflict', 'no ambiguity');
  
  return `v0.2.2 fixes v0.2.1 error: matched ${result.chosen.id} by code`;
});

// === Summary ===
console.log('\n=== Product Resolver Test Results ===');
const pass = results.filter(r => r.ok).length;
const fail = results.filter(r => !r.ok).length;
console.log(`PASS: ${pass}, FAIL: ${fail}, TOTAL: ${results.length}`);

if (fail > 0) {
  console.log('\nFailed tests:');
  results.filter(r => !r.ok).forEach(r => console.log(`  ${r.id}: ${r.evidence}`));
  process.exit(1);
}

console.log('\n✓ All tests passed!');
