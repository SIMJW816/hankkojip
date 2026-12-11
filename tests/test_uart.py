import json
import os
import secrets
import sqlite3
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from copy import deepcopy
from pathlib import Path
from unittest.mock import patch

from app import create_app
from uart_device import DEVICE_PHASES, decode_status


class FakeArduino:
    """가상 포트에서 명령을 읽고, 테스트가 지정한 장치 상태를 보고합니다."""

    def __init__(self, boot_delay=0):
        self.lock = threading.Lock()
        self.buffer = bytearray()
        self.boot_delay = boot_delay
        self.online = True
        self.job = None
        self.output_fault = False
        self.present = True
        self.has_level_sensor = True
        self.check_at_center = False
        self.remaining_pct = None
        self.level_raw = None
        self.scale_raw = None
        self.manual = None
        self.supports_manual = False
        self.has_scale = True
        self.max_total_g = 4
        self.extra_slots = {}
        self.start_phase = 'dispensing'
        self.commands = []

    def __enter__(self):
        self.boot_until = time.monotonic() + self.boot_delay
        self.reset_input_buffer()
        return self

    def __exit__(self, *args):
        return False

    def open(self):
        return self

    def reset_input_buffer(self):
        self.buffer.clear()

    @property
    def in_waiting(self):
        return len(self.buffer)

    def read(self, size):
        if not self.buffer:
            time.sleep(0.005)
        size = min(size, 32)
        data = bytes(self.buffer[:size])
        del self.buffer[:size]
        return data

    def write(self, data):
        if time.monotonic() < self.boot_until:
            # 부트로더는 응답하지 않으며 입력이 계속되면 스케치 시작이 늦어집니다.
            self.boot_until = time.monotonic() + self.boot_delay
            return len(data)
        frame = json.loads(data)
        with self.lock:
            command = frame['command']
            if command == 'GET_STATUS' and self.online:
                active = self.job and self.job['phase'] in DEVICE_PHASES
                manual_active = self.manual and self.manual['phase'] == 'running'
                safe = not active and not manual_active and not self.output_fault
                status = dict(v=1, seq=frame['seq'], session=frame['session'], event='STATUS',
                              ready=safe and self.has_scale, safe=safe, job=self.job,
                              max_total_g=self.max_total_g if self.has_scale else None,
                              slots={'P1': dict(min_g=1, max_g=4, present=self.present)} if self.has_scale else {})
                if self.has_scale:
                    status['slots'].update(self.extra_slots)
                if self.level_raw is not None:
                    status['level_raw'] = self.level_raw
                if self.scale_raw is not None:
                    status['raw'] = self.scale_raw
                if self.supports_manual or self.manual is not None:
                    status['manual'] = self.manual
                if self.has_scale and self.check_at_center:
                    status['slots']['P1']['check_at_center'] = True
                if self.has_scale and not self.has_level_sensor:
                    status['slots']['P1']['has_level_sensor'] = False
                if self.has_scale and self.remaining_pct is not None:
                    status['slots']['P1']['remaining_pct'] = self.remaining_pct
                if self.output_fault:
                    status['error_code'] = 'OUTPUT'
                self.buffer.extend(b'{broken\n')
                self.buffer.extend(json.dumps(status).encode() + b'\n')
            elif command == 'START':
                self.commands.append(deepcopy(frame))
                self.job = dict(id=frame['job_id'], phase=self.start_phase,
                                current_slot=frame['items'][0]['slot'],
                                items=[dict(i, actual_g=None, done=False) for i in frame['items']])
            elif command == 'MANUAL_START':
                self.commands.append(deepcopy(frame))
                self.manual = dict(id=frame['job_id'], phase='running', slot=frame['slot'],
                                   duration_ms=frame['duration_ms'])
            elif command == 'STOP':
                self.commands.append(deepcopy(frame))
                if self.job and self.job['id'] == frame['job_id']:
                    self.job.update(phase='stopping')
                if self.manual and self.manual['id'] == frame['job_id']:
                    self.manual.update(phase='stopped')
        return len(data)

    def received(self, command):
        with self.lock:
            return [frame for frame in self.commands if frame['command'] == command]

    def finish(self, phase, grams=None, error=None):
        with self.lock:
            self.job.update(phase=phase, error_code=error)
            self.job['items'][0].update(actual_g=grams, done=phase == 'completed')


class UartTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.database = Path(self.tmp.name) / 'uart.sqlite3'
        self.board = FakeArduino()
        self.headers = {'X-UART-Control-Token': secrets.token_urlsafe(24)}
        env = patch.dict(os.environ, UART_CONTROL_TOKEN=next(iter(self.headers.values())))
        env.start()
        self.addCleanup(env.stop)
        self.connect_app()

    def connect_app(self, ready=True):
        self.app = create_app(self.database, device_mode='uart', uart_open=self.board.open)
        self.link = self.app.extensions['uart_link']
        self.addCleanup(self.link.close)
        self.client = self.app.test_client()
        if ready:
            self.until(lambda: self.client.get('/api/state').json['device']['ready'])

    def until(self, condition):
        deadline = time.monotonic() + 4
        while not condition():
            self.assertLess(time.monotonic(), deadline, 'Arduino 상태 변경을 받지 못했습니다.')
            time.sleep(0.01)

    def recorded_job(self):
        # 화면의 상태 조회 없이 UART 스레드가 제조 이력을 기록하는지 확인합니다.
        with closing(sqlite3.connect(self.database)) as db:
            row = db.execute('SELECT body FROM jobs ORDER BY rowid DESC LIMIT 1').fetchone()
        return json.loads(row[0]) if row else {}

    def recipe(self, grams=2.5):
        slot = self.client.get('/api/state').json['slots'][0]
        return dict(name='실계량 시험', servings=2, mode='CUSTOM',
                    items=[dict(slot='P1', grams=grams, **{k: slot[k] for k in ('name', 'kind', 'revision')})])

    def start(self, key='one', grams=2.5, **changes):
        payload = dict(approved=True, device_mode='uart', request_key=key, recipe=self.recipe(grams))
        headers = changes.pop('headers', {})
        payload.update(changes)
        return self.client.post('/api/jobs', json=payload, headers=headers)

    def start_dispensing(self):
        response = self.start()
        self.assertEqual(response.status_code, 201, response.json)
        self.until(lambda: self.recorded_job().get('status') == 'running')
        return response.json['id']

    def prepare_timed_mega(self):
        with self.board.lock:
            self.board.supports_manual = True
            self.board.has_scale = False
        self.until(lambda: self.client.get('/api/state').json['device']['timed_ready'])

    def start_timed(self, key='timed', **changes):
        payload = dict(approved=True, request_key=key, slot='L1', revision=1, duration_ms=1000)
        headers = changes.pop('headers', self.headers)
        payload.update(changes)
        return self.client.post('/api/jobs/timed', json=payload, headers=headers)

    def timed_status(self):
        job = self.client.get('/api/state').json['device']['timed_job']
        return job['status'] if job else None

    def test_web_timed_pump_with_no_scale_requires_approval_and_deduplicates(self):
        self.assertEqual(self.start_timed().status_code, 503)  # 펌웨어 지원 확인
        self.prepare_timed_mega()
        self.assertEqual(self.start_timed(headers={}).status_code, 403)
        self.assertEqual(self.start_timed(approved=False).status_code, 400)
        self.assertEqual(self.start_timed(duration_ms=True).status_code, 400)
        self.assertEqual(self.start_timed(duration_ms=1000001).status_code, 400)
        self.assertEqual(self.start_timed(slot='L3').status_code, 400)
        self.assertEqual(self.start_timed(revision=2).status_code, 409)
        self.assertFalse(self.client.get('/api/state').json['device']['ready'])

        with ThreadPoolExecutor(max_workers=2) as pool:
            responses = list(pool.map(self.start_timed, ('timed', 'other')))
        self.assertEqual(sorted(response.status_code for response in responses), [201, 409])
        accepted = next(i for i, response in enumerate(responses) if response.status_code == 201)
        key = ('timed', 'other')[accepted]
        job = responses[accepted].json
        self.until(lambda: self.timed_status() == 'running')
        self.assertEqual(self.start_timed(key).json['id'], job['id'])
        self.assertEqual(self.start_timed(key, duration_ms=2000).status_code, 409)
        self.assertEqual(self.start('weight').status_code, 409)
        commands = self.board.received('MANUAL_START')
        self.assertEqual([(cmd['slot'], cmd['duration_ms']) for cmd in commands], [('L1', 1000)])
        self.assertEqual(self.board.received('START'), [])
        self.assertEqual(self.board.received('STOP'), [])
        with self.board.lock:
            self.board.manual['phase'] = 'completed'
        self.until(lambda: self.timed_status() == 'completed')
        self.assertEqual(self.client.get('/api/state').json['jobs'], [])

    def test_maximum_manual_duration_is_forwarded_and_can_be_stopped(self):
        self.prepare_timed_mega()
        response = self.start_timed(duration_ms=1000000)
        self.assertEqual(response.status_code, 201)
        self.until(lambda: self.timed_status() == 'running')
        self.assertEqual(self.board.received('MANUAL_START')[0]['duration_ms'], 1000000)
        self.client.post(f"/api/jobs/{response.json['id']}/stop", headers=self.headers)
        self.until(lambda: self.timed_status() == 'stopped')

    def test_web_timed_stop_and_link_recovery_never_replay_start(self):
        self.prepare_timed_mega()
        job_id = self.start_timed().json['id']
        self.until(lambda: self.timed_status() == 'running')
        stop_path = f'/api/jobs/{job_id}/stop'
        self.assertEqual(self.client.post(stop_path).status_code, 403)
        with self.board.lock:
            self.board.online = False
        self.until(lambda: self.timed_status() == 'unconfirmed')
        self.assertEqual(self.start_timed('other').status_code, 409)
        self.assertEqual(self.client.post(stop_path, headers=self.headers).json['status'], 'unconfirmed')
        with self.board.lock:
            self.board.online = True
        self.until(lambda: self.timed_status() == 'error')
        self.assertEqual(self.recorded_job()['error_code'], 'LINK_LOST')
        self.assertTrue(self.recorded_job()['stop_confirmed'])
        self.assertEqual(len(self.board.received('MANUAL_START')), 1)
        self.assertEqual(self.board.received('STOP')[0]['job_id'], job_id)

    def test_web_timed_stop_waits_for_board_confirmation(self):
        self.prepare_timed_mega()
        job_id = self.start_timed(slot='P1').json['id']
        self.until(lambda: self.timed_status() == 'running')
        result = self.client.post(f'/api/jobs/{job_id}/stop', headers=self.headers).json
        self.assertEqual(result['status'], 'stopping')
        self.assertIsNone(result['stop_confirmed'])
        self.until(lambda: self.timed_status() == 'stopped')
        self.assertTrue(self.recorded_job()['stop_confirmed'])

    def test_powder_blend_starts_immediately_and_waits_for_each_visual_check(self):
        self.prepare_timed_mega()
        plan = [dict(slot='P2', revision=1), dict(slot='P1', revision=1)]
        self.assertEqual(self.start_timed(powder_slots=[dict(slot='L1', revision=1)]).status_code, 400)
        self.assertEqual(self.start_timed(powder_slots=[plan[0], plan[0]]).status_code, 400)
        self.assertEqual(self.start_timed(powder_slots=[plan[0], dict(slot='P1', revision=2)]).status_code, 409)
        response = self.start_timed(powder_slots=plan)
        self.assertEqual(response.status_code, 201)
        job_id = response.json['id']
        path = f'/api/jobs/{job_id}/powder-step'
        self.until(lambda: self.timed_status() == 'running')
        self.assertEqual([cmd['slot'] for cmd in self.board.received('MANUAL_START')], ['P2'])
        self.assertEqual(self.client.post(path, json=dict(action='finish', index=0)).status_code, 403)
        self.assertEqual(self.client.post(path, json=dict(action='next', index=0), headers=self.headers).status_code, 409)
        self.assertEqual(self.client.post(path, json=dict(action='finish', index=0), headers=self.headers).status_code, 200)
        self.until(lambda: self.timed_status() == 'awaiting_next')
        self.assertTrue(self.recorded_job()['stop_confirmed'])
        self.assertEqual(self.start_timed('separate').status_code, 409)
        self.assertEqual(len(self.board.received('MANUAL_START')), 1)
        self.assertEqual(self.client.post(path, json=dict(action='next', index=0), headers=self.headers).status_code, 200)
        self.until(lambda: len(self.board.received('MANUAL_START')) == 2)
        self.until(lambda: self.timed_status() == 'running')
        first, second = self.board.received('MANUAL_START')
        self.assertEqual(second['slot'], 'P1')
        self.assertNotEqual(second['job_id'], first['job_id'])
        self.assertEqual(self.start_timed(powder_slots=plan).json['id'], job_id)
        self.assertEqual(self.client.post(path, json=dict(action='next', index=0), headers=self.headers).status_code, 409)
        self.assertEqual(self.client.post(path, json=dict(action='finish', index=1), headers=self.headers).status_code, 200)
        self.until(lambda: self.timed_status() == 'completed')
        self.assertEqual(len(self.board.received('MANUAL_START')), 2)
        self.assertEqual(self.board.received('START'), [])

    def test_visual_blend_runs_pump_after_powder_output_stops(self):
        self.prepare_timed_mega()
        plan = [dict(slot='P1', revision=1), dict(slot='L2', revision=1)]
        response = self.start_timed(visual_slots=plan)
        self.assertEqual(response.status_code, 201)
        path = f"/api/jobs/{response.json['id']}/visual-step"
        self.until(lambda: self.timed_status() == 'running')
        self.assertEqual(self.client.post(path, json=dict(action='next', index=0), headers=self.headers).status_code, 409)
        with self.board.lock:
            self.board.manual['phase'] = 'completed'
        self.until(lambda: self.timed_status() == 'awaiting_next')
        self.assertEqual(self.client.post(path, json=dict(action='next', index=0), headers=self.headers).status_code, 200)
        self.until(lambda: self.timed_status() == 'running')
        self.assertEqual([frame['slot'] for frame in self.board.received('MANUAL_START')], ['P1', 'L2'])
        self.assertEqual(self.client.post(path, json=dict(action='finish', index=1), headers=self.headers).status_code, 200)
        self.until(lambda: self.timed_status() == 'completed')
        self.assertTrue(self.recorded_job()['stop_confirmed'])

    def test_restart_clears_a_waiting_legacy_blend(self):
        self.prepare_timed_mega()
        plan = [dict(slot='P1', revision=1), dict(slot='P2', revision=1)]
        self.assertEqual(self.start_timed(visual_slots=plan).status_code, 201)
        self.until(lambda: self.timed_status() == 'running')
        with self.board.lock:
            self.board.manual['phase'] = 'completed'
        self.until(lambda: self.timed_status() == 'awaiting_next')
        self.link.close()
        self.connect_app(ready=False)
        self.until(lambda: self.timed_status() == 'stopped')
        self.assertTrue(self.recorded_job()['stop_confirmed'])
        self.assertEqual(len(self.board.received('MANUAL_START')), 1)

    def test_ai_can_plan_enabled_powders_and_liquids_without_a_scale(self):
        self.prepare_timed_mega()
        result = dict(ready=True, name='분말 배합', message='배합을 제안합니다.', missing=[], foods=[], servings=2,
                      items=[dict(slot='P1', grams=2), dict(slot='L1', grams=3)])
        with patch('app.generate_chat', return_value=result) as generate:
            response = self.client.post('/api/ai/chat', json=dict(message='분말 배합해줘'))
        self.assertEqual(response.status_code, 200)
        snapshot = generate.call_args.args[-1]
        self.assertEqual([slot['id'] for slot in snapshot if slot['available']], ['P1', 'P2', 'P3', 'P4', 'L1', 'L2'])
        self.assertEqual([item['slot'] for item in response.json['recipe']['items']], ['P1', 'L1'])
        self.assertEqual(self.board.received('MANUAL_START'), [])

    def test_start_requires_approval_mode_and_live_device_limits(self):
        self.assertEqual(self.start(approved=False).status_code, 400)
        self.assertEqual(self.start(device_mode='demo').status_code, 409)
        self.assertEqual(self.start(grams=5).status_code, 400)
        with self.board.lock:
            self.board.present = False
        self.until(lambda: self.client.get('/api/state').json['slots'][0]['material_present'] is False)
        self.assertEqual(self.start().status_code, 400)
        with self.board.lock:
            self.board.online = False
        self.until(lambda: not self.client.get('/api/state').json['device']['connected'])
        self.assertEqual(self.start().status_code, 503)
        self.assertEqual(self.board.received('START'), [])

    def test_uart_start_edit_and_stop_without_a_control_token(self):
        self.link.close()
        with patch.dict(os.environ, UART_CONTROL_TOKEN=''):
            self.connect_app()
        updated = self.client.put('/api/slots/P1', json=dict(name='다른 재료', available=True),
                                  headers={'Origin': 'http://localhost'})
        self.assertEqual(updated.status_code, 200)
        job_id = self.start_dispensing()
        self.assertEqual(self.recorded_job()['items'][0]['name'], '다른 재료')
        path = f'/api/jobs/{job_id}/stop'
        self.assertEqual(self.client.post(path, headers={'Origin': 'https://other.invalid'}).status_code, 403)
        self.assertEqual(self.client.post(path).json['status'], 'stopping')
        self.until(lambda: bool(self.board.received('STOP')))

    def test_uncalibrated_scale_exposes_raw_but_blocks_manufacturing(self):
        with self.board.lock:
            self.board.has_scale = False
            self.board.scale_raw = -123456
        self.until(lambda: self.client.get('/api/state').json['device']['scale_raw'] == -123456)
        state = self.client.get('/api/state').json
        self.assertTrue(state['device']['connected'])
        self.assertFalse(state['device']['ready'])
        self.assertIsNone(state['slots'][0]['material_present'])
        self.assertEqual(state['slots'][0]['available'], 1)
        self.assertEqual(self.start().status_code, 503)
        self.assertEqual(self.board.received('START'), [])

    def test_shared_tof_rechecks_instead_of_trusting_the_last_reading(self):
        with self.board.lock:
            self.board.present = None
            self.board.remaining_pct = 62
            self.board.check_at_center = True
            self.board.start_phase = 'positioning'
        self.until(lambda: self.client.get('/api/state').json['slots'][0]['check_at_center'])
        slot = self.client.get('/api/state').json['slots'][0]
        self.assertIsNone(slot['material_present'])
        self.assertEqual(slot['remaining_pct'], 62)
        self.assertEqual(slot['available'], 1)
        self.start_dispensing()
        self.assertEqual(self.recorded_job()['phase'], 'positioning')
        with self.board.lock:
            self.board.job['phase'] = 'checking'
        self.until(lambda: self.recorded_job()['phase'] == 'checking')
        self.board.finish('error', error='MATERIAL_SENSOR')
        self.until(lambda: self.recorded_job().get('status') == 'error')
        self.assertEqual(self.recorded_job()['error_code'], 'MATERIAL_SENSOR')
        self.assertIsNone(self.recorded_job()['items'][0]['actual'])
        self.assertEqual(len(self.board.received('START')), 1)

    def test_unknown_sensor_blocks_a_slot_without_a_center_check(self):
        with self.board.lock:
            self.board.present = None
        self.until(lambda: self.client.get('/api/state').json['slots'][0]['material_present'] is None)
        self.assertEqual(self.client.get('/api/state').json['slots'][0]['available'], 0)
        self.assertEqual(self.start().status_code, 400)
        self.assertEqual(self.board.received('START'), [])

    def test_ai_chat_rejects_previous_recipe_when_sensor_reports_shortage(self):
        recipe = self.recipe()
        with self.board.lock:
            self.board.present = False
        self.until(lambda: self.client.get('/api/state').json['slots'][0]['material_present'] is False)
        with patch('app.generate_chat') as generate:
            response = self.client.post('/api/ai/chat', json=dict(message='덜 짜게 해줘', current_recipe=recipe))
            self.assertEqual(response.status_code, 409)
            generate.assert_not_called()

    def test_powder_without_level_sensor_can_start_and_report_no_flow(self):
        with self.board.lock:
            self.board.present = None
            self.board.has_level_sensor = False
        self.until(lambda: self.client.get('/api/state').json['slots'][0]['has_level_sensor'] is False)
        slot = self.client.get('/api/state').json['slots'][0]
        self.assertEqual(slot['available'], 1)
        self.assertIsNone(slot['material_present'])
        self.assertIsNone(slot['remaining_pct'])
        self.start_dispensing()
        self.board.finish('error', error='NO_FLOW')
        self.until(lambda: self.recorded_job().get('status') == 'error')
        self.assertEqual(self.recorded_job()['error_code'], 'NO_FLOW')
        self.assertIsNone(self.recorded_job()['items'][0]['actual'])
        self.assertEqual(len(self.board.received('START')), 1)

    def test_status_rejects_invalid_remaining_percentage_and_liquid_center_check(self):
        status = dict(ready=True, safe=True, max_total_g=4, job=None,
                      slots={'P1': dict(min_g=1, max_g=4, present=True, remaining_pct=101)})
        with self.assertRaises(ValueError):
            decode_status(status)
        status['slots'] = {'L1': dict(min_g=1, max_g=4, present=None, check_at_center=True)}
        with self.assertRaises(ValueError):
            decode_status(status)

    def test_liquid_can_explicitly_report_no_calibrated_level_sensor(self):
        status = dict(ready=True, safe=True, max_total_g=4, job=None,
                      slots={'L1': dict(min_g=1, max_g=4, present=None, has_level_sensor=False)})
        self.assertFalse(decode_status(status)['slots']['L1']['has_level_sensor'])
        status['slots']['L1']['present'] = True
        with self.assertRaises(ValueError):
            decode_status(status)

    def test_rejects_invalid_scale_raw(self):
        status = dict(ready=False, safe=True, slots={}, raw=-0x800000)
        with self.assertRaises(ValueError):
            decode_status(status)

    def test_level_raw_is_exposed_and_foreign_manual_is_stopped(self):
        with self.board.lock:
            self.board.level_raw = [5, 230]
        self.until(lambda: self.client.get('/api/state').json['device']['level_raw'] == [5, 230])
        rows = {item['id']: item for item in self.client.get('/api/state').json['slots']}
        self.assertEqual(rows['L1']['sensor_raw'], 5)
        self.assertEqual(rows['L2']['sensor_raw'], 230)
        manual_id = 'a' * 32
        with self.board.lock:
            self.board.manual = dict(id=manual_id, phase='running', slot='L1', duration_ms=1000)
        self.until(lambda: any(item['job_id'] == manual_id for item in self.board.received('STOP')))

    def test_rejects_malformed_level_and_manual_status(self):
        status = dict(ready=False, safe=True, max_total_g=None, job=None, slots={}, level_raw=[5, 1024])
        with self.assertRaises(ValueError):
            decode_status(status)
        status['level_raw'] = [5, 230]
        status['manual'] = dict(id='a' * 32, phase='running', slot='L1', duration_ms=1000)
        with self.assertRaises(ValueError):  # running cannot claim the outputs are safe
            decode_status(status)

    def test_parallel_start_is_unique_and_uart_actual_is_saved(self):
        recipe = self.recipe()

        def submit(key):
            with self.app.test_client() as client:
                return client.post('/api/jobs',
                                   json=dict(approved=True, device_mode='uart', request_key=key, recipe=recipe))

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(submit, ('one', 'two')))
        self.assertEqual(sorted(r.status_code for r in results), [201, 409])
        winner = next(r for r in results if r.status_code == 201).json
        self.assertFalse(winner['demo'])
        self.assertIsNone(winner['items'][0]['actual'])
        self.until(lambda: len(self.board.received('START')) == 1)
        command = self.board.received('START')[0]
        self.assertEqual(command['job_id'], winner['id'])
        self.assertEqual(command['items'], [{'slot': 'P1', 'target_g': 2.5}])
        self.assertGreater(command['ack'], 0)
        with self.board.lock:
            self.board.job['tare_g'] = 28.65
        self.until(lambda: self.recorded_job().get('tare_g') == 28.65)
        self.assertEqual(self.client.get('/api/state').json['jobs'][0]['tare_g'], 28.65)
        with self.board.lock:
            self.board.job['tare_g'] = 28.8
        self.board.finish('completed', 2.46)
        self.until(lambda: self.recorded_job()['status'] == 'completed')
        saved = self.recorded_job()
        self.assertEqual(saved['items'][0]['actual'], 2.46)
        self.assertEqual(saved['items'][0]['grams'], 2.5)
        self.assertEqual(saved['tare_g'], 28.65)
        self.assertEqual(saved['progress'], 100)
        self.assertEqual(self.start(key='one' if results[0].status_code == 201 else 'two').json['id'], winner['id'])
        self.assertEqual(len(self.board.received('START')), 1)

    def test_uart_start_and_saved_results_follow_dispensing_order(self):
        with self.board.lock:
            self.board.max_total_g = 20
            self.board.extra_slots.update({
                'P2': dict(min_g=1, max_g=4, present=True),
                'L1': dict(min_g=0.1, max_g=4, present=True),
                'L2': dict(min_g=0.1, max_g=4, present=True),
            })
        self.until(lambda: all(s['material_present'] is True for s in self.client.get('/api/state').json['slots']
                               if s['id'] in ('P2', 'L1', 'L2')))
        slots = {s['id']: s for s in self.client.get('/api/state').json['slots']}
        requested = [('L2', 0.5), ('P1', 3), ('L1', 0.5), ('P2', 1)]
        expected = [('P2', 1), ('P1', 3), ('L2', 0.5), ('L1', 0.5)]
        for index, mode in enumerate(('CUSTOM', 'AI')):
            with self.subTest(mode=mode):
                recipe = dict(name='실계량 순서', servings=1, mode=mode, items=[
                    dict(slot=slot, grams=weight, **{k: slots[slot][k] for k in ('name', 'kind', 'revision')})
                    for slot, weight in requested])
                response = self.start(key=mode, recipe=recipe)
                self.assertEqual(response.status_code, 201, response.json)
                self.assertEqual([(i['slot'], i['grams']) for i in response.json['items']], expected)
                self.until(lambda: len(self.board.received('START')) == index + 1)
                command = self.board.received('START')[index]
                self.assertEqual([(i['slot'], i['target_g']) for i in command['items']], expected)
                with self.board.lock:
                    for item in self.board.job['items']:
                        item.update(actual_g=item['target_g'], done=True)
                    self.board.job.update(phase='completed', current_slot=None)
                self.until(lambda: self.recorded_job().get('id') == response.json['id']
                           and self.recorded_job().get('status') == 'completed')
                self.assertEqual([(i['slot'], i['actual']) for i in self.recorded_job()['items']], expected)

    def test_uart_start_omits_zero_and_sends_adjusted_point_two_gram_targets(self):
        with self.board.lock:
            self.board.extra_slots.update({
                'P2': dict(min_g=0.2, max_g=4, present=True),
                'L1': dict(min_g=0.2, max_g=4, present=True),
            })
        self.until(lambda: all(s['material_present'] is True for s in self.client.get('/api/state').json['slots']
                               if s['id'] in ('P2', 'L1')))
        slots = {s['id']: s for s in self.client.get('/api/state').json['slots']}
        requested = [('P1', 0), ('L1', 0.19), ('P2', 0.01)]
        recipe = dict(name='소량 실계량', servings=1, mode='CUSTOM', items=[
            dict(slot=slot, grams=grams, **{k: slots[slot][k] for k in ('name', 'kind', 'revision')})
            for slot, grams in requested])
        response = self.start(recipe=recipe)
        self.assertEqual(response.status_code, 201, response.json)
        self.until(lambda: len(self.board.received('START')) == 1)
        self.assertEqual(self.board.received('START')[0]['items'],
                         [{'slot': 'P2', 'target_g': 0.2}, {'slot': 'L1', 'target_g': 0.2}])

    def test_stop_preserves_partial_result_and_waits_for_board(self):
        job_id = self.start_dispensing()
        path = '/api/jobs/' + job_id
        stopped = self.client.post(path + '/stop').json
        self.assertEqual(stopped['status'], 'stopping')
        self.assertIsNone(stopped['stop_confirmed'])
        self.assertEqual(self.client.delete(path).status_code, 409)
        self.assertEqual(self.client.post(path + '/recipe').status_code, 409)
        self.until(lambda: len(self.board.received('STOP')) == 1)
        self.board.finish('stopped', 0.63)
        self.until(lambda: self.recorded_job()['status'] == 'stopped')
        self.assertEqual(self.recorded_job()['items'][0]['actual'], 0.63)
        self.assertTrue(self.recorded_job()['stop_confirmed'])
        self.assertEqual(self.client.post(path + '/recipe').json['items'][0]['grams'], 2.5)

    def test_live_cumulative_tracks_current_weight_and_error_records_partial_measurement(self):
        self.start_dispensing()
        with self.board.lock:
            self.board.job['live_g'] = 1.2
        self.until(lambda: self.recorded_job().get('cumulative_g', 0) >= 1.2)
        with self.board.lock:
            self.board.job['live_g'] = 0.8
        self.until(lambda: self.recorded_job().get('cumulative_g') == 0.8)
        self.board.finish('error', 0.63, 'NO_FLOW')
        self.until(lambda: self.recorded_job()['status'] == 'error')
        saved = self.recorded_job()
        self.assertEqual(saved['items'][0]['actual'], 0.63)
        self.assertFalse(saved['items'][0]['done'])
        self.assertEqual(saved['cumulative_g'], 0.63)

    def test_failed_item_preserves_unstarted_items(self):
        with self.board.lock:
            self.board.extra_slots['P2'] = dict(min_g=1, max_g=4, present=True)
        self.until(lambda: next(s for s in self.client.get('/api/state').json['slots']
                                if s['id'] == 'P2')['material_present'] is True)
        recipe = self.recipe(grams=1)
        slot = next(s for s in self.client.get('/api/state').json['slots'] if s['id'] == 'P2')
        recipe['items'].append(dict(slot='P2', grams=2, **{k: slot[k] for k in ('name', 'kind', 'revision')}))
        self.assertEqual(self.start(recipe=recipe).status_code, 201)
        self.until(lambda: self.recorded_job().get('status') == 'running')
        with self.board.lock:
            self.board.job['items'][0].update(actual_g=0.35, done=True, error_code='NO_FLOW')
            self.board.job.update(phase='error', error_code='ITEMS_FAILED', current_slot=None, live_g=None)
        self.until(lambda: self.recorded_job()['status'] == 'error')
        saved = self.recorded_job()
        self.assertEqual(saved['items'][0]['actual'], 0.35)
        self.assertEqual(saved['items'][0]['error_code'], 'NO_FLOW')
        self.assertFalse(saved['items'][1]['done'])
        self.assertIsNone(saved['items'][1]['actual'])

    def test_legacy_board_failed_item_is_saved_while_next_ingredient_continues(self):
        with self.board.lock:
            self.board.extra_slots['P2'] = dict(min_g=1, max_g=4, present=True)
        self.until(lambda: next(s for s in self.client.get('/api/state').json['slots']
                                if s['id'] == 'P2')['material_present'] is True)
        recipe = self.recipe(grams=1)
        slot = next(s for s in self.client.get('/api/state').json['slots'] if s['id'] == 'P2')
        recipe['items'].append(dict(slot='P2', grams=2, **{k: slot[k] for k in ('name', 'kind', 'revision')}))
        self.assertEqual(self.start(recipe=recipe).status_code, 201)
        self.until(lambda: self.recorded_job().get('status') == 'running')
        with self.board.lock:
            self.board.job['items'][0].update(actual_g=0.35, done=True, error_code='NO_FLOW')
            self.board.job.update(current_slot='P2', live_g=0.4)
        self.until(lambda: self.recorded_job()['items'][0].get('error_code') == 'NO_FLOW')
        running = self.recorded_job()
        self.assertEqual(running['status'], 'running')
        self.assertEqual(running['items'][0]['actual'], 0.35)
        self.assertTrue(running['items'][0]['error'])
        self.assertEqual(running['current_slot'], 'P2')
        with self.board.lock:
            self.board.job['items'][1].update(actual_g=2.0, done=True)
            self.board.job.update(phase='error', error_code='ITEMS_FAILED', current_slot=None, live_g=None)
        self.until(lambda: self.recorded_job()['status'] == 'error')
        saved = self.recorded_job()
        self.assertEqual(saved['error_code'], 'ITEMS_FAILED')
        self.assertEqual([i['actual'] for i in saved['items']], [0.35, 2.0])
        self.assertTrue(all(i['done'] for i in saved['items']))

    def test_link_failure_blocks_new_start_and_recovers_without_replay(self):
        job_id = self.start_dispensing()
        with self.board.lock:
            self.board.online = False
        self.until(lambda: self.recorded_job()['status'] == 'unconfirmed')
        self.assertFalse(self.recorded_job()['stop_confirmed'])
        self.assertEqual(self.start('other').status_code, 409)
        self.assertEqual(self.start().json['id'], job_id)

        with self.board.lock:
            self.board.online = True
        self.until(lambda: len(self.board.received('STOP')) == 1)
        self.board.finish('error', error='WATCHDOG')
        self.until(lambda: self.recorded_job()['status'] == 'error')
        self.assertTrue(self.recorded_job()['stop_confirmed'])
        self.assertIsNone(self.recorded_job()['items'][0]['actual'])
        self.assertEqual(len(self.board.received('START')), 1)

    def test_usb_serial_waits_for_mega_boot_before_polling(self):
        self.link.close()
        board = FakeArduino(boot_delay=1)
        board.level_raw = [120, 480]
        with (patch.dict(os.environ, UART_PORT='/dev/ttyACM0'),
              patch('serial.Serial', return_value=board) as serial_open):
            app = create_app(self.database, device_mode='uart')
            try:
                client = app.test_client()
                self.until(lambda: client.get('/api/state').json['device']['connected'])
                self.assertEqual(client.get('/api/state').json['device']['level_raw'], [120, 480])
                self.assertEqual(serial_open.call_count, 1)
            finally:
                app.extensions['uart_link'].close()

    def test_server_restart_does_not_resume_a_manufacturing_job(self):
        job_id = self.start_dispensing()
        self.link.close()
        self.connect_app(ready=False)
        self.until(lambda: len(self.board.received('STOP')) == 1)
        self.assertEqual(self.board.received('STOP')[0]['job_id'], job_id)
        self.board.finish('error', error='SESSION_CHANGED')
        self.until(lambda: self.recorded_job()['status'] == 'error')
        self.assertEqual(len(self.board.received('START')), 1)

    def test_output_fault_keeps_stop_unconfirmed(self):
        self.start_dispensing()
        with self.board.lock:
            self.board.output_fault = True
            self.board.job.update(phase='error', error_code='OUTPUT')
        self.until(lambda: self.recorded_job()['status'] == 'unconfirmed')
        self.assertEqual(self.recorded_job()['error_code'], 'OUTPUT')
        self.assertFalse(self.recorded_job()['stop_confirmed'])
        self.assertEqual(self.start('other').status_code, 409)
