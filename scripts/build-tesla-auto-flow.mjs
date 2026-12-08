import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AUTO_COMMAND_TOPIC, AUTO_STATUS_TOPIC, AUTO_SNAPSHOT_KEY } from '../src/tesla-auto/sources.mjs';

const root = new URL('../', import.meta.url);
const prefix = 'tesla-auto-';
const id = name => prefix + name;
const tab = id('tab');
const localConfig = {
  enabled: false, commissioningConfirmed: false, independentStopConfirmed: false, testControllerDisabled: false,
  gridLimitW: 12000, phaseLimitsA: [null, null, null], maxCurrentA: 16, maxPowerW: 11000,
};
const currentPath = '/SetCurrent';
const startStopPath = '/StartStop';
const measurements = [
  ['mode', 'evcharger', '/Mode', 'enum', 'Wallbox-Modus'],
  ['startStop', 'evcharger', startStopPath, 'enum', 'Start/Stopp zurücklesen'],
  ['status', 'evcharger', '/Status', 'enum', 'Wallbox-Status'],
  ['setCurrent', 'evcharger', currentPath, 'float', 'Sollstrom (A) zurücklesen'],
  ['maxCurrent', 'evcharger', '/MaxCurrent', 'float', 'Wallbox-Maximalstrom (A)'],
  ['evCurrent', 'evcharger', '/Current', 'float', 'Wallbox-Iststrom (A)'],
  ['evPower', 'evcharger', '/Ac/Power', 'float', 'Wallbox-Leistung (W)'],
  ['gridPower', 'gridmeter', '/Ac/Power', 'float', 'Netzleistung (W)'],
  ['gridL1', 'gridmeter', '/Ac/L1/Current', 'float', 'Netzstrom L1 (A)'],
  ['gridL2', 'gridmeter', '/Ac/L2/Current', 'float', 'Netzstrom L2 (A)'],
  ['gridL3', 'gridmeter', '/Ac/L3/Current', 'float', 'Netzstrom L3 (A)'],
  ['evSessionEnergy', 'evcharger', '/Session/Energy', 'float', 'Wallbox-Sitzungsenergie (kWh)'],
];
const measurement = (path, type, name, writable = false) => ({
  service: '', serviceObj: {}, path,
  pathObj: { path, type, name, ...(writable ? { writable: true } : {}),
    ...(path === startStopPath ? { enum: { 0: 'Stop', 1: 'Start' } } : {}) },
});

function embed(name, directory = 'tesla-auto', subset = null) {
  const source = readFileSync(new URL(`src/${directory}/${name}.mjs`, root), 'utf8');
  const exports = [...source.matchAll(/^export (?:const|let|function|class) (\w+)/gm)]
    .map(([, key]) => key).filter(key => subset === null || subset.includes(key));
  const body = source.replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/^export (?=(?:const|let|function|class)\b)/gm, '');
  return `const { ${exports.join(', ')} } = (() => {\n${body}\nreturn { ${exports.join(', ')} };\n})();\n`;
}

export function buildTeslaAutoFlow() {
  const nodes = [{
    id: tab, type: 'tab', label: 'Tesla · Automatisches Wallbox-Laden', disabled: true,
    info: 'Vor Inbetriebnahme TESLA_AUTO.md lesen. Die Wallbox-Steuerung benötigt den Shadow-Flow, den MQTT-Broker und alle direkten Victron-Messwerte.',
  }];
  const add = (suffix, type, name, x, y, wires, props = {}) => {
    nodes.push({ id: id(suffix), type, z: tab, name, ...props, x, y, wires });
    return id(suffix);
  };
  const fn = (suffix, name, x, y, wires, func, props = {}) => add(suffix, 'function', name, x, y, wires, {
    func, outputs: wires.length, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], ...props,
  });
  const control = [[id('controller')]];
  add('tick', 'inject', 'Überwachung (jede Sekunde)', 220, 100, control, {
    props: [{ p: 'topic', vt: 'str' }], topic: 'TICK', once: true, onceDelay: '0.5', repeat: '1', crontab: '',
  });
  add('ack-recovery', 'inject', 'ACK · nach bestätigtem manuellem Stopp und Sollstrom-Abgleich', 310, 155, control, {
    props: [{ p: 'topic', vt: 'str' }], topic: 'ACK_RECOVERY', once: false, onceDelay: 0.1, repeat: '', crontab: '',
  });

  const mqtt = add('command', 'mqtt in', 'Home Assistant · Tesla-Automatikbefehl', 245, 215, [[id('command-adapter')]], {
    topic: AUTO_COMMAND_TOPIC, qos: '1', datatype: 'buffer', broker: id('mqtt-broker'),
    nl: false, rap: true, rh: 2, inputs: 0,
  });
  fn('command-adapter', 'Nur MQTT-Befehl und Retain übernehmen', 580, 215, control,
    `return msg.topic === ${JSON.stringify(AUTO_COMMAND_TOPIC)}
      ? { topic: ${JSON.stringify(AUTO_COMMAND_TOPIC)}, payload: msg.payload, retain: msg.retain } : null;`);
  nodes.push({
    id: id('mqtt-broker'), type: 'mqtt-broker', name: 'LOKAL · MQTT 5',
    broker: '', port: '1883', clientid: '', autoConnect: true, usetls: false, protocolVersion: '5',
    keepalive: '60', cleansession: true, autoUnsubscribe: true, sessionExpiry: '0',
    birthTopic: '', birthQos: '1', birthPayload: '', birthRetain: 'false', birthMsg: {},
    closeTopic: '', closeQos: '1', closePayload: '', closeRetain: 'false', closeMsg: {},
    willTopic: '', willQos: '1', willPayload: '', willRetain: 'false', willMsg: {},
  });
  const inputIds = measurements.map(([key, service, path, type, name], index) => {
    const y = 280 + index * 45;
    fn('sample-' + key, key, 560, y, control, `return { topic: 'SAMPLE', key: ${JSON.stringify(key)}, value: msg.payload };`);
    return add('input-' + key, 'victron-input-' + service, 'DIENST: ' + name, 240, y, [[id('sample-' + key)]], {
      ...measurement(path, type, name), onlyChanges: false,
    });
  });

  const read = add('read', 'file in', 'Journal lesen / Schreibprüfung', 1270, 250, control, {
    filename: 'filename', filenameType: 'msg', format: '', encoding: 'none',
    chunk: false, sendError: true, allProps: true,
  });
  const write = add('write', 'file', 'Journal schreiben und schließen', 1280, 310, control, {
    filename: 'filename', filenameType: 'msg', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8',
  });
  const current = add('set-current', 'victron-output-evcharger', 'DIENST: Wallbox Sollstrom', 1550, 380, [],
    measurement(currentPath, 'float', 'Set charge current (manual mode) (A)', true));
  const startStop = add('start-stop', 'victron-output-evcharger', 'DIENST: Wallbox Start/Stopp', 1550, 460, [],
    measurement(startStopPath, 'enum', 'Start/stop charging (manual mode)', true));
  const status = add('status', 'mqtt out', 'Home Assistant · Bestätigter Automatikstatus', 1320, 540, [], {
    topic: AUTO_STATUS_TOPIC, qos: '1', retain: 'false', broker: id('mqtt-broker'), respTopic: '',
    contentType: '', userProps: '', correl: '', expiry: '',
  });
  const runtime = embed('runtime');
  const controller = embed('controller');
  const sources = embed('sources');
  fn('controller', 'LOKAL · Grenzen und Freigaben', 870, 340,
    [[read], [write], [id('fence-set-current')], [id('fence-start-stop')], [status]], [
      '// Lokale Grenzwerte und Freigaben erst nach gemeinsamer Inbetriebnahme bestätigen.',
      `const local = ${JSON.stringify(localConfig, null, 2)};`,
      embed('planner'), controller, sources,
      embed('sources', 'wallbox-test', ['encodeWallboxSlot', 'selectWallboxJournal']), runtime,
      'return handleTeslaAutoMessage(msg, context, node, local, Date.now(), global.get(AUTO_SNAPSHOT_KEY), global);',
    ].join('\n'), {
      initialize: sources + controller + runtime + 'initializeTeslaAutoRuntime(context, node, Date.now(), global);',
      finalize: sources + runtime + 'finalizeTeslaAutoRuntime(context, global);',
    });
  // Victron outputs have no configured initial value. The fence returns only
  // the numerical payload, and each output has exactly one fixed upstream node.
  for (const [suffix, field, target, y] of [
    ['fence-set-current', 'setCurrent', current, 380], ['fence-start-stop', 'startStop', startStop, 460],
  ]) {
    fn(suffix, 'Einmalige Schreibfreigabe prüfen', 1260, y, [[target]], sources + runtime +
      `return consumeTeslaAutoWrite(msg, ${JSON.stringify(field)}, Date.now(), global.get(AUTO_SNAPSHOT_KEY), global);`);
  }

  const monitored = [...inputIds, current, startStop, mqtt, status];
  add('catch', 'catch', 'Direkte Eingangs- und Ausgangsfehler', 255, 860, [[id('fault')]], {
    scope: monitored, uncaught: false,
  });
  add('status-monitor', 'status', 'Verbindungsabbrüche', 245, 905, [[id('fault')]], { scope: monitored });
  fn('fault', 'Verbindungsfehler melden', 550, 880, control, `
const text = typeof msg.status?.text === 'string' ? msg.status.text : '';
return msg.error || msg.status?.fill === 'red' ||
  /\\b(?:disconnected|not connected|error|failed|nicht verbunden|verbindung getrennt|fehler)\\b/i.test(text)
  ? { topic: 'IO_ERROR' } : null;`);
  add('write-catch', 'catch', 'Journal-Schreibfehler', 1260, 590, control, { scope: [write], uncaught: false });
  add('read-catch', 'catch', 'Doppelte Journal-Lesefehler abfangen', 1290, 650, [[]], { scope: [read], uncaught: false });
  add('instructions', 'comment', 'Vor Freigabe TESLA_AUTO.md lesen', 270, 45, [], {
    info: 'Wallbox-Eingänge und Ausgänge an dieselbe Station binden. Alle vier Netzwerte aus demselben Netzzähler beziehen. Den bisherigen Test-Tab deaktivieren.',
  });
  return nodes;
}

export function serializeTeslaAutoFlow(nodes) {
  return `${JSON.stringify(nodes, null, 2)}\n`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  writeFileSync(new URL('flows-tesla-auto.json', root), serializeTeslaAutoFlow(buildTeslaAutoFlow()), 'utf8');
}
