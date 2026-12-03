// v0.8 : relevés CSV (Wise, PayPal, banque, Orange Money exporté). Fichiers fictifs construits d'après
// la documentation publique de chaque format : à confirmer avec de vrais exports.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseCsvStatement, parseAmount, canonicalId, statementProvider, createVerifier, memoryStore } from '../src/index.mjs';

const WISE = `"TransferWise ID",Date,Amount,Currency,Description,"Payment Reference","Running Balance","Exchange From","Exchange To","Exchange Rate","Payer Name","Payee Name","Payee Account Number",Merchant,"Card Last Four Digits","Card Holder Full Name",Attachment,Note,"Total fees"
TRANSFER-1234567890,01-12-2026,150.00,EUR,"Received money from CLIENT TEST","commande 42",420.00,,,,"CLIENT TEST",,,,,,,,0.00
CARD-998877,02-12-2026,-12.40,EUR,"Card transaction",,407.60,,,,,,,"SHOP",1234,,,,0.00
`;
const WISE_EXPORT = `ID,Status,Direction,"Created on","Finished on","Source fee amount","Source fee currency","Target fee amount","Target fee currency","Source name","Source amount (after fees)","Source currency","Target name","Target amount (after fees)","Target currency","Exchange rate",Reference,Batch
TRANSFER-555666777,COMPLETED,IN,"2026-12-02 09:10:11","2026-12-02 09:12:00",0,EUR,0,EUR,"CLIENT TEST",80,EUR,"MOI",80,EUR,1.0,"facture 7",
TRANSFER-555666778,CANCELLED,IN,"2026-12-02 10:00:00","2026-12-02 10:01:00",0,EUR,0,EUR,"CLIENT TEST",500,EUR,"MOI",500,EUR,1.0,"annulé",
`;
const PAYPAL_EN = `﻿"Date","Time","TimeZone","Name","Type","Status","Currency","Gross","Fee","Net","From Email Address","To Email Address","Transaction ID","Reference Txn ID"
"12/02/2026","14:05:00","PST","CLIENT TEST","Website Payment","Completed","USD","1,250.00","-43.73","1,206.27","client@example.com","moi@example.com","5TY05013RG002845M",""
"12/01/2026","08:00:00","PST","CLIENT TEST","Website Payment","Pending","USD","99.00","0","99.00","client@example.com","moi@example.com","7AB12345CD678901E",""
`;
const PAYPAL_FR = `"Date";"Heure";"Fuseau horaire";"Nom";"Type";"État";"Devise";"Brut";"Frais";"Net";"Numéro de transaction"
"02/12/2026";"14:05:00";"CET";"CLIENT TEST";"Paiement";"Terminé";"EUR";"45,00";"-1,85";"43,15";"8XY98765AB4321098"
`;
const BANQUE = `Relevé de compte
Compte : XXXX
Date opération;Libellé;Référence;Débit;Crédit;Solde
01/12/2026;VIREMENT RECU CLIENT TEST;VIR2026120100042;;250 000;1 250 000
02/12/2026;RETRAIT GAB;RET2026120200007;50 000;;1 200 000
`;
const NOW = Date.parse('2026-12-03T12:00:00Z');

test('montants : formats européen, américain, espaces, parenthèses', () => {
  assert.deepEqual(parseAmount('1 234,56'), { neg: false, value: '1234.56' });
  assert.deepEqual(parseAmount('1,234.56'), { neg: false, value: '1234.56' });
  assert.deepEqual(parseAmount('-12.50'), { neg: true, value: '12.50' });
  assert.deepEqual(parseAmount('250 000'), { neg: false, value: '250000' });
  assert.deepEqual(parseAmount('(45,00)'), { neg: true, value: '45.00' });
  assert.equal(parseAmount('abc'), null);
});

test('ID : « TRANSFER-123… » et « #123… » sont le même virement Wise', () => {
  assert.equal(canonicalId('TRANSFER-1234567890'), '1234567890');
  assert.equal(canonicalId('#1234567890'), '1234567890');
  assert.equal(canonicalId('5ty05013rg002845m'), '5TY05013RG002845M');
});

test('Wise (relevé) : reçu en EUR, carte = sortie', () => {
  const r = parseCsvStatement(WISE);
  assert.equal(r.ok, true);
  const recu = r.rows.find(x => x.transactionId === '1234567890');
  assert.equal(recu.sens, 'recu'); assert.equal(recu.amount.currency, 'EUR'); assert.equal(recu.amount.minor, 15000n);
  assert.equal(recu.at, '2026-12-01T00:00:00.000Z');
  assert.equal(r.rows.find(x => x.transactionId === '998877').sens, 'envoye');
});

test('Wise (export des transactions) : sens IN, transfert annulé ignoré', () => {
  const r = parseCsvStatement(WISE_EXPORT);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].transactionId, '555666777');
  assert.equal(r.rows[0].sens, 'recu');
  assert.equal(r.ignored.length, 1);
});

test('PayPal anglais : brut 1 250 USD, date américaine, heure du Pacifique, « Pending » ignoré', () => {
  const r = parseCsvStatement(PAYPAL_EN);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].amount.minor, 125000n);
  assert.equal(r.rows[0].at, '2026-12-02T22:05:00.000Z');
  assert.equal(r.ignored[0].raison, 'statut « Pending »');
});

test('PayPal français : point-virgule, « Terminé », virgule décimale, heure de Paris', () => {
  const r = parseCsvStatement(PAYPAL_FR);
  assert.equal(r.rows.length, 1);
  assert.equal(r.rows[0].amount.minor, 4500n);
  assert.equal(r.rows[0].at, '2026-12-02T13:05:00.000Z');
});

test('banque : en-tête après quelques lignes, colonnes Débit/Crédit, XAF par défaut', () => {
  const r = parseCsvStatement(BANQUE, { offset: 60 });
  assert.equal(r.rows.length, 2);
  const v = r.rows.find(x => x.transactionId === 'VIR2026120100042');
  assert.equal(v.sens, 'recu'); assert.equal(v.amount.currency, 'XAF'); assert.equal(v.amount.minor, 250000n);
  assert.equal(r.rows.find(x => x.transactionId === 'RET2026120200007').sens, 'envoye');
});

test('fichier sans colonnes reconnues : refusé en entier', () => {
  const r = parseCsvStatement('a,b,c\n1,2,3\n');
  assert.equal(r.ok, false);
});

test('bout en bout : PayPal en USD, mauvaise devise refusée, ID réutilisé sous une autre forme refusé', async () => {
  const v = createVerifier({ provider: statementProvider(parseCsvStatement(PAYPAL_EN)), store: memoryStore(), now: () => NOW });
  assert.equal((await v.check({ reference: '5TY05013RG002845M', expectedAmount: '1250', currency: 'XAF' })).verdict, 'NE_PAS_LIVRER');
  assert.equal((await v.check({ reference: '5TY05013RG002845M', expectedAmount: '1250.00', currency: 'USD' })).verdict, 'LIVRER');
  assert.equal((await v.check({ reference: '5ty0-5013-rg00-2845m', expectedAmount: '1250', currency: 'USD' })).verdict, 'NE_PAS_LIVRER');
  const w = createVerifier({ provider: statementProvider(parseCsvStatement(WISE)), store: memoryStore(), now: () => NOW });
  assert.equal((await w.check({ reference: '#1234567890', expectedAmount: '150', currency: 'EUR' })).verdict, 'LIVRER');
  assert.equal((await w.check({ reference: 'TRANSFER-1234567890', expectedAmount: '150', currency: 'EUR' })).verdict, 'NE_PAS_LIVRER');
});
