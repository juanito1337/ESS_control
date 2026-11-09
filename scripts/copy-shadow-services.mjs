#!/usr/bin/env node
// Offline transfer of input selections only. The result stays on the operator's machine.
import { closeSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

const shadowLabel = 'Cerbo ESS + EV shadow (READ ONLY)';
const serviceKinds = new Map([
  ['victron-input-system', 'system'],
  ['victron-input-ess', 'settings'],
  ['victron-input-evcharger', 'evcharger'],
]);

class TransferError extends Error {}

function readJson(file, message) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new TransferError(message);
  }
}

function findTab(nodes) {
  const tabs = nodes.filter(node => node?.type === 'tab' && node.label === shadowLabel);
  const id = tabs[0]?.id;
  if (tabs.length !== 1 || typeof id !== 'string' || !id.trim() ||
      nodes.filter(node => node?.id === id).length !== 1) {
    throw new TransferError('Genau ein Shadow-Tab mit dem ursprünglichen Namen wird benötigt.');
  }
  return tabs[0];
}

function safeLabel(value, fallback) {
  return typeof value === 'string' && value.trim() && value.length <= 160 && !/[<>\x00-\x1f\x7f]/.test(value)
    ? value : fallback;
}

function transfer(source, output) {
  const exported = readJson(source, 'Exportdatei fehlt oder enthält kein gültiges JSON.');
  const installed = Array.isArray(exported) ? exported : exported?.flows;
  if (!Array.isArray(installed)) throw new TransferError('Die Datei enthält keinen Node-RED-Flow-Export.');
  const sourceTab = findTab(installed);
  const shadow = installed.filter(node => node?.z === sourceTab.id);

  const built = readJson(new URL('../flows-ess-shadow.json', import.meta.url), 'Paketdatei flows-ess-shadow.json fehlt.');
  if (!Array.isArray(built)) throw new TransferError('Die Paketdatei ist kein Flow.');
  const targetTab = findTab(built);
  const inputs = built.filter(node => node.z === targetTab.id && serviceKinds.has(node.type));
  if (inputs.length !== 13) throw new TransferError('Die Paketdatei enthält nicht genau 13 erwartete Eingänge.');

  const chargerServices = new Set();
  for (const node of inputs) {
    const matches = shadow.filter(input => input.type === node.type && input.path === node.path);
    if (matches.length !== 1) throw new TransferError('Die Zuordnung für ' + node.name + ' ist nicht eindeutig.');
    const old = matches[0];
    const kind = serviceKinds.get(node.type);
    const format = new RegExp('^com\\.victronenergy\\.' + kind + '(?:\\.[a-zA-Z0-9_-]+)*(?:/[0-9]+)?$');
    if (typeof old.service !== 'string' || !format.test(old.service) || old.pathObj?.path !== node.path ||
        old.serviceObj?.service !== old.service) {
      throw new TransferError('Die gespeicherte Auswahl für ' + node.name + ' ist unvollständig oder widersprüchlich.');
    }
    if (kind === 'evcharger') chargerServices.add(old.service);
    node.service = old.service;
    node.serviceObj = { service: old.service, name: safeLabel(old.serviceObj?.name, node.name) };
    node.pathObj = { ...node.pathObj, name: safeLabel(old.pathObj.name, node.pathObj.name) };
  }
  if (chargerServices.size !== 1) throw new TransferError('Die EV-Eingänge gehören zu unterschiedlichen Ladestationen.');

  const bytes = JSON.stringify(built, null, 2) + '\n';
  let file;
  try {
    file = openSync(output, 'wx', 0o600);
    try {
      writeFileSync(file, bytes);
    } finally {
      closeSync(file);
    }
  } catch {
    if (file !== undefined) {
      try { unlinkSync(output); } catch { /* Keep the primary error. */ }
    }
    throw new TransferError('Die Zieldatei konnte nicht neu angelegt werden. Eine vorhandene Datei bleibt erhalten.');
  }
}

try {
  const [source, output, ...extra] = process.argv.slice(2);
  if (!source || !output || extra.length) {
    throw new TransferError('node scripts/copy-shadow-services.mjs ALT.json NEU-privat.json');
  }
  transfer(source, output);
  console.log('13 Victron-Dienstzuordnungen in die private Importdatei übernommen.');
} catch (error) {
  console.error('Zuordnung: ' + (error instanceof TransferError ? error.message : 'Unerwarteter Fehler.'));
  process.exitCode = 1;
}
