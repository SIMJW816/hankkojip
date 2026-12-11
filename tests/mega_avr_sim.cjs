// Execute the compiled Mega firmware with simulated UART/GPIO/I2C/ADC peripherals.
// Usage: NODE_PATH=<directory containing avr8js> node tests/mega_avr_sim.cjs <firmware.hex> [enabled|uncalibrated|levels|small|retry] [direct]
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
const mode = process.argv[3];
const enabled = mode === 'enabled' || mode === 'levels' || mode === 'small' || mode === 'retry';
const kit0176 = process.argv[4] !== 'direct';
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
// A connected HX711 simulates a 100 g cup and flow.
let scaleConnected = enabled || mode === 'uncalibrated';
let scaleRaw = 100000, allowFlow = true, kit0176Marker = 0x12;
let nextSamples = [], flowCeiling = Infinity;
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
if (kit0176) {
  const twi = new avr.AVRTWI(cpu, {...avr.twiConfig, twiInterrupt: 78}, 16000000);
  let initialized = false;
  let requestedAt = null;
  let written = [];
  let reply = [];
  twi.eventHandler = {
    start() { twi.completeStart(); },
    connectToSlave(address, write) {
      assert.equal(address, 0x64);
      if (!scaleConnected) {
        initialized = false;
        requestedAt = null;
      } else if (!write) {
        // millis() has fractional corrections, so a 22 ms count can span slightly under 21 ms.
        assert.ok(requestedAt !== null && cpu.cycles - requestedAt >= 20 * 16000,
          'the KIT0176 needs time to prepare its register reply');
        requestedAt = null;
        if (allowFlow && activeOutputs().some(Boolean)) scaleRaw = Math.min(flowCeiling, scaleRaw + 200);
        const sample = nextSamples.length ? nextSamples.shift() : scaleRaw;
        reply = [kit0176Marker, (sample >>> 16) & 255, (sample >>> 8) & 255, sample & 255];
      }
      twi.completeConnect(scaleConnected);
    },
    writeByte(value) {
      written.push(value);
      twi.completeWrite(true);
    },
    readByte() {
      assert.ok(reply.length);
      twi.completeRead(reply.shift());
    },
    stop() {
      if (written.length === 2) {
        assert.deepEqual(written, [0x70, 0x65]);
        initialized = true;
      } else if (written.length) {
        assert.ok(initialized);
        assert.deepEqual(written, [0x66]);
        requestedAt = cpu.cycles;
      }
      written = [];
      twi.completeStop();
    },
  };
} else {
  // Direct HX711 uses D20/PD1 for DOUT and D21/PD0 for SCK.
  ports.D.setPin(1, true);
  if (scaleConnected) {
    let latchedRaw = scaleRaw, scaleBit = 0;
    ports.D.addListener((value, old) => {
      if (!(value & 1) || (old & 1)) return;
      if (scaleBit < 24) ports.D.setPin(1, !!((latchedRaw >>> (23 - scaleBit)) & 1));
      else ports.D.setPin(1, true);
      if (++scaleBit === 25) {
        scaleBit = 0;
        cpu.addClockEvent(() => {
          if (!scaleConnected) return;
          if (allowFlow && activeOutputs().some(Boolean)) scaleRaw = Math.min(flowCeiling, scaleRaw + 400);
          latchedRaw = nextSamples.length ? nextSamples.shift() : scaleRaw;
          ports.D.setPin(1, false);
        }, 1280000); // 80 ms, synthetic converter.
      }
    });
    cpu.addClockEvent(() => ports.D.setPin(1, false), 500000);
  }
}

let lines = [];
serial.onLineTransmit = line => lines.push(line);
function runCycles(cycles) {
  const until = cpu.cycles + cycles;
  while (cpu.cycles < until) {
    const interruptsEnabled = cpu.interruptsEnabled;
    avr.avrInstruction(cpu);
    if (!interruptsEnabled && cpu.interruptsEnabled) {
      // AVR executes one more instruction before servicing an interrupt.
      // AVR-GCC relies on this delay between restoring SREG and writing SPL.
      cpu.data[0x5f] &= 0x7f;
      cpu.tick();
      cpu.data[0x5f] |= 0x80;
    } else {
      cpu.tick();
    }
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
  const check = spawnSync(process.env.PYTHON || 'python3', ['-c',
    'import base64,json,sys; from uart_device import decode_status; decode_status(json.loads(base64.b64decode(sys.argv[1])))',
    Buffer.from(JSON.stringify(packet)).toString('base64')],
  {encoding: 'utf8', env: {...process.env, PYTHONDONTWRITEBYTECODE: '1'}});
  if (check.status !== 0) assert.ifError(check.error);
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
  for (const [slot, info] of Object.entries(status.slots)) {
    if (mode === 'levels' && slot.startsWith('L')) assert.equal(info.present, true);
    else {
      assert.equal(info.has_level_sensor, false);
      assert.equal(info.present, null);
    }
  }
  assert.ok(Math.abs(status.level_raw[0] - 51) <= 2);
  assert.ok(Math.abs(status.level_raw[1] - 256) <= 2);
  allOff();

  let seq = 1, ack = 1;
  function command(value) { send({v: 1, session, seq: ++seq, ack, ...value}); }
  function poll() {
    const requestedAt = cpu.cycles;
    command({command: 'GET_STATUS'});
    const deadline = requestedAt + 450 * 16000;
    while (!lines.length && cpu.cycles < deadline) runCycles(Math.min(125000, deadline - cpu.cycles));
    assert.equal(lines.length, 1, `Expected one STATUS; got ${JSON.stringify(lines)}`);
    const value = JSON.parse(lines.shift());
    assert.equal(value.seq, seq);
    ack = seq;
    return value;
  }

  if (mode === 'retry') {
    allowFlow = false;
    let scenario = 'reaches_target', l1WasOn = false, l2WasOn = false;
    let l1OnAt = [], l1OffAt = [], l2OnAt = [];
    ports.D.addListener(() => {
      const on = activeOutputs()[4];
      if (!l1WasOn && on) {
        l1OnAt.push(cpu.cycles);
        scaleRaw = scenario === 'reaches_target' && l1OnAt.length === 1 ? 100500 :
          scenario === 'no_flow_fails' ? 100100 :
          scenario === 'no_flow_recovers' && l1OnAt.length === 1 ? 100100 : 101100;
      }
      if (l1WasOn && !on) {
        l1OffAt.push(cpu.cycles);
        if (scenario === 'reaches_target' && l1OffAt.length === 1) scaleRaw = 100250;
      }
      l1WasOn = on;
    });
    ports.G.addListener(() => {
      const on = activeOutputs()[5];
      if (!l2WasOn && on) {
        l2OnAt.push(cpu.cycles);
        scaleRaw = scenario === 'reaches_target' ? 100850 :
          scenario === 'no_flow_recovers' && l2OnAt.length === 1 ? 101150 : 101700;
      }
      l2WasOn = on;
    });
    const items = [{slot: 'L1', target_g: 1}, {slot: 'L2', target_g: 0.5}];
    command({command: 'START', job_id: 'abcdefabcdefabcdefabcdefabcdefab', items});
    let result;
    for (let i = 0; i < 15; ++i) {
      result = poll();
      if (result.job?.phase === 'dispensing' && result.raw === 100500 &&
          Math.abs(result.job.live_g - 0.5) < 0.001) break;
    }
    assert.equal(result.job?.phase, 'dispensing', JSON.stringify(result));
    assert.equal(result.raw, 100500);
    assert.ok(activeOutputs()[4], 'a 1g target must not stop at 0.5g because of cutoff');
    nextSamples = [101100];
    result = poll();
    assert.equal(nextSamples.length, 0, 'the injected high reading must reach the firmware');
    assert.equal(result.job?.phase, 'dispensing', 'one high reading must not interrupt dispensing');
    assert.ok(Math.abs(result.job.live_g - 0.5) < 0.001, 'one high reading must not change the median peak');
    assert.ok(activeOutputs()[4], 'the same ingredient must keep dispensing after one high reading');
    assert.equal(l1OffAt.length, 0, 'one high reading must not stop the output');
    assert.equal(l2OnAt.length, 0, 'the next ingredient must not start below target');
    scaleRaw = 100250;
    for (let i = 0; i < 3; ++i) {
      result = poll();
      if (result.raw === 100250) break;
    }
    assert.equal(result.raw, 100250);
    assert.ok(Math.abs(result.job.live_g - 0.5) < 0.001, 'the recorded median peak must not decrease');
    nextSamples = [101100, 101100];
    for (let i = 0; i < 5; ++i) {
      result = poll();
      if (!nextSamples.length && l1OffAt.length && result.job?.phase === 'settling') break;
    }
    assert.equal(nextSamples.length, 0);
    assert.equal(result.job?.phase, 'settling', 'the median peak must determine when the target is reached');
    assert.ok(Math.abs(result.job.live_g - 1.1) < 0.001);
    assert.equal(l1OnAt.length, 1);
    assert.equal(l2OnAt.length, 0, 'the next ingredient must wait after reaching the target');
    for (let i = 0; i < 80; ++i) {
      result = poll();
      if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
    }
    assert.equal(result.job?.phase, 'completed', JSON.stringify(result));
    assert.equal(l1OnAt.length, 1, 'a lower settled reading must not restart the first ingredient');
    assert.ok(l2OnAt[0] - l1OffAt[0] >= 2995 * 16000, 'the next ingredient must wait three seconds');
    assert.ok(Math.abs(result.job.items[0].actual_g - 1.1) < 0.001, 'the result must retain the median peak');
    assert.ok(result.job.items[1].actual_g >= 0.5 && result.job.items[1].actual_g < 0.8, JSON.stringify(result));
    verifyServer(result);
    allOff();

    // A stalled first attempt retries the same ingredient before starting the next.
    scaleRaw = 100000;
    for (let i = 0; i < 10; ++i) {
      result = poll();
      if (result.ready && result.raw === 100000) break;
    }
    assert.ok(result.ready && result.raw === 100000, JSON.stringify(result));
    scenario = 'no_flow_recovers'; l1OnAt = []; l1OffAt = []; l2OnAt = [];
    command({command: 'START', job_id: '1234567890abcdef1234567890abcdef', items});
    for (let i = 0; i < 100; ++i) {
      result = poll();
      if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
    }
    assert.equal(result.job?.phase, 'completed', JSON.stringify(result));
    assert.equal(l1OnAt.length, 2, 'no-flow must retry the same ingredient once');
    assert.ok(l1OnAt[1] - l1OffAt[0] < 2995 * 16000, 'retry must not have a fixed three-second wait');
    assert.ok(l2OnAt[0] > l1OnAt[1], 'the next ingredient must wait for the retry');
    assert.equal(l2OnAt.length, 2, 'the next ingredient must receive its own no-flow retry');
    assert.ok(result.job.items[0].actual_g >= 1 && result.job.items[0].actual_g < 1.3, JSON.stringify(result));
    assert.ok(result.job.items[1].actual_g >= 0.5 && result.job.items[1].actual_g < 0.8, JSON.stringify(result));
    verifyServer(result);
    allOff();

    // Repeated no-flow failures exhaust the bounded retry without starting L2.
    scaleRaw = 100000;
    for (let i = 0; i < 10; ++i) {
      result = poll();
      if (result.ready && result.raw === 100000) break;
    }
    assert.ok(result.ready && result.raw === 100000, JSON.stringify(result));
    scenario = 'no_flow_fails'; l1OnAt = []; l1OffAt = []; l2OnAt = [];
    command({command: 'START', job_id: 'fedcbafedcbafedcbafedcbafedcbafe', items});
    for (let i = 0; i < 120; ++i) {
      result = poll();
      if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
    }
    assert.equal(result.job?.phase, 'error', JSON.stringify(result));
    assert.equal(result.job.error_code, 'ITEMS_FAILED');
    assert.equal(result.job.items[0].error_code, 'NO_FLOW');
    assert.ok(result.job.items[0].actual_g > 0 && result.job.items[0].actual_g < 1);
    assert.equal(l1OnAt.length, 2, 'no-flow retry must stay bounded');
    assert.equal(l2OnAt.length, 0, 'the next ingredient must not start after retry failure');
    assert.equal(result.job.items[1].done, false);
    assert.equal(result.job.items[1].actual_g, null);
    verifyServer(result);
    allOff();
    console.log('PASS: cup tare, median peak, target wait and bounded no-flow retry');
    process.exit(0);
  }

  if (mode === 'small') {
    flowCeiling = 100200;
    let l1WasOn = false, l2WasOn = false;
    let l1OffAt = null, l1StopRaw = null, l2OnAt = null, l2OffAt = null, l2Starts = 0;
    ports.D.addListener(() => {
      const on = activeOutputs()[4];
      if (l1WasOn && !on && l1OffAt === null) {
        l1OffAt = cpu.cycles;
        l1StopRaw = scaleRaw;
        flowCeiling = Infinity;
        scaleRaw += 1000; // Residual material lands during the waiting interval.
      }
      l1WasOn = on;
    });
    ports.G.addListener(() => {
      const on = activeOutputs()[5];
      if (!l2WasOn && on) {
        ++l2Starts;
        if (l2OnAt === null) l2OnAt = cpu.cycles;
      }
      if (l2WasOn && !on && l2OffAt === null) l2OffAt = cpu.cycles;
      l2WasOn = on;
    });
    command({command: 'START', job_id: '77777777777777777777777777777777',
      items: [{slot: 'L1', target_g: 0.2}, {slot: 'P1', target_g: 0}, {slot: 'L2', target_g: 0.5}]});
    let result;
    for (let i = 0; i < 80; ++i) {
      result = poll();
      if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
    }
    assert.equal(result.job?.phase, 'completed', JSON.stringify(result));
    assert.deepEqual(result.job.items.map(item => [item.slot, item.target_g]), [['L1', 0.2], ['L2', 0.5]]);
    assert.equal(l1StopRaw, 100200,
      'confirmed 0.2 g must stop relative to the 100 g cup');
    assert.ok(l1OffAt !== null && l2OnAt !== null && l2OffAt !== null, 'both pumps must turn on and off');
    assert.ok(l2OnAt - l1OffAt >= 2995 * 16000, 'the next pump must wait at least three seconds');
    assert.ok(cpu.cycles - l2OffAt >= 2995 * 16000, 'the final result must wait for settling');
    assert.ok(result.job.items[0].actual_g > 1, JSON.stringify(result));
    assert.equal(result.job.items[0].error_code, undefined, 'exceeding the target is not a failure');
    assert.equal(result.job.error_code, undefined);
    // Confirmation needs three readings at target; the simulated flow can overshoot.
    assert.ok(result.job.items[1].actual_g >= 0.5 && result.job.items[1].actual_g < (kit0176 ? 1.1 : 1.7), JSON.stringify(result));
    verifyServer(result);
    allOff();

    // A user stop during the wait must not start the next pump or wait three seconds.
    for (let i = 0; i < 10 && !poll().ready; ++i) {}
    const stopId = '88888888888888888888888888888888';
    command({command: 'START', job_id: stopId,
      items: [{slot: 'L1', target_g: 0.5}, {slot: 'L2', target_g: 0.5}]});
    for (let i = 0; i < 15; ++i) {
      result = poll();
      if (result.job?.phase === 'settling') break;
    }
    assert.equal(result.job.phase, 'settling', JSON.stringify(result));
    const stopAt = cpu.cycles;
    command({command: 'STOP', job_id: stopId});
    for (let i = 0; i < 15; ++i) {
      result = poll();
      if (result.job?.phase === 'stopped') break;
    }
    assert.equal(result.job.phase, 'stopped', JSON.stringify(result));
    assert.ok(cpu.cycles - stopAt < 2 * 16000000, 'STOP should not wait for the next step');
    assert.equal(l2Starts, 1, 'the next pump must not start after STOP');
    allOff();

    // Losing the controller during the wait must still trigger the watchdog.
    for (let i = 0; i < 10 && !poll().ready; ++i) {}
    const watchdogId = '99999999999999999999999999999999';
    command({command: 'START', job_id: watchdogId,
      items: [{slot: 'L1', target_g: 0.5}, {slot: 'L2', target_g: 0.5}]});
    for (let i = 0; i < 15; ++i) {
      result = poll();
      if (result.job?.phase === 'settling') break;
    }
    assert.equal(result.job.phase, 'settling', JSON.stringify(result));
    runCycles(3 * 16000000);
    result = poll();
    assert.equal(result.job.error_code, 'WATCHDOG', JSON.stringify(result));
    assert.equal(l2Starts, 1, 'the next pump must not start after watchdog expiry');
    allOff();
    console.log('PASS: 0g skipped, 0.2g minimum, target, delay, baseline, STOP and WATCHDOG during wait');
    process.exit(0);
  }

  // Small movement should not reset readiness.
  scaleRaw = 101000;
  runCycles(1600000); // Allow the sensor to return the changed reading.
  let movement = poll();
  assert.equal(movement.raw, 101000);
  assert.equal(movement.ready, true, JSON.stringify(movement));
  scaleRaw = 103500;
  runCycles(1600000);
  movement = poll();
  assert.equal(movement.ready, false, 'a larger change must still reset readiness');
  scaleRaw = 0;
  runCycles(1600000);
  for (let i = 0; i < 10; ++i) {
    movement = poll();
    if (movement.ready) break;
  }
  assert.equal(movement.raw, 0);
  assert.equal(movement.ready, true, 'cup weight does not block readiness');
  assert.equal(movement.error_code, undefined);
  allowFlow = false;
  const noCupJobId = '55555555555555555555555555555555';
  command({command: 'START', job_id: noCupJobId, items: [{slot: 'P1', target_g: 5}]});
  for (let i = 0; i < 10; ++i) {
    movement = poll();
    if (movement.job?.phase === 'dispensing') break;
  }
  assert.equal(movement.job.phase, 'dispensing', JSON.stringify(movement));
  command({command: 'STOP', job_id: noCupJobId});
  for (let i = 0; i < 15; ++i) {
    movement = poll();
    if (movement.job?.phase === 'stopped') break;
  }
  assert.equal(movement.job.phase, 'stopped', JSON.stringify(movement));
  allOff();
  allowFlow = true;
  scaleRaw = 211000;
  runCycles(1600000);
  movement = poll();
  assert.equal(movement.raw, 211000);
  assert.equal(movement.ready, false);
  assert.equal(movement.error_code, 'OVERWEIGHT');
  scaleRaw = 100000;
  for (let i = 0; i < 10; ++i) {
    movement = poll();
    if (movement.ready && movement.raw === 100000) break;
  }
  assert.equal(movement.ready, true, JSON.stringify(movement));
  assert.equal(movement.raw, 100000);

  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  command({command: 'START', job_id: id,
    items: ['P1', 'P2', 'P3', 'P4', 'L1', 'L2'].map(slot => ({slot, target_g: 2}))});
  let result;
  for (let i = 0; i < 150; ++i) {
    result = poll();
    if (result.job?.tare_g !== undefined) assert.equal(result.job.tare_g, 100);
    if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
  }
  assert.equal(result.job?.phase, 'completed', JSON.stringify(result));
  assert.equal(result.job.tare_g, 100);
  verifyServer(result);
  assert.equal(result.job.items.length, 6);
  assert.ok(result.job.items.every(item => item.done && item.actual_g > 0));
  assert.deepEqual([...seen].sort(), [0, 1, 2, 3, 4, 5], 'all six actuators must run');
  allOff();

  // Once dispensing begins, a sudden drop in cup weight does not stop the job.
  const removedCupId = '44444444444444444444444444444444';
  command({command: 'START', job_id: removedCupId, items: [{slot: 'P2', target_g: 20}]});
  for (let i = 0; i < 15; ++i) {
    result = poll();
    if (result.job?.phase === 'dispensing') break;
  }
  assert.equal(result.job.phase, 'dispensing', JSON.stringify(result));
  allowFlow = false;
  scaleRaw = 0;
  runCycles(1600000);
  for (let i = 0; i < 2; ++i) {
    result = poll();
    assert.equal(result.raw, 0, JSON.stringify(result));
    assert.equal(result.job.phase, 'dispensing', JSON.stringify(result));
    assert.equal(result.safe, false);
    assert.ok(activeOutputs()[1], 'P2 remains active after the weight decreases');
  }
  command({command: 'STOP', job_id: removedCupId});
  for (let i = 0; i < 15; ++i) {
    result = poll();
    if (result.job?.phase === 'stopped') break;
  }
  assert.equal(result.job.phase, 'stopped', JSON.stringify(result));
  verifyServer(result);
  allOff();
  allowFlow = true;
  scaleRaw = 100000;
  for (let i = 0; i < 10; ++i) {
    result = poll();
    if (result.ready && result.raw === 100000) break;
  }
  assert.equal(result.ready, true, JSON.stringify(result));
  assert.equal(result.raw, 100000);

  if (mode === 'levels') {
    adc.channelValues[0] = 0;
    runCycles(500000); // Allow the cached level reading to refresh (20 ms).
    assert.equal(poll().slots.L1.present, false);
    command({command: 'START', job_id: '1'.repeat(32), items: [{slot: 'L1', target_g: 2}]});
    result = poll();
    assert.equal(result.job.error_code, 'MATERIAL');
    allOff();
    adc.channelValues[0] = 0.25;
    runCycles(500000);
    assert.equal(poll().slots.L1.present, true);
    seen.clear();
    command({command: 'START', job_id: '33333333333333333333333333333333',
      items: [{slot: 'P4', target_g: 3}, {slot: 'L1', target_g: 2}, {slot: 'P1', target_g: 2}]});
    for (let i = 0; i < 10; ++i) {
      result = poll();
      if (result.job?.phase === 'dispensing') break;
    }
    assert.equal(result.job.current_slot, 'P4', JSON.stringify(result));
    adc.channelValues[0] = 0;
    for (let i = 0; i < 80; ++i) {
      result = poll();
      if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
    }
    assert.equal(result.job.error_code, 'ITEMS_FAILED', JSON.stringify(result));
    assert.equal(result.job.items[1].error_code, 'MATERIAL');
    assert.equal(result.job.items[1].actual_g, 0);
    assert.equal(result.job.items[2].done, false);
    assert.equal(result.job.items[2].actual_g, null);
    assert.equal(seen.has(0), false, 'the next powder must not start after a material error');
    verifyServer(result);
    allOff();
    adc.channelValues[0] = 0.25;
    runCycles(500000);
    assert.equal(poll().slots.L1.present, true);
  }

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

  // No flow retries the same slot once; a second failure stops the job.
  allowFlow = false;
  seen.clear();
  const noFlowId = 'cccccccccccccccccccccccccccccccc';
  command({command: 'START', job_id: noFlowId,
    items: [{slot: 'P4', target_g: 5}, {slot: 'P1', target_g: 2}]});
  for (let i = 0; i < 80; ++i) {
    result = poll();
    if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
  }
  assert.equal(result.job.phase, 'error', JSON.stringify(result));
  assert.equal(result.job.error_code, 'ITEMS_FAILED', JSON.stringify(result));
  assert.equal(result.job.items[0].actual_g, 0, 'a valid partial reading is recorded even below target');
  assert.equal(result.job.items[0].done, true);
  assert.equal(result.job.items[0].error_code, 'NO_FLOW');
  assert.equal(result.job.items[1].done, false);
  assert.equal(result.job.items[1].actual_g, null);
  verifyServer(result);
  assert.ok(seen.has(3), 'P4 must actuate before no-flow error');
  assert.equal(seen.has(0), false, 'P1 must not actuate after P4 no-flow');
  allOff();

  // A timeout retries the same slot; continued failure must not start the next one.
  allowFlow = true;
  scaleRaw = 100000;
  runCycles(8000000);
  for (let i = 0; i < 5 && !poll().ready; ++i) {}
  seen.clear();
  const partialId = '22222222222222222222222222222222';
  command({command: 'START', job_id: partialId,
    items: [{slot: 'P2', target_g: 30}, {slot: 'P1', target_g: 2}, {slot: 'P3', target_g: 2}]});
  let stoppedFlow = false;
  for (let i = 0; i < 110; ++i) {
    result = poll();
    if (!stoppedFlow && result.job?.phase === 'settling' && result.job.current_slot === 'P2') {
      allowFlow = false;
      stoppedFlow = true;
    }
    if (['completed', 'stopped', 'error'].includes(result.job?.phase)) break;
  }
  assert.equal(result.job.phase, 'error', JSON.stringify(result));
  assert.equal(result.job.error_code, 'ITEMS_FAILED');
  assert.equal(result.job.items[0].error_code, 'NO_FLOW', JSON.stringify(result));
  assert.ok(result.job.items[0].actual_g > 0 && result.job.items[0].actual_g < 30);
  assert.equal(result.job.items[1].done, false);
  assert.equal(result.job.items[2].done, false);
  assert.equal(seen.has(0), false, 'P1 must not run after the retried slot fails');
  assert.equal(seen.has(2), false, 'P3 must not run after the retried slot fails');
  verifyServer(result);
  allOff();
  allowFlow = true;
  scaleRaw = 100000;
  runCycles(8000000);
  for (let i = 0; i < 5 && !poll().ready; ++i) {}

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

  const scaleId = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
  command({command: 'START', job_id: scaleId, items: [{slot: 'P1', target_g: 20}]});
  for (let i = 0; i < 15; ++i) {
    result = poll();
    if (result.job?.phase === 'dispensing') break;
  }
  assert.equal(result.job.phase, 'dispensing', JSON.stringify(result));
  scaleConnected = false;
  if (!kit0176) ports.D.setPin(1, true);
  for (let i = 0; i < 10; ++i) {
    result = poll();
    if (result.job?.phase === 'error') break;
  }
  assert.equal(result.job.error_code, 'SCALE', JSON.stringify(result));
  assert.equal(result.raw, null);
  verifyServer(result);
  allOff();

  const refusedId = 'ffffffffffffffffffffffffffffffff';
  command({command: 'START', job_id: refusedId, items: [{slot: 'P1', target_g: 2}]});
  result = poll();
  assert.equal(result.job.id, refusedId);
  assert.equal(result.job.error_code, 'NOT_READY');
  assert.equal(result.job.tare_g, undefined, 'a new job cannot report the previous cup weight');
  allOff();
  console.log('PASS: Mega machine code: 6-slot completion, STOP, NO_FLOW, WATCHDOG, SCALE, output exclusion, server STATUS validation');
  process.exit(0);
}
assert.equal(status.ready, false);
assert.equal(status.safe, true);
assert.equal(status.error_code, 'CONFIG');
assert.equal(status.raw, scaleConnected ? 100000 : null);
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
if (kit0176 && mode === 'uncalibrated') {
  scaleRaw = -100000;
  runCycles(1600000);
  assert.equal(poll().raw, -100000, 'KIT0176 raw values are signed');
  scaleRaw = 0x7fffff;
  runCycles(1600000);
  assert.equal(poll().raw, null, 'a saturated sample cannot be used for calibration');
  scaleRaw = 100000;
  kit0176Marker = 0;
  runCycles(1600000);
  assert.equal(poll().raw, null, 'a reply without the KIT0176 data marker is invalid');
  kit0176Marker = 0x12;
  runCycles(1600000);
  assert.equal(poll().raw, 100000);
  scaleConnected = false;
  runCycles(1600000);
  assert.equal(poll().raw, null, 'a disconnected KIT0176 cannot leave a fresh reading');
  scaleConnected = true;
  runCycles(1600000);
  assert.equal(poll().raw, 100000, 'the KIT0176 is initialized again after reconnecting');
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
command({command: 'MANUAL_START', job_id: stopId, slot: 'L1', duration_ms: 1000000});
status = poll();
assert.equal(status.manual.phase, 'running');
assert.equal(status.manual.duration_ms, 1000000);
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
command({command: 'MANUAL_START', job_id: badId, slot: 'L2', duration_ms: 1000001});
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
