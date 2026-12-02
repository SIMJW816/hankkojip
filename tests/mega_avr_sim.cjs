// Execute the compiled Mega firmware with simulated UART/GPIO/ADC peripherals.
// Usage: NODE_PATH=<directory containing avr8js> node tests/mega_avr_sim.cjs <firmware.hex> [enabled]
const fs = require('node:fs');
const assert = require('node:assert/strict');
const {spawnSync} = require('node:child_process');
const avr = require('avr8js');

function loadHex(file) {
  const flash = new Uint8Array(256 * 1024);
  flash.fill(0xff);
  let base = 0;
  for (const line of fs.readFileSync(file, 'utf8').trim().split(/\r?\n/)) {
    if (!line.startsWith(':')) throw new Error('Invalid Intel HEX');
    const count = parseInt(line.slice(1, 3), 16);
    const addr = parseInt(line.slice(3, 7), 16);
    const type = parseInt(line.slice(7, 9), 16);
    const bytes = Array.from({length: count}, (_, i) => parseInt(line.slice(9 + 2 * i, 11 + 2 * i), 16));
    if (type === 0) flash.set(bytes, base + addr);
    else if (type === 4) base = ((bytes[0] << 8) | bytes[1]) * 65536;
    else if (type === 1) break;
  }
  return new Uint16Array(flash.buffer);
}

const cpu = new avr.CPU(loadHex(process.argv[2]), 0x2100);
const enabled = process.argv[3] === 'enabled';
const ports = {};
for (const name of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L']) {
  // No external interrupts are needed; the library defaults for some ports describe the Uno.
  const cfg = {...avr[`port${name}Config`], externalInterrupts: [], pinChange: undefined};
  ports[name] = new avr.AVRIOPort(cpu, cfg);
}
new avr.AVRTimer(cpu, {...avr.timer0Config, compAInterrupt: 42, compBInterrupt: 44, ovfInterrupt: 46});
const serial = new avr.AVRUSART(cpu, {
  ...avr.usart0Config, rxCompleteInterrupt: 50, dataRegisterEmptyInterrupt: 52, txCompleteInterrupt: 54,
}, 16000000);
const adc = new avr.AVRADC(cpu, {...avr.adcConfig, adcInterrupt: 58});
adc.channelValues[0] = 0.25;
adc.channelValues[1] = 1.25;
// Default mode keeps HX711 absent. Enabled mode simulates a 100 g cup and flow.
ports.G.setPin(1, true);
let scaleRaw = 100000, latchedRaw = scaleRaw, scaleBit = 0, allowFlow = true;
const seen = new Set();
function activeOutputs() {
  const a = cpu.data[avr.portAConfig.PORT];
  const c = cpu.data[avr.portCConfig.PORT];
  const d = cpu.data[avr.portDConfig.PORT];
  const g = cpu.data[avr.portGConfig.PORT];
  return [!!(a & 0x0f), !!(a & 0xf0), !!(c & 0xf0), !!(c & 0x0f), !!(d & 0x80), !!(g & 0x04)];
}
for (const port of [ports.A, ports.C, ports.D, ports.G]) {
  port.addListener(() => {
    const active = activeOutputs();
    assert.ok(active.filter(Boolean).length <= 1, 'only one actuator may run');
    active.forEach((value, i) => { if (value) seen.add(i); });
  });
}
if (enabled) {
  ports.G.addListener((value, old) => {
    // D41/PG0: present one HX711 DOUT bit on each rising clock edge.
    if (!(value & 1) || (old & 1)) return;
    if (scaleBit < 24) ports.G.setPin(1, !!((latchedRaw >>> (23 - scaleBit)) & 1));
    else ports.G.setPin(1, true);
    if (++scaleBit === 25) {
      scaleBit = 0;
      cpu.addClockEvent(() => {
        if (allowFlow && activeOutputs().some(Boolean)) scaleRaw += 400;
        latchedRaw = scaleRaw;
        ports.G.setPin(1, false);
      }, 1280000); // 80 ms, synthetic converter.
    }
  });
  cpu.addClockEvent(() => ports.G.setPin(1, false), 500000);
}

let lines = [];
serial.onLineTransmit = line => lines.push(line);
function runCycles(cycles) {
  const until = cpu.cycles + cycles;
  while (cpu.cycles < until) {
    avr.avrInstruction(cpu);
    cpu.tick();
  }
}
function send(packet) {
  const frame = JSON.stringify(packet) + '\n';
  for (const ch of Buffer.from(frame)) {
    while (serial.rxBusy) runCycles(500);
    assert.equal(serial.writeByte(ch), true, 'UART RX must be enabled');
    runCycles(2000);
  }
  runCycles(3000000);
}
function allOff() {
  assert.equal(cpu.data[avr.portAConfig.PORT], 0, 'P1/P2 outputs low');
  assert.equal(cpu.data[avr.portCConfig.PORT], 0, 'P3/P4 outputs low');
  assert.equal(cpu.data[avr.portDConfig.PORT] & 0x80, 0, 'L1 relay off');
  assert.equal(cpu.data[avr.portGConfig.PORT] & 0x04, 0, 'L2 relay off');
}
function verifyServer(packet) {
  const check = spawnSync('python', ['-c',
    'import json,sys; from uart_device import decode_status; decode_status(json.load(sys.stdin))'],
  {input: JSON.stringify(packet), encoding: 'utf8', env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
  assert.equal(check.status, 0, `Server rejected STATUS: ${check.stderr}`);
}
runCycles(2000000);
allOff();
const session = '0123456789abcdef0123456789abcdef';
if (enabled) runCycles(8000000);
send({v: 1, command: 'GET_STATUS', session, seq: 1, ack: 0});
assert.equal(lines.length, 1, `Expected one STATUS; got ${JSON.stringify(lines)}`);
let status = JSON.parse(lines.shift());
verifyServer(status);
assert.equal(status.event, 'STATUS');
assert.equal(status.session, session);
assert.equal(status.seq, 1);
if (enabled) {
  assert.equal(status.ready, true, `Configured simulated scale must be ready: ${JSON.stringify(status)}`);
  assert.equal(status.safe, true);
  assert.equal(status.raw, 100000);
  assert.deepEqual(Object.keys(status.slots), ['P1', 'P2', 'P3', 'P4', 'L1', 'L2']);
  assert.ok(Math.abs(status.level_raw[0] - 51) <= 2);
  assert.ok(Math.abs(status.level_raw[1] - 256) <= 2);
  allOff();

  let seq = 1, ack = 1;
  function command(value) { send({v: 1, session, seq: ++seq, ack, ...value}); }
  function poll() {
    command({command: 'GET_STATUS'});
    assert.equal(lines.length, 1, `Expected one STATUS; got ${JSON.stringify(lines)}`);
    const value = JSON.parse(lines.shift());
    assert.equal(value.seq, seq);
    ack = seq;
    return value;
  }
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  command({command: 'START', job_id: id,
    items: ['P1', 'P2', 'P3', 'P4', 'L1', 'L2'].map(slot => ({slot, target_g: 2}))});
  let result;
  for (let i = 0; i < 30; ++i) {
    result = poll();
    if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
  }
  assert.equal(result.job.phase, 'completed', JSON.stringify(result));
  verifyServer(result);
  assert.equal(result.job.items.length, 6);
  assert.ok(result.job.items.every(item => item.done && item.actual_g > 0));
  assert.deepEqual([...seen].sort(), [0, 1, 2, 3, 4, 5], 'all six actuators must run');
  allOff();

  // Stop while P2 is dispensing: final status must be stopped, with outputs off.
  const stopId = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  command({command: 'START', job_id: stopId, items: [{slot: 'P2', target_g: 10}]});
  for (let i = 0; i < 15; ++i) {
    result = poll();
    if (result.job?.phase === 'dispensing') break;
  }
  assert.equal(result.job.phase, 'dispensing', JSON.stringify(result));
  command({command: 'STOP', job_id: stopId});
  for (let i = 0; i < 20; ++i) {
    result = poll();
    if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
  }
  assert.equal(result.job.phase, 'stopped', JSON.stringify(result));
  verifyServer(result);
  assert.ok(seen.has(1), 'P2 must actuate before stop');
  allOff();

  // No flow is an error; no simulated material reaches the scale.
  allowFlow = false;
  const noFlowId = 'cccccccccccccccccccccccccccccccc';
  command({command: 'START', job_id: noFlowId, items: [{slot: 'L2', target_g: 5}]});
  for (let i = 0; i < 25; ++i) {
    result = poll();
    if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
  }
  assert.equal(result.job.phase, 'error', JSON.stringify(result));
  assert.equal(result.job.error_code, 'NO_FLOW', JSON.stringify(result));
  verifyServer(result);
  assert.ok(seen.has(5), 'L2 must actuate before no-flow error');
  allOff();

  // Withhold server heartbeats during dispensing; the board must stop itself.
  allowFlow = true;
  const watchdogId = 'dddddddddddddddddddddddddddddddd';
  command({command: 'START', job_id: watchdogId, items: [{slot: 'P3', target_g: 20}]});
  for (let i = 0; i < 15; ++i) {
    result = poll();
    if (result.job?.phase === 'dispensing') break;
  }
  assert.equal(result.job.phase, 'dispensing', JSON.stringify(result));
  runCycles(16000000 * 3);
  result = poll();
  assert.equal(result.job.phase, 'error', JSON.stringify(result));
  assert.equal(result.job.error_code, 'WATCHDOG', JSON.stringify(result));
  verifyServer(result);
  allOff();
  console.log('PASS: Mega machine code: 6-slot completion, STOP, NO_FLOW, WATCHDOG, output exclusion, server STATUS validation');
  process.exit(0);
}
assert.equal(status.ready, false);
assert.equal(status.safe, true);
assert.equal(status.error_code, 'CONFIG');
assert.equal(status.raw, null);
assert.ok(Math.abs(status.level_raw[0] - 51) <= 2, `L1(A0): ${status.level_raw}`);
assert.ok(Math.abs(status.level_raw[1] - 256) <= 2, `L2(A1): ${status.level_raw}`);
allOff();

const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
send({v: 1, command: 'START', session, seq: 2, ack: 1, job_id: id, items: [{slot: 'P1', target_g: 3}]});
assert.equal(lines.length, 0, 'START has no unsolicited response');
allOff();
send({v: 1, command: 'GET_STATUS', session, seq: 3, ack: 1});
assert.equal(lines.length, 1);
status = JSON.parse(lines.shift());
assert.equal(status.job.id, id);
assert.equal(status.job.phase, 'error');
assert.equal(status.job.error_code, 'NOT_READY');
assert.equal(status.safe, true);
allOff();
let seq = 3, ack = 3;
function command(value) { send({v: 1, session, seq: ++seq, ack, ...value}); }
function poll() {
  command({command: 'GET_STATUS'});
  assert.equal(lines.length, 1, `Expected one STATUS; got ${JSON.stringify(lines)}`);
  const value = JSON.parse(lines.shift());
  assert.equal(value.seq, seq);
  verifyServer(value);
  ack = seq;
  return value;
}
// All six outputs are exercised in turn, without a scale or fabricated grams.
for (const [i, slot] of ['P1', 'P2', 'P3', 'P4', 'L1', 'L2'].entries()) {
  const id = String(i + 1).repeat(32);
  command({command: 'MANUAL_START', job_id: id, slot, duration_ms: 1000});
  if (i === 0) adc.channelValues[0] = 3.0;
  let result = poll();
  assert.equal(result.manual.id, id);
  assert.equal(result.manual.phase, 'running', JSON.stringify(result));
  assert.equal(result.safe, false);
  if (i === 0) assert.ok(Math.abs(result.level_raw[0] - 614) <= 2, 'level sampling continues during motor operation');
  for (let j = 0; j < 10 && result.manual.phase === 'running'; ++j) result = poll();
  assert.equal(result.manual.phase, 'completed', JSON.stringify(result));
  assert.equal(result.safe, true);
  allOff();
  if (i === 0) adc.channelValues[0] = 0.25;
}
assert.deepEqual([...seen].sort(), [0, 1, 2, 3, 4, 5]);

// A retry with the same ID must not run the motor a second time.
command({command: 'MANUAL_START', job_id: '6'.repeat(32), slot: 'L2', duration_ms: 1000});
status = poll();
assert.equal(status.manual.phase, 'completed');
allOff();

// STOP must interrupt a long manual command.
const stopId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaab';
command({command: 'MANUAL_START', job_id: stopId, slot: 'L1', duration_ms: 10000});
status = poll();
assert.equal(status.manual.phase, 'running');
command({command: 'STOP', job_id: stopId});
status = poll();
assert.equal(status.manual.phase, 'stopped');
assert.equal(status.safe, true);
allOff();

// A missing heartbeat turns every output off without another command.
const timeoutId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaac';
command({command: 'MANUAL_START', job_id: timeoutId, slot: 'P4', duration_ms: 10000});
status = poll();
assert.equal(status.manual.phase, 'running');
runCycles(16000000 * 3);
status = poll();
assert.equal(status.manual.phase, 'error');
assert.equal(status.manual.error_code, 'WATCHDOG');
allOff();

// Invalid durations cannot drive outputs and must remain parseable by the server.
const badId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaad';
command({command: 'MANUAL_START', job_id: badId, slot: 'L2', duration_ms: 10001});
status = poll();
assert.equal(status.manual.phase, 'error');
assert.equal(status.manual.error_code, 'BAD_PLAN');
allOff();

// A new controller session interrupts an active manual command.
const sessionId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaae';
command({command: 'MANUAL_START', job_id: sessionId, slot: 'P1', duration_ms: 10000});
status = poll();
assert.equal(status.manual.phase, 'running');
send({v: 1, command: 'GET_STATUS', session: 'fedcba9876543210fedcba9876543210', seq: 1, ack: 0});
assert.equal(lines.length, 1);
status = JSON.parse(lines.shift());
verifyServer(status);
assert.equal(status.manual.phase, 'error');
assert.equal(status.manual.error_code, 'SESSION_CHANGED');
allOff();
console.log('PASS: Mega machine code: raw ADC, six manual outputs, exclusion, STOP, replay, WATCHDOG, session change, invalid duration');
