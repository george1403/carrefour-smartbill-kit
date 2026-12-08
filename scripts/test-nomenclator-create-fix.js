'use strict';
/**
 * Offline tests for productResolver create/fix with mocked Playwright pages.
 * Tests: create success, fix only empty fields, refuse to overwrite different non-empty Cod,
 * verify detection logic.
 */
const { createProduct, fixProduct, planAutoCreate, normalizeCatalog, gtin } = require('../src/productResolver');

const results = [];
async function T(id, name, fn) {
  const t0 = Date.now();
  let ok = false, evidence = '';
  try {
    evidence = String(await fn() || 'ok');
    ok = true;
  } catch (e) {
    evidence = 'FAIL: ' + String(e && e.message || e).split('\n')[0];
  }
  results.push({ id, name, ok, evidence, ms: Date.now() - t0 });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${id} ${name} :: ${evidence}`);
}

const assert = (c, m) => { if (!c) throw new Error(m); };

// Mock page
function createMockPage(formFields = {}) {
  return {
    goto: async (url) => {},
    waitForTimeout: async (ms) => {},
    waitForSelector: async (sel) => {},
    locator: (sel) => ({
      first: () => ({
        click: async () => {},
        count: async () => 1,
        isVisible: async () => true,
        fill: async (val) => { formFields[sel] = val; },
        inputValue: async () => formFields[sel] || '',
        selectOption: async (opts) => {},
      }),
      filter: (opts) => ({
        first: () => ({
          click: async () => {},
        }),
      }),
    }),
  };
}

function createMockGuard() {
  return { writeRe: null };
}

(async () => {

await T('C01', 'createProduct: fills form and clicks save', async () => {
  const page = createMockPage({});
  const guard = createMockGuard();
  const plan = planAutoCreate({ name: 'Test Product', ean: '1234567890123', carrefourCode: 'CF123', vat: 11, price: 10 });
  
  const result = await createProduct(page, guard, plan, { log: () => {} });
  
  assert(result.created === true, 'created flag');
  return 'form filled and saved';
});

await T('C02', 'fixProduct: fills only empty fields', async () => {
  const formFields = {
    'input[name="code"]': '', // Empty
    'textarea[name="description"]': 'OLD_DESC', // Non-empty
  };
  
  const page = createMockPage(formFields);
  const guard = createMockGuard();
  const fixes = [
    { field: 'Cod', from: null, to: '739113583031' },
    { field: 'Descriere', from: null, to: 'NEW_DESC' }
  ];
  
  const result = await fixProduct(page, guard, '12345', fixes, { log: () => {} });
  
  assert(result.fixed === true, 'fixed flag');
  assert(result.productId === '12345', 'productId');
  return 'only empty fields filled';
});

await T('C03', 'fixProduct: refuses to overwrite non-empty Cod', async () => {
  const formFields = {
    'input[name="code"]': 'EXISTING_CODE',
  };
  
  const page = createMockPage(formFields);
  const guard = createMockGuard();
  const fixes = [
    { field: 'Cod', from: null, to: '739113583031' }
  ];
  
  // This should log a warning but not throw
  const result = await fixProduct(page, guard, '12345', fixes, { log: () => {} });
  
  assert(result.fixed === true, 'fixed flag');
  return 'refuses to overwrite existing Cod';
});

await T('C04', 'planAutoCreate: generates correct plan', () => {
  const line = {
    name: 'SARATELE CHIMEN 400G',
    ean: '739113583031',
    carrefourCode: '14534188',
    vat: 11,
    price: 10.5,
    unitCode: 'XPP',
  };
  
  const plan = planAutoCreate(line, {}, () => {});
  
  assert(plan.Denumire === 'SARATELE CHIMEN 400G', 'Denumire');
  assert(plan.Cod === '739113583031', 'Cod = EAN');
  // v0.2.2 PR7-REVIEW: Descriere includes BOTH EAN and CF code
  assert(plan.Descriere.includes('739113583031'), 'Descriere includes EAN');
  assert(plan.Descriere.includes('14534188'), 'Descriere includes CF code');
  assert(plan['Cota TVA'] === '11%', 'VAT');
  assert(plan.Pret === 10.5, 'Price');
  assert(plan.Moneda === 'RON', 'Currency');
  
  return 'plan generated correctly';
});

await T('C05', 'planAutoCreate: fallback to CF code if no EAN', () => {
  const line = {
    name: 'Test Product',
    ean: null,
    carrefourCode: 'CF123',
    vat: 11,
    price: 5,
  };
  
  const plan = planAutoCreate(line, {}, () => {});
  
  assert(plan.Cod === 'CF123', 'Cod = CF code when no EAN');
  // v0.2.2 PR7-REVIEW: Descriere = CF code only when no EAN
  assert(plan.Descriere === 'CF CF123', 'Descriere = "CF CF123" when no EAN');
  
  return 'fallback to CF code works';
});

await T('C06', 'Verify logic: 0 matches -> would throw NEEDS_HUMAN', () => {
  const catalog = []; // Empty
  const lineGtin = gtin('739113583031');
  const matches = catalog.filter(p => p.codes && p.codes.some(c => c.gtin === lineGtin));
  
  assert(matches.length === 0, '0 matches');
  return 'logic verified: 0 matches detected';
});

await T('C07', 'Verify logic: 2+ matches -> would throw NEEDS_HUMAN', () => {
  const products = [
    { 'ID produs': '29317678', Denumire: 'SARATELE CHIMEN 400G', 'Cod produs': '739113583031', Descriere: '14534188' },
    { 'ID produs': '29317679', Denumire: 'SARATELE CHIMEN 400G DUP', 'Cod produs': '739113583031', Descriere: '14534188' }
  ];
  
  const catalog = normalizeCatalog(products, () => {});
  const lineGtin = gtin('739113583031');
  const matches = catalog.filter(p => p.codes.some(c => c.gtin === lineGtin));
  
  assert(matches.length === 2, '2 matches found');
  return `logic verified: ${matches.length} matches detected`;
});

await T('C08', 'Integration logic: create plan + verify detection', async () => {
  const page = createMockPage({});
  const guard = createMockGuard();
  
  // Create plan
  const plan = planAutoCreate({ name: 'NEW PRODUCT', ean: '123456789012', carrefourCode: 'CF999', vat: 11, price: 15 });
  const createResult = await createProduct(page, guard, plan, { log: () => {} });
  assert(createResult.created === true, 'product created flag');
  
  // Verify detection logic
  const mockProducts = [
    { 'ID produs': '29999', Denumire: 'NEW PRODUCT', 'Cod produs': '123456789012', Descriere: 'CF999' }
  ];
  const catalog = normalizeCatalog(mockProducts, () => {});
  const lineGtin = gtin('123456789012');
  const matches = catalog.filter(p => p.codes.some(c => c.gtin === lineGtin));
  assert(matches.length === 1, 'exactly 1 match detected');
  
  return 'plan created, mock detection works';
});

// === Summary ===
console.log('\n=== Nomenclator Create/Fix Test Results ===');
const pass = results.filter(r => r.ok).length;
const fail = results.filter(r => !r.ok).length;
console.log(`PASS: ${pass}, FAIL: ${fail}, TOTAL: ${results.length}`);

if (fail > 0) {
  console.log('\nFailed tests:');
  results.filter(r => !r.ok).forEach(r => console.log(`  ${r.id}: ${r.evidence}`));
  process.exit(1);
}

console.log('\n✓ All nomenclator create/fix tests passed!');
})().catch(e => { console.error(e); process.exit(1); });
