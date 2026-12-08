import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { AUTO_TEST_ACTIVITY_KEY, AUTO_WRITER_KEY } from '../src/tesla-auto/sources.mjs';

const root = new URL('../', import.meta.url);
const prefix = 'wallbox-test-';
const tab = prefix + 'tab';
const controller = prefix + 'controller';
const priceTopic = 'ess_control/cerbo/status';
const evCharger = 'evcharger';
const currentPath = '/SetCurrent';
const startStopPath = '/StartStop';
const startStopValues = { 0: 'Stop', 1: 'Start' };

const measurements = [
  ['mode', evCharger, '/Mode', 'enum', 'Wallbox-Modus'],
  ['startStop', evCharger, startStopPath, 'enum', 'Start/Stopp zurücklesen'],
  ['status', evCharger, '/Status', 'enum', 'Wallbox-Status'],
  ['setCurrent', evCharger, currentPath, 'float', 'Sollstrom (A) zurücklesen'],
  ['maxCurrent', evCharger, '/MaxCurrent', 'float', 'Wallbox-Maximalstrom (A)'],
  ['evCurrent', evCharger, '/Current', 'float', 'Wallbox-Iststrom (A)'],
  ['evPower', evCharger, '/Ac/Power', 'float', 'Wallbox-Leistung (W)'],
  ['gridPower', 'gridmeter', '/Ac/Power', 'float', 'Netzleistung (W)'],
  ['gridL1', 'gridmeter', '/Ac/L1/Current', 'float', 'Netzstrom L1 (A)'],
  ['gridL2', 'gridmeter', '/Ac/L2/Current', 'float', 'Netzstrom L2 (A)'],
  ['gridL3', 'gridmeter', '/Ac/L3/Current', 'float', 'Netzstrom L3 (A)'],
  ['soc', 'system', '/Dc/Battery/Soc', 'float', 'Hausakku Ist-SoC (%)'],
  ['minSoc', 'ess', '/Settings/CGwacs/BatteryLife/MinimumSocLimit', 'integer', 'Hausakku Mindest-SoC (%)'],
];

const localConfig = { enabled: false, gridLimitW: 20_000, phaseLimitsA: [null, null, null], durationSeconds: 60 };
const phasePowerMeasurements = [1, 2, 3].map(phase => [
  `evL${phase}Power`, evCharger, `/Ac/L${phase}/Power`, 'float', `Wallbox-Leistung L${phase} (W)`,
]);

function embedModule(name, directory = 'wallbox-test') {
  const source = readFileSync(new URL(`src/${directory}/${name}.mjs`, root), 'utf8');
  const exports = [...source.matchAll(/^export (?:const|let|function|class) (\w+)/gm)].map(([, key]) => key);
  const body = source
    .replace(/^import\s+[\s\S]*?\sfrom\s+['"][^'"]+['"];\r?\n/gm, '')
    .replace(/^export (?=(?:const|let|function|class)\b)/gm, '');
  // Keep module-local declarations private after stripping ESM syntax.
  return `const { ${exports.join(', ')} } = (() => {\n${body}\nreturn { ${exports.join(', ')} };\n})();\n`;
}

const victronMeasurement = (path, type, name, writable = false) => ({
  service: '', serviceObj: {}, path,
  pathObj: {
    path, type, name,
    ...(writable ? { writable: true } : {}),
    ...(path === startStopPath ? { enum: startStopValues } : {}),
  },
});

export function buildWallboxTestFlow() {
  const nodes = [{
    id: tab, type: 'tab', label: 'Victron Wallbox · beaufsichtigter Test', disabled: true,
    info: 'Separater Test mit 6 A. Siehe WALLBOX_TEST.md für Einrichtung, Start/Stopp und Abgleich nach Störungen.',
  }];
  const add = (suffix, type, name, x, y, wires, props = {}) => {
    const id = prefix + suffix;
    nodes.push({ id, type, z: tab, name, ...props, x, y, wires });
    return id;
  };
  const fn = (suffix, name, x, y, wires, func, props = {}) => add(suffix, 'function', name, x, y, wires, {
    func, outputs: wires.length, timeout: 0, noerr: 0, initialize: '', finalize: '', libs: [], ...props,
  });
  const toController = [[controller]];
  const commands = [
    ['arm', 'ARM', 'ARM · Test freigeben'],
    ['start', 'START', 'START · 6 A Test starten'],
    ['stop', 'STOP', 'STOP · Test beenden'],
    ['ack-recovery', 'ACK_RECOVERY', 'ACK · nach manuellem Abgleich'],
    ['tick', 'TICK', 'Überwachung (jede Sekunde)'],
  ];
  for (const [index, [suffix, topic, label]] of commands.entries()) {
    const isTick = topic === 'TICK';
    add(suffix, 'inject', label, 230, 100 + index * 45, toController, {
      props: [{ p: 'topic', vt: 'str' }], topic, once: isTick, onceDelay: '0.5',
      repeat: isTick ? '1' : '', crontab: '',
    });
  }

  const measurementNode = ([key, type, path, valueType, label], y, x = 230) => {
    fn('sample-' + key, key, x + 305, y, toController,
      `return { topic: 'SAMPLE', key: ${JSON.stringify(key)}, value: msg.payload };`);
    return add('input-' + key, 'victron-input-' + type, 'DIENST: ' + label, x, y,
      [[prefix + 'sample-' + key]], { ...victronMeasurement(path, valueType, label), onlyChanges: false });
  };
  const inputs = measurements.map((entry, index) => measurementNode(entry, 385 + index * 45));
  // Optional diagnostics are outside the required-input connection/error scope.
  phasePowerMeasurements.forEach((entry, index) => measurementNode(entry, 1015 + index * 45, 855));

  const mqtt = add('price', 'mqtt in', 'Tibber-Preis vom Shadow-Flow', 230, 325, toController, {
    topic: priceTopic, qos: '1', datatype: 'utf8', broker: prefix + 'mqtt-broker',
    nl: false, rap: true, rh: 0, inputs: 0,
  });
  nodes.push({
    id: prefix + 'mqtt-broker', type: 'mqtt-broker', name: 'LOKAL · Nur Shadow-Status lesen',
    broker: '', port: '1883', clientid: '', autoConnect: true, usetls: false, protocolVersion: '4',
    keepalive: '60', cleansession: true, autoUnsubscribe: true, sessionExpiry: '',
    birthTopic: '', birthQos: '1', birthPayload: '', birthRetain: 'false', birthMsg: {},
    closeTopic: '', closeQos: '1', closePayload: '', closeRetain: 'false', closeMsg: {},
    willTopic: '', willQos: '1', willPayload: '', willRetain: 'false', willMsg: {},
  });

  const read = add('read', 'file in', 'Journal lesen / Schreibprüfung', 1280, 290, toController, {
    filename: 'filename', filenameType: 'msg', format: '', encoding: 'none',
    chunk: false, sendError: true, allProps: true,
  });
  const write = add('write', 'file', 'Journal schreiben und schließen', 1290, 345, toController, {
    filename: 'filename', filenameType: 'msg', appendNewline: false, createDir: false,
    overwriteFile: 'true', encoding: 'utf8',
  });
  // The Victron palette writes any configured initial value on deployment.
  const setCurrent = add('set-current', 'victron-output-evcharger', 'DIENST: Wallbox Sollstrom', 1280, 410,
    [], victronMeasurement(currentPath, 'float', 'Set charge current (manual mode) (A)', true));
  const startStop = add('start-stop', 'victron-output-evcharger', 'DIENST: Wallbox Start/Stopp', 1280, 465,
    [], victronMeasurement(startStopPath, 'enum', 'Start/stop charging (manual mode)', true));
  const debug = add('debug', 'debug', 'Wallbox-Teststatus', 1250, 530, [], {
    active: true, tosidebar: true, console: false, tostatus: false, complete: 'payload',
    targetType: 'msg', statusVal: '', statusType: 'auto',
  });

  const source = [
    '// Lokale Einstellungen vor dem beaufsichtigten Test prüfen.',
    `const local = ${JSON.stringify(localConfig)};`,
    ...['controller', 'sources', 'runtime'].map(name => embedModule(name)),
    embedModule('wallbox-test-result', 'ess-shadow'),
    'const nowMs = Date.now();',
    `const autoWriter = global.get(${JSON.stringify(AUTO_WRITER_KEY)});`,
    'const autoOwns = autoWriter?.active === true || Boolean(autoWriter?.pendingFile || autoWriter?.pendingRecord);',
    'const effective = autoOwns ? { ...local, enabled: false } : local;',
    'const outputs = handleWallboxMessage(msg, context, node, effective, nowMs);',
    'if (autoOwns && (outputs[2] || outputs[3]?.payload === 1)) {',
    '  const recovery = handleWallboxMessage({ topic: "IO_ERROR" }, context, node, effective, nowMs);',
    '  outputs[2] = null;',
    '  outputs[3] = recovery[3]?.payload === 0 ? recovery[3] : null;',
    '  outputs[4] = recovery[4] ?? outputs[4];',
    '}',
    'const state = context.get("wallboxRuntime")?.state;',
    'const active = Boolean(state?.record) || (state?.phase != null && !["BOOTING", "IDLE"].includes(state.phase));',
    `const previous = global.get(${JSON.stringify(AUTO_TEST_ACTIVITY_KEY)});`,
    'if (active || previous?.active !== true || (previous.nodeId === node.id && state?.phase === "IDLE")) {',
    `  global.set(${JSON.stringify(AUTO_TEST_ACTIVITY_KEY)}, { nodeId: node.id, active, observedAtMs: nowMs });`,
    '}',
    'if (outputs[4]) {',
    '  try {',
    '    const result = wallboxTestResult(outputs[4].payload, msg.topic, nowMs, global.get(WALLBOX_TEST_RESULT_KEY));',
    '    if (result) global.set(WALLBOX_TEST_RESULT_KEY, result);',
    '  } catch { node.warn("Wallbox-Testmeldung konnte nicht gespeichert werden"); }',
    '}',
    'return outputs;',
  ].join('\n');
  fn('controller', 'LOKAL · Grenzen und Teststeuerung', 875, 410,
    [[read], [write], [setCurrent], [startStop], [debug]], source, {
      initialize: "context.set('wallboxRuntime', null);",
    });

  const monitored = [...inputs, setCurrent, startStop, mqtt];
  add('catch', 'catch', 'Fehler beim Schreiben und bei Eingängen', 260, 1015, toController, {
    scope: [write, ...monitored], uncaught: false,
  });
  // File In's ordinary output carries the native, correlated error (for example ENOENT).
  add('file-read-catch', 'catch', 'Doppelte Lesefehler abfangen', 1280, 610, [[]], { scope: [read], uncaught: false });
  add('status', 'status', 'Verbindungsstatus beobachten', 245, 1070, [[prefix + 'status-adapter']], {
    scope: monitored,
  });
  fn('status-adapter', 'Verbindungsfehler melden', 575, 1070, toController, [
    "const status = msg.status;",
    "const text = typeof status?.text === 'string' ? status.text : '';",
    "const failed = status?.fill === 'red' || /\\b(?:disconnected|not connected|error|failed|nicht verbunden|verbindung getrennt|fehler)\\b/i.test(text);",
    "return failed ? { topic: 'IO_ERROR' } : null;",
  ].join('\n'));

  add('instructions', 'comment', 'Beaufsichtigter Test · ARM, dann START · STOP jederzeit', 335, 45, [], {
    info: 'Vor Freigabe WALLBOX_TEST.md lesen. Alle Wallbox-Nodes auf dieselbe Station setzen. Vier Netzwerte vom selben physischen Netzzähler beziehen. Stromgrenzen je Phase vor Ort bestätigen. Nur nach Rückmeldung über Stopp und wiederhergestellten Sollstrom erneut starten.',
  });
  return nodes;
}

export function serializeWallboxTestFlow(nodes) {
  return `${JSON.stringify(nodes, null, 2)}\n`;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  writeFileSync(new URL('flows-wallbox-test.json', root), serializeWallboxTestFlow(buildWallboxTestFlow()), 'utf8');
}
