#!/usr/bin/env node
// Round-trip test: products created by planAutoCreate must re-match (not duplicate) on next order
// Tests both account shapes: WITH Cod column (Delios-like) and WITHOUT Cod (partner-like)

const R = require('../src/productResolver.js');

let pass = 0, fail = 0;
const T = (name, ok, detail) => {
  if (ok) pass++; else fail++;
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' :: ' + detail : ''}`);
};

// Test lines (typical Carrefour orders)
const testLines = {
  'EAN+CF': { name: 'TEST PRODUS NOU 400G', ean: '739113583999', carrefourCode: '14534999', vat: 11, price: 21.61, unitCode: 'PCE' },
  'EAN only': { name: 'TEST NOU EAN', ean: '739113583998', carrefourCode: '', vat: 11, price: 9.5, unitCode: 'PCE' },
  'CF only': { name: 'TEST NOU CF', ean: '', carrefourCode: '14534997', vat: 11, price: 9.5, unitCode: 'PCE' }
};

const profile = { cfg: { smartbill: { carrefourUnit: 'PCE' } } };

// Base catalogs (minimal realistic structure)
const partnerBase = [
  { id: '29317678', Denumire: 'SARATELE CHIMEN 400G', Descriere: '17146110', 'Pretul contine TVA': '21.61', 'U.M.': 'buc', 'Moneda': 'RON', 'Tip': '11 %' },
  { id: '29317700', Denumire: 'SARATELE FENICUL CARBUNE 400G', Descriere: '', 'Pretul contine TVA': '23.05', 'U.M.': 'buc', 'Moneda': 'RON', 'Tip': '11 %' }
];

const deliosBase = [
  { id: '123', Denumire: 'PRODUS DELIOS 1', Cod: '5900000000001', Descriere: '', Pret: '10.5', 'U.M.': 'buc', Valuta: 'RON', TVA: '19%' },
  { id: '124', Denumire: 'PRODUS DELIOS 2', Cod: '5900000000002', Descriere: '', Pret: '15.0', 'U.M.': 'buc', Valuta: 'RON', TVA: '19%' }
];

// Test both account shapes
for (const [shape, base, hasCod] of [['NO-Cod account (partner-like)', partnerBase, false], ['WITH-Cod account (Delios-like)', deliosBase, true]]) {
  for (const [lineKey, line] of Object.entries(testLines)) {
    // Create plan
    const plan = R.planAutoCreate(line, profile);
    
    // Simulate the row SmartBill would list after create
    const newRow = { ...base[0], id: '30000001', Denumire: plan.Denumire, Descriere: plan.Descriere, 'Pretul contine TVA': String(plan.Pret) };
    if (hasCod) {
      newRow.Cod = plan.Cod;
    } else {
      delete newRow.Cod;
    }
    
    // Normalize catalog with the new row
    const catalog = R.normalizeCatalog([...base, newRow]);
    
    // Try to match the same line again (should find the created product, not 'missing')
    const result = R.matchProduct(line, catalog);
    
    const matched = result.match !== 'missing' && result.chosen && result.chosen.id === '30000001';
    T(`${shape} / ${lineKey}: re-matched after create`, matched, 
      `Descriere="${plan.Descriere}" ${hasCod ? `Cod="${plan.Cod}"` : 'Cod="-"'} -> ${result.match} ${result.chosen ? result.chosen.id : 'none'}`);
  }
}

// R5.6-3: 7th case - existing products still resolve after new row (no false match)
// After adding a new EAN+CF product, unrelated lines should still match their own products
const newPlan = R.planAutoCreate(testLines['EAN+CF'], profile);
const newRow = { ...partnerBase[0], id: '30000001', Denumire: newPlan.Denumire, Descriere: newPlan.Descriere };
delete newRow.Cod;
const catalogWithNew = R.normalizeCatalog([...partnerBase, newRow]);

// Existing product (different codes) should still match itself, not the new one
const existingLine = { name: 'SARATELE CHIMEN 400G', ean: '5900000000001', carrefourCode: '17146110', vat: 11, price: 21.61, unitCode: 'PCE' };
const existingResult = R.matchProduct(existingLine, catalogWithNew, {});
const noFalseMatch = existingResult.chosen && existingResult.chosen.id === '29317678'; // original product, not 30000001
T('Existing products still resolve to themselves after new row (no false match)', noFalseMatch, 
  `Existing line -> ${existingResult.match} ${existingResult.chosen ? existingResult.chosen.id : 'none'}`);

// Summary
console.log(`\nROUNDTRIP ${pass}/${pass + fail}`);
process.exit(fail > 0 ? 1 : 0);
