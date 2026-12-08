"""Render the shipped price cards with deterministic status payloads and clock."""
from datetime import datetime, timedelta
import unittest

import yaml

from ha_template_env import render_template
from test_dashboard import PLAN, ROOT, STATUS, fixture as plan_fixture, iso


NOW = datetime.fromisoformat('2026-11-07T22:59:50+00:00')
HOUSE_COMPARISON = 'Hausakku · Vergleichsregel'
UNAVAILABLE = 'Strompreise nicht verfügbar oder veraltet.'
TODAY_EMPTY = 'Heute keine bevorstehenden Preisintervalle.'
TOMORROW_EMPTY = 'Für morgen sind noch keine Preisintervalle veröffentlicht.'


def fixture(now=NOW):
    return dict(schema_version=1, observed_at=now.isoformat(), price_age_s=2,
                availability='offline', plan_status='PLAN_INVALID',
                price_horizon=dict(start='2026-11-07T23:00:00Z', interval_minutes=15,
                                   prices=[-0.07, 0, 0.85], valid_until='2026-11-07T23:05:00Z'))


def joined_fixture(now=NOW):
    attrs, states = plan_fixture(now)
    attrs[STATUS].update(plan_id=attrs[PLAN]['plan_id'], price_horizon=fixture(now)['price_horizon'])
    attrs[PLAN]['deadline'] = '2026-11-07T23:45:00Z'
    return attrs, states


def house_fixture(now=NOW):
    status = fixture(now)
    status.update(reason='SESSION_LEDGER_INVALID', ev_max_price_eur_per_kwh=0.3,
                  house_battery_preview=dict(state='PLANNED', battery_soc=52.5, baseline_min_soc=20,
                                             target_min_soc=80, max_price_eur_per_kwh=0.18,
                                             start='2026-11-07T23:00:00Z', end='2026-11-07T23:30:00Z',
                                             valid_until=iso(now + timedelta(seconds=10))))
    return status


def dess_fixture(now=NOW):
    return dict(state='ACTIVE', observed_at=iso(now - timedelta(seconds=5)), target_soc=57,
                coverage_end='2026-11-07T23:35:00Z', slots=[
                    dict(start='2026-11-07T23:00:00Z', end='2026-11-07T23:30:00Z',
                         target_soc=62, trend='CHARGE'),
                    dict(start='2026-11-07T23:30:00Z', end='2026-11-07T23:45:00Z',
                         target_soc=62, trend='HOLD'),
                ])


class FuturePricesTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        dashboard = yaml.safe_load((ROOT / 'ess-shadow-dashboard.yaml').read_text())
        cls.view = next((view for view in dashboard['views'] if view['path'] == 'ess-shadow-preise'), {})
        cls.cards = {card['title']: card for section in cls.view.get('sections', [])
                     for card in section['cards'] if card['type'] == 'markdown'}

    def render(self, title, status, *, now=NOW, state=None):
        self.assertIn(title, self.cards)
        return render_template(self.cards[title]['content'], attributes={STATUS: status},
                               states={STATUS: status['observed_at'] if state is None else state},
                               now=now).strip()

    def render_joined(self, title, attrs, states, now=NOW):
        self.assertIn(title, self.cards)
        return render_template(self.cards[title]['content'], attributes=attrs, states=states,
                               now=now).strip()

    def test_native_price_view_subscribes_to_price_and_plan(self):
        self.assertEqual(self.view.get('title'), 'Preise & Ladeplan')
        self.assertEqual(self.view.get('type'), 'sections')
        self.assertEqual(set(self.cards), {'Tesla & Wallbox', 'Hausakku & Tarif', 'Planstatus', HOUSE_COMPARISON,
                                         'Tesla-Fallback', 'Wallbox-Test', 'Heute', 'Morgen'})
        self.assertEqual(self.cards[HOUSE_COMPARISON]['entity_id'], [STATUS])
        self.assertEqual(self.cards['Tesla-Fallback']['entity_id'], [STATUS])
        self.assertEqual(self.cards['Wallbox-Test']['entity_id'], [STATUS])
        for title in ('Planstatus', 'Heute', 'Morgen'):
            self.assertEqual(self.cards[title]['entity_id'], [STATUS, PLAN])
        car, energy, summary, house, fallback, today, tomorrow, editors = self.view['sections']
        for group, title in ((car, 'Tesla & Wallbox'), (energy, 'Hausakku & Tarif')):
            self.assertEqual(group['cards'][0]['title'], title)
            self.assertEqual(self.cards[title]['entity_id'], [STATUS])
        self.assertEqual(editors['cards'][0]['title'], 'Ladepreisgrenzen')
        self.assertEqual({row['entity'] for row in editors['cards'][1]['entities']}, {
            'switch.ess_shadow_ev_fallback_enabled', 'number.ess_shadow_ev_fallback_hours',
            'number.ess_shadow_ev_fallback_target_soc', 'number.ess_shadow_ev_fallback_usable_capacity_kwh',
        })
        self.assertEqual([card['title'] for card in fallback['cards'] if card['type'] == 'markdown'],
                         ['Tesla-Fallback', 'Wallbox-Test'])
        self.assertEqual([section['cards'][0]['title'] for section in (summary, house, today, tomorrow)],
                         ['Planstatus', HOUSE_COMPARISON, 'Heute', 'Morgen'])
        self.assertTrue(all(section.get('column_span', 1) == 1 for section in (summary, house)))
        self.assertTrue(all(section.get('column_span') == 2 for section in (today, tomorrow)))

    def test_quick_overview_shows_actual_values_and_independently_aged_dess(self):
        attrs, states = joined_fixture()
        attrs[STATUS].update(dynamic_ess=dess_fixture(), ev_fallback_preview={
            'state': 'DISABLED', 'last_soc_report': {'soc': 61, 'observed_at': iso(NOW - timedelta(minutes=4))},
        })
        car = self.render_joined('Tesla & Wallbox', attrs, states)
        for text in ('Tesla-Ladestand: 61 %', '23:55:50', 'Wallbox', 'lädt', '6.90 kW'):
            self.assertIn(text, car)
        energy = self.render_joined('Hausakku & Tarif', attrs, states)
        for text in ('Hausakku', '52 %', 'Mindest-SoC', '20 %', '12.00 ct/kWh', 'Dynamic ESS', '57 %'):
            self.assertIn(text, energy)
        attrs[STATUS]['dynamic_ess']['observed_at'] = iso(NOW - timedelta(seconds=121))
        energy = self.render_joined('Hausakku & Tarif', attrs, states)
        self.assertIn('Dynamic ESS nicht verfügbar', energy)
        self.assertNotIn('57 %', energy)

    def test_quick_overview_distinguishes_live_grid_and_battery_power_directions(self):
        attrs, states = joined_fixture()
        reading = dict(observed_at=iso(NOW - timedelta(seconds=3)), grid_kw=4.2, battery_kw=-1.25)
        attrs[STATUS]['power_now'] = reading
        output = self.render_joined('Hausakku & Tarif', attrs, states)
        self.assertIn('**Netzbezug jetzt** · 4.20 kW', output)
        self.assertIn('**Hausakku entlädt** · 1.25 kW', output)
        reading.update(grid_kw=-2, battery_kw=0.62)
        output = self.render_joined('Hausakku & Tarif', attrs, states)
        self.assertIn('**Netzeinspeisung jetzt** · 2.00 kW', output)
        self.assertIn('**Hausakku lädt** · 0.62 kW', output)
        reading['observed_at'] = iso(NOW - timedelta(seconds=31))
        output = self.render_joined('Hausakku & Tarif', attrs, states)
        self.assertNotIn('2.00 kW', output)
        self.assertNotIn('0.62 kW', output)

    def test_dess_timeline_aligns_with_prices_and_clips_to_coverage(self):
        status = fixture()
        status['dynamic_ess'] = dess_fixture()
        output = self.render('Morgen', status)
        self.assertIn('| Zeit (Berlin) | Tibber EUR/kWh | Tesla-Vorschlag | Dynamic ESS |', output)
        self.assertIn('| 00:00 +0100 – 00:15 +0100 | -0.070000 | Plan nicht verfügbar | **Ziel steigt** · 62 % |', output)
        self.assertIn('**Ziel bleibt** · 62 % · 00:30 +0100 – 00:35 +0100', output)
        self.assertNotIn('Hausakku-Vorschlag', output)
        del status['price_horizon']
        output = self.render('Morgen', status)
        self.assertIn('Strompreise nicht verfügbar', output)
        self.assertIn('| Zeit (Berlin) | Dynamic ESS |\n| --- | --- |\n'
                      '| 00:00 +0100 – 00:30 +0100 | **Ziel steigt** · 62 % |\n'
                      '| 00:30 +0100 – 00:35 +0100 | **Ziel bleibt** · 62 % |', output)
        status['dynamic_ess'] = dict(state='OFF', observed_at=iso(NOW), target_soc=None,
                                     coverage_end=None, slots=[])
        self.assertIn('Dynamic ESS aus', self.render('Morgen', status))

    def test_dess_timeline_labels_forecast_grid_import_only_in_matching_rows(self):
        status = fixture()
        status['dynamic_ess'] = dess_fixture()
        report = dict(observed_at=iso(NOW - timedelta(seconds=2)),
                      valid_until=iso(NOW + timedelta(seconds=1)), slots=[
            dict(start='2026-11-07T23:00:00Z', end='2026-11-07T23:10:00Z', import_kw=3.5),
            dict(start='2026-11-07T23:15:00Z', end='2026-11-07T23:30:00Z', import_kw=0),
        ])
        status['dynamic_ess']['grid_import'] = report
        output = self.render('Morgen', status)
        self.assertIn('Netzbezug gesamt (Prognose) 3.50 kW · 00:00 +0100 – 00:10 +0100', output)
        self.assertIn('Netzbezug gesamt (Prognose) 0.00 kW', output)
        self.assertEqual(output.count('Netzbezug gesamt (Prognose)'), 2)
        report['valid_until'] = iso(NOW)
        self.assertNotIn('Netzbezug gesamt (Prognose)', self.render('Morgen', status))

    def test_wallbox_test_explains_stop_reason_and_uses_local_report_time(self):
        status = fixture()
        for phase, reason, phase_text, reason_text in (
            ('STOPPING', 'VEHICLE_STOPPED', 'Stopp wird geprüft', 'haben den Ladevorgang vorzeitig beendet'),
            ('RECOVERY', 'CHARGING_NOT_CONFIRMED', 'Manuelle Prüfung erforderlich', 'Ladestart wurde nicht bestätigt'),
            ('STOPPING', 'GRID_LIMIT', 'Stopp wird geprüft', 'Netz- oder Phasengrenze erreicht'),
            ('STOPPING', 'WALLBOX_TEST_LIMIT', 'Stopp wird geprüft', 'Stromgrenze des Wallbox-Tests erreicht'),
            ('STOPPING', 'PRICE_UNAVAILABLE_OR_TOO_HIGH', 'Stopp wird geprüft', 'liegt über der Preisgrenze'),
            ('RECOVERY', 'IO_ERROR', 'Manuelle Prüfung erforderlich', 'Fehler beim Datenaustausch'),
            ('RECOVERY', 'STOP_NOT_CONFIRMED', 'Manuelle Prüfung erforderlich', 'Ladestopp wurde nicht bestätigt'),
            ('IDLE', 'TEST_DURATION_REACHED', 'Test im Ruhezustand', 'Vorgesehene Testdauer erreicht'),
            ('IDLE', 'MANUAL_STOP', 'Test im Ruhezustand', 'Stopp manuell ausgelöst'),
            ('IDLE', 'USER_STOP', 'Test im Ruhezustand', 'Stopp manuell ausgelöst'),
        ):
            with self.subTest(phase=phase, reason=reason):
                status['wallbox_test_result'] = {
                    'phase': phase, 'reason': reason, 'observed_at': iso(NOW - timedelta(seconds=5)),
                }
                rendered = self.render('Wallbox-Test', status)
                self.assertIn(phase_text, rendered)
                self.assertIn(reason_text, rendered)
                self.assertIn('07.11.2026 23:59:45', rendered)

    def test_wallbox_test_waits_for_valid_result_and_never_displays_raw_payload(self):
        status = fixture()
        self.assertIn('Noch kein Wallbox-Testbericht verfügbar.', self.render('Wallbox-Test', status))
        for update in ({'phase': 'RUNNING'}, {'reason': '<script>Rohtext</script>'},
                       {'observed_at': 'ungültig'}, {'observed_at': iso(NOW + timedelta(seconds=1))}):
            with self.subTest(update=update):
                status['wallbox_test_result'] = {
                    'phase': 'STOPPING', 'reason': 'VEHICLE_STOPPED', 'observed_at': iso(NOW), **update,
                }
                rendered = self.render('Wallbox-Test', status)
                self.assertIn('Noch kein Wallbox-Testbericht verfügbar.', rendered)
                self.assertNotIn('Rohtext', rendered)

    def test_tesla_fallback_reports_pending_state_and_rejects_expired_slots(self):
        status = fixture()
        status['ev_fallback_preview'] = {'state': 'WAITING_FOR_SOC'}
        self.assertIn('Warte auf Tesla-SoC', self.render('Tesla-Fallback', status))
        status['ev_fallback_preview'] = {
            'state': 'FALLBACK', 'plugged_at': '2026-11-07T20:45:00Z',
            'deadline': '2026-11-08T02:45:00Z', 'valid_until': '2026-11-07T23:05:00Z',
            'vehicle_soc': 40, 'target_soc': 50, 'required_kwh': 6, 'planned_kwh': 6,
            'missing_kwh': 0, 'above_cap_kwh': 6, 'cost_eur': 3,
            'cycles': [{'start': '2026-11-07T23:15:00Z', 'end': '2026-11-07T23:45:00Z',
                        'price_eur_per_kwh': 0.50, 'energy_kwh': 6, 'above_wish_price': True}],
        }
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('Tesla-Ladestand: unbekannt · Messzeit unbekannt.', rendered)
        self.assertNotIn('40 %', rendered)
        self.assertIn('Ziel 50 %', rendered)
        self.assertIn('6.000 kWh', rendered)
        self.assertIn('08.11.2026 00:15', rendered)
        self.assertIn('über Wunschpreis', rendered)
        self.assertIn('Tesla-Fallback', self.render('Morgen', status))
        self.assertIn('-0.070000 | Kein Tesla-Ladefenster', self.render('Morgen', status))
        self.assertNotIn('| kW |', rendered)
        status['ev_fallback_preview']['cycles'][0]['power_kw'] = 5.52
        self.assertIn('| 5.52 |', self.render('Tesla-Fallback', status))
        self.assertIn('5.52 kW', self.render('Morgen', status))
        status['ev_fallback_preview'].update(dess_coordination='OVERLAP', dess_overlap_kwh=0.42)
        self.assertIn('0.42 kWh geplante Tesla-Energie', self.render('Tesla-Fallback', status))
        status['ev_fallback_preview']['soc_observed_at'] = iso(NOW - timedelta(minutes=12))
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('Letzter bekannter Ladestand', rendered)
        self.assertIn('08.11.2026 00:15', rendered)
        status['ev_fallback_preview']['valid_until'] = NOW.isoformat()
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('ungültig oder abgelaufen', rendered)
        self.assertNotIn('00:15', rendered)
        self.assertIn('Tesla-Ladestand: 40 %', rendered)

    def test_house_forecast_shows_all_cheap_windows_and_separates_estimated_energy(self):
        status = house_fixture()
        status['house_battery_forecast'] = {
            'state': 'READY', 'observed_at': iso(NOW), 'valid_until': iso(NOW + timedelta(seconds=9)),
            'start_soc': 52.5, 'target_soc': 80, 'max_price_eur_per_kwh': 0.35,
            'capacity_kwh': 20, 'max_charge_kw': 5, 'required_kwh': 6.1,
            'planned_kwh': 6.1, 'missing_kwh': 0, 'cost_eur': 1.45,
            'target_at': '2026-11-08T02:00:00Z',
            'cheap_windows': [
                {'start': '2026-11-07T23:00:00Z', 'end': '2026-11-08T00:00:00Z'},
                {'start': '2026-11-08T01:00:00Z', 'end': '2026-11-08T03:00:00Z'},
            ],
        }
        rendered = self.render(HOUSE_COMPARISON, status)
        for text in ('2 günstige Zeitfenster', '00:00 +0100', '04:00 +0100', '6,10 kWh', '1,45 €', '03:00'):
            self.assertIn(text, rendered)
        self.assertNotIn('Auf 80 % anheben', rendered)
        status['house_battery_forecast']['state'] = 'MODEL_REQUIRED'
        status['house_battery_forecast']['max_charge_kw'] = None
        rendered = self.render(HOUSE_COMPARISON, status)
        self.assertIn('2 günstige Zeitfenster', rendered)
        self.assertIn('Lademodell fehlt', rendered)
        self.assertNotIn('1,45 €', rendered)

    def test_tesla_expired_window_still_shows_price_confirmed_by_node_red(self):
        status = fixture()
        status['ev_max_price_eur_per_kwh'] = 0.331
        status['ev_fallback_preview'] = {
            'state': 'DEADLINE_PASSED', 'plugged_at': '2026-11-07T14:00:00Z',
            'deadline': '2026-11-07T20:00:00Z',
        }
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('33,10 ct/kWh', rendered)
        self.assertIn('07.11.2026 21:00', rendered)
        self.assertIn('abgelaufen', rendered)

    def test_tesla_fallback_explains_forecast_limit_even_without_cycles(self):
        status = fixture()
        status['ev_fallback_preview'] = {
            'state': 'PARTIAL', 'plugged_at': '2026-11-07T20:45:00Z',
            'deadline': '2026-11-08T02:45:00Z', 'valid_until': '2026-11-07T23:05:00Z',
            'vehicle_soc': 40, 'target_soc': 50, 'required_kwh': 6, 'planned_kwh': 0,
            'missing_kwh': 6, 'above_cap_kwh': 0, 'cost_eur': 0, 'cycles': [],
            'vrm_budget_limited': True,
        }
        output = self.render('Tesla-Fallback', status)
        self.assertIn('Teilplan', output)
        self.assertIn('Geplant **0.000 kWh**', output)
        self.assertIn('VRM-Netzprognose begrenzt die geschätzte Tesla-Ladeleistung', output)

    def test_optional_manual_soc_card_requires_both_bridge_entities(self):
        manual = next((card for section in self.view['sections'] for card in section['cards']
                       if card.get('title') == 'Tesla-SoC manuell melden'), None)
        self.assertIsNotNone(manual)
        self.assertEqual(manual['type'], 'entities')
        self.assertFalse(manual['show_header_toggle'])
        helper = 'input_number.ess_tesla_soc_manuell'
        script = 'script.ess_tesla_soc_senden'
        self.assertEqual(manual['visibility'], [
            {'condition': 'state', 'entity': helper, 'state_not': ['unknown', 'unavailable']},
            {'condition': 'state', 'entity': script, 'state': ['off', 'on']},
        ])
        self.assertEqual([row['entity'] for row in manual['entities']], [helper, script])
        self.assertEqual(manual['entities'][1]['action_name'], 'Messwert senden')

    def test_tesla_fallback_explains_initial_fleet_polling_wait(self):
        status = fixture()
        status['ev_fallback_preview'] = preview = {
            'state': 'WAITING_FOR_SOC', 'awaiting_soc_until': iso(NOW + timedelta(minutes=5)),
        }
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('Tesla-Fleet-Messwert nach dem Einstecken', rendered)
        self.assertIn('etwa alle 10 Minuten', rendered)
        self.assertIn('schläft', rendered)
        for unavailable in (None, 'ungültig', iso(NOW), iso(NOW + timedelta(minutes=11))):
            with self.subTest(unavailable=unavailable):
                preview['awaiting_soc_until'] = unavailable
                self.assertIn('Warte auf Tesla-SoC', self.render('Tesla-Fallback', status))

    def test_tesla_fallback_shows_accepted_soc_and_distinguishes_older_estimate(self):
        status = fixture()
        status['ev_fallback_preview'] = preview = {
            'state': 'TARGET_REACHED', 'vehicle_soc': 60,
            'soc_observed_at': iso(NOW - timedelta(minutes=10)),
        }
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('Tesla-Ladestand: 60 %', rendered)
        self.assertIn('07.11.2026 23:49:50', rendered)
        self.assertIn('10 Min. alt', rendered)
        self.assertNotIn('Letzter bekannter Ladestand', rendered)
        preview['soc_observed_at'] = iso(NOW - timedelta(minutes=12))
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('12 Min. alt', rendered)
        self.assertIn('Letzter bekannter Ladestand', rendered)
        self.assertIn('kein neuer Messwert in der Vorschau angekommen', rendered)
        for unavailable in (None, 'ungültig', iso(NOW + timedelta(seconds=1))):
            with self.subTest(unavailable=unavailable):
                preview['soc_observed_at'] = unavailable
                rendered = self.render('Tesla-Fallback', status)
                self.assertIn('Mindest-SoC erreicht', rendered)
                self.assertIn('Tesla-Ladestand: unbekannt · Messzeit unbekannt.', rendered)
                self.assertNotIn('60 %', rendered)

    def test_tesla_fallback_shows_latest_paired_report_before_disabled_plan(self):
        status = fixture()
        status['ev_fallback_preview'] = preview = {
            'state': 'DISABLED', 'vehicle_soc': 61,
            'soc_observed_at': iso(NOW - timedelta(minutes=7)),
            'last_soc_report': {'soc': 59, 'observed_at': iso(NOW - timedelta(minutes=2))},
        }
        rendered = self.render('Tesla-Fallback', status)
        self.assertTrue(rendered.startswith('Tesla-Ladestand: 59 %'))
        self.assertIn('07.11.2026 23:57:50', rendered)
        self.assertIn('2 Min. alt', rendered)
        self.assertIn('Fallback-Vorschau ausgeschaltet', rendered)
        self.assertNotIn('61 %', rendered)
        preview['last_soc_report']['observed_at'] = 'ungültig'
        rendered = self.render('Tesla-Fallback', status)
        self.assertIn('Tesla-Ladestand: 61 %', rendered)
        self.assertNotIn('59 %', rendered)

    def test_house_proposal_renders_with_ev_ledger_blocked_and_no_ev_plan(self):
        status = house_fixture()
        house = self.render(HOUSE_COMPARISON, status)
        for text in ('Ist-SoC: 52.5 %', 'Eingestellter Mindest-SoC: 20 %', 'Ziel-Mindest-SoC: 80 %',
                     'Hausakku-Preisgrenze: 0.18 EUR/kWh',
                     'Auf 80 % anheben:** 08.11.2026 00:00 +0100',
                     'Auf 20 % zurücksetzen:** 08.11.2026 00:30 +0100'):
            self.assertIn(text, house)
        self.assertNotIn('kWh', house.replace('EUR/kWh', ''))
        self.assertIn('0.850000 | Plan nicht verfügbar', self.render('Morgen', status))

    def test_tomorrow_marks_house_window_while_tesla_session_is_blocked(self):
        now = datetime.fromisoformat('2026-11-12T19:11:47+00:00')
        attrs, states = plan_fixture(now)
        attrs[STATUS].update(
            plan_id=attrs[PLAN]['plan_id'], plan_status='PLAN_INVALID',
            reason='SESSION_RESTART_UNCERTAIN', current_price_eur_per_kwh=0.4013,
            price_horizon=dict(start='2026-11-12T20:00:00Z', interval_minutes=60,
                               prices=[0.3696, 0.3610, 0.3397, 0.3447, 0.3442, 0.3365,
                                       0.3347, 0.3356, 0.3448, 0.3760, 0.4122, 0.4134,
                                       0.3518, 0.3089, 0.2841, 0.2805, 0.2920, 0.3225],
                               valid_until=iso(now + timedelta(minutes=5))),
            house_battery_preview=dict(state='PLANNED', battery_soc=25, baseline_min_soc=24,
                                       target_min_soc=80, max_price_eur_per_kwh=0.3,
                                       start='2026-11-13T10:00:00Z', end='2026-11-13T13:00:00Z',
                                       valid_until=iso(now + timedelta(seconds=10))),
        )
        attrs[PLAN].update(status='PLAN_INVALID', reason='SESSION_RESTART_UNCERTAIN',
                           valid_until=None, cycles=[], deadline='2026-11-13T06:00:00Z')
        states[PLAN] = 'PLAN_INVALID'

        table = self.render_joined('Morgen', attrs, states, now)
        self.assertIn('| Zeit (Berlin) | Tibber EUR/kWh | Tesla-Vorschlag | Hausakku-Vorschlag |', table)
        for slot, price, house in [
            ('10:00 +0100 – 11:00 +0100', '0.308900', '—'),
            ('11:00 +0100 – 12:00 +0100', '0.284100', '**Mindest-SoC 80 %**'),
            ('12:00 +0100 – 13:00 +0100', '0.280500', '**Mindest-SoC 80 %**'),
            ('13:00 +0100 – 14:00 +0100', '0.292000', '**Mindest-SoC 80 %**'),
            ('14:00 +0100 – 15:00 +0100', '0.322500', '—'),
        ]:
            self.assertIn(f'| {slot} | {price} | Plan nicht verfügbar | {house} |', table.splitlines())
        self.assertEqual(table.count('**Mindest-SoC 80 %**'), 3)

    def test_tomorrow_hides_invalid_house_markers_and_keeps_tesla_proposals(self):
        for change in ({'end': '2026-11-07T23:00:00Z'}, {'valid_until': iso(NOW)}):
            with self.subTest(change=change):
                attrs, states = joined_fixture()
                attrs[STATUS]['house_battery_preview'] = dict(house_fixture()['house_battery_preview'], **change)
                rows = self.render_joined('Morgen', attrs, states).splitlines()[2:]
                self.assertTrue(rows)
                self.assertTrue(all(row.endswith('| Nicht verfügbar |') for row in rows))
                self.assertTrue(any('**Laden vorgeschlagen**' in row for row in rows))

    def test_house_active_proposal_and_return_use_berlin_dates(self):
        now = datetime.fromisoformat('2026-10-25T00:15:00+00:00')
        status = house_fixture(now)
        status['house_battery_preview'].update(start='2026-10-25T00:15:00Z', end='2026-10-25T01:15:00Z')
        house = self.render(HOUSE_COMPARISON, status, now=now - timedelta(seconds=1),
                            state=iso(now - timedelta(seconds=2)))
        self.assertNotIn('Auf 80 % anheben', house)
        house = self.render(HOUSE_COMPARISON, status, now=now)
        self.assertIn('Auf 80 % anheben:** ab jetzt', house)
        self.assertIn('Auf 20 % zurücksetzen:** 25.10.2026 02:15 +0100', house)
        status['observed_at'] = iso(now - timedelta(seconds=2))
        house = self.render(HOUSE_COMPARISON, status, now=now - timedelta(seconds=1))
        self.assertIn('Auf 80 % anheben:** 25.10.2026 02:15 +0200', house)

    def test_house_inactive_states_have_scoped_explanations(self):
        for state, changes, phrase in [
            ('CONFIG_REQUIRED', {'max_price_eur_per_kwh': None}, 'Hausakku-Preisgrenze fehlt'),
            ('CONFIG_INVALID', {'target_min_soc': None}, 'Hausakku-Konfiguration ungültig'),
            ('BATTERY_DATA_UNAVAILABLE', {'battery_soc': None}, 'Hausakku-Messwerte fehlen oder sind veraltet'),
            ('TARIFF_UNAVAILABLE', {}, 'Tarifdaten für die Hausakku-Vorschau fehlen oder sind veraltet'),
            ('TARGET_ALREADY_MET', {'battery_soc': 81}, 'Ist-SoC hat das Ziel bereits erreicht'),
            ('MIN_SOC_ALREADY_AT_TARGET', {'baseline_min_soc': 80}, 'Eingestellter Mindest-SoC liegt bereits auf Zielniveau oder höher'),
            ('NO_CHEAP_WINDOW', {}, 'Kein veröffentlichtes Tarifintervall innerhalb der Hausakku-Preisgrenze'),
        ]:
            with self.subTest(state=state):
                status = house_fixture()
                preview = status['house_battery_preview']
                preview.update(state=state, start=None, end=None, **changes)
                if state in ['CONFIG_REQUIRED', 'CONFIG_INVALID', 'BATTERY_DATA_UNAVAILABLE', 'TARIFF_UNAVAILABLE']:
                    preview['valid_until'] = None
                house = self.render(HOUSE_COMPARISON, status)
                self.assertIn(phrase, house)
                self.assertNotIn('anheben', house)
                self.assertNotIn('zurücksetzen', house)

    def test_house_legacy_status_and_expired_or_malformed_preview_hide_actions(self):
        self.assertIn('vom Shadow-Flow noch nicht geliefert', self.render(HOUSE_COMPARISON, fixture()))
        stale = house_fixture()
        stale['observed_at'] = iso(NOW - timedelta(seconds=31))
        self.assertIn('Status unbekannt oder veraltet', self.render(HOUSE_COMPARISON, stale))
        self.assertIn('Status unbekannt oder veraltet',
                      self.render(HOUSE_COMPARISON, house_fixture(), state='unavailable'))
        for key, value in [('state', ['PLANNED']), ('state', 'unexpected'),
                           ('battery_soc', True), ('baseline_min_soc', 101), ('target_min_soc', 15),
                           ('max_price_eur_per_kwh', float('inf')), ('start', '2026-11-07T23:00:00'),
                           ('end', iso(NOW)), ('end', '2026-11-07T23:00:00Z'),
                           ('valid_until', None), ('valid_until', iso(NOW))]:
            with self.subTest(key=key, value=value):
                status = house_fixture()
                status['house_battery_preview'][key] = value
                house = self.render(HOUSE_COMPARISON, status)
                self.assertIn('Vorschau ungültig oder abgelaufen', house)
                self.assertNotIn('anheben', house)
                self.assertNotIn('zurücksetzen', house)
        for state in ('TARGET_ALREADY_MET', 'MIN_SOC_ALREADY_AT_TARGET', 'NO_CHEAP_WINDOW'):
            with self.subTest(expired_state=state):
                status = house_fixture()
                status['house_battery_preview'].update(state=state, start=None, end=None, valid_until=iso(NOW))
                self.assertIn('Vorschau ungültig oder abgelaufen', self.render(HOUSE_COMPARISON, status))

    def test_ev_summary_displays_only_finite_numeric_caps_from_fresh_status(self):
        for cap in (0.3, 0, -0.04):
            status = dict(fixture(), ev_max_price_eur_per_kwh=cap)
            self.assertIn(f'EV-Preisgrenze: {cap} EUR/kWh', self.render('Planstatus', status))
            self.assertNotIn('EV-Preisgrenze', self.render('Planstatus', status, now=NOW + timedelta(seconds=31)))
        self.assertNotIn('EV-Preisgrenze', self.render('Planstatus', fixture()))
        for cap in (None, False, '0.3', float('nan')):
            status = dict(fixture(), ev_max_price_eur_per_kwh=cap)
            self.assertNotIn('EV-Preisgrenze', self.render('Planstatus', status))

    def test_published_totals_use_berlin_day_even_if_plan_is_invalid(self):
        status = fixture()
        self.assertEqual(self.render('Heute', status), TODAY_EMPTY)
        tomorrow = self.render('Morgen', status)
        self.assertEqual(tomorrow.splitlines(), [
            '| Zeit (Berlin) | Tibber EUR/kWh | Tesla-Vorschlag | Hausakku-Vorschlag |',
            '| --- | ---: | --- | --- |',
            '| 00:00 +0100 – 00:15 +0100 | -0.070000 | Plan nicht verfügbar | Nicht verfügbar |',
            '| 00:15 +0100 – 00:30 +0100 | 0.000000 | Plan nicht verfügbar | Nicht verfügbar |',
            '| 00:30 +0100 – 00:45 +0100 | 0.850000 | Plan nicht verfügbar | Nicht verfügbar |',
        ])

    def test_today_only_hourly_prices_and_the_final_current_slot(self):
        now = datetime.fromisoformat('2026-11-07T21:59:40+00:00')
        status = fixture(now)
        status['price_horizon'] = dict(start='2026-11-07T22:00:00Z', interval_minutes=60,
                                       prices=[0.22], valid_until='2026-11-07T22:05:00Z')
        self.assertIn('| 23:00 +0100 – 00:00 +0100 | 0.220000 |',
                      self.render('Heute', status, now=now))
        self.assertEqual(self.render('Morgen', status, now=now), TOMORROW_EMPTY)
        status['price_horizon'].update(prices=[], valid_until='2026-11-07T22:00:00Z')
        self.assertEqual(self.render('Heute', status, now=now), TODAY_EMPTY)
        self.assertEqual(self.render('Morgen', status, now=now), TOMORROW_EMPTY)

    def test_fall_back_rows_use_absolute_time_and_distinct_offsets(self):
        now = datetime.fromisoformat('2026-10-25T00:10:00+00:00')
        status = fixture(now)
        status['price_horizon'] = dict(start='2026-10-25T02:15:00+02:00', interval_minutes=15,
                                       prices=[0.1, 0.2, 0.3, 0.4, 0.5], valid_until='2026-10-25T00:19:00Z')
        today = self.render('Heute', status, now=now)
        self.assertIn('| 02:15 +0200 – 02:30 +0200 | 0.100000 |', today)
        self.assertIn('| 02:45 +0200 – 02:00 +0100 | 0.300000 |', today)
        self.assertIn('| 02:15 +0100 – 02:30 +0100 | 0.500000 |', today)

    def test_render_time_excludes_started_slots_and_recomputes_the_local_date(self):
        today = self.render('Heute', fixture(), now=NOW + timedelta(seconds=10))
        self.assertNotIn('-0.070000', today)
        self.assertIn('00:15 +0100 – 00:30 +0100', today)

    def test_current_price_ends_at_first_future_boundary(self):
        attrs, states = joined_fixture()
        cycle = attrs[PLAN]['cycles'][0]
        cycle.update(start='2026-11-07T22:57:00Z', end='2026-11-07T23:00:00Z')
        today = self.render_joined('Heute', attrs, states)
        self.assertIn('**Aktuell** 23:45 +0100 – 00:00 +0100 | 0.120000', today)
        self.assertIn('**Laden vorgeschlagen** 23:57 +0100 – 00:00 +0100 · 6.900 kW', today)
        self.assertNotIn('Laden vorgeschlagen', self.render_joined('Morgen', attrs, states))
        today = self.render_joined('Heute', attrs, states, now=NOW + timedelta(seconds=10))
        self.assertNotIn('**Aktuell**', today)
        self.assertNotIn('0.120000', today)

    def test_overlap_clips_selected_cycles_and_displays_both_prices(self):
        attrs, states = joined_fixture()
        attrs[PLAN]['cycles'][0].update(start='2026-11-07T23:13:00Z', end='2026-11-07T23:17:32.125Z')
        attrs[PLAN]['deadline'] = '2026-11-07T23:30:00Z'
        rows = self.render_joined('Morgen', attrs, states).splitlines()
        self.assertEqual(len(rows), 5)
        self.assertIn('00:13 +0100 – 00:15 +0100 · 6.900 kW', rows[2])
        self.assertIn('00:15 +0100 – 00:17:32.125 +0100 · 6.900 kW', rows[3])
        for row, price in zip(rows[2:4], ['-0.070000', '0.000000']):
            self.assertIn(f'| {price} | **Laden vorgeschlagen**', row)
            self.assertIn('Planpreis 0.120000 EUR/kWh', row)
        self.assertIn('Außerhalb des Planungsfensters', rows[4])
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('Günstigste Intervalle unter Preisgrenze', summary)
        self.assertIn('08.11.2026 00:13 +0100 – 08.11.2026 00:17:32.125 +0100', summary)
        self.assertIn('ESS-Regelung bleibt beim bestehenden Regler', summary)

    def test_deadline_clips_part_of_a_tariff_slot(self):
        attrs, states = joined_fixture()
        attrs[PLAN]['cycles'][0].update(start='2026-11-07T23:15:00Z', end='2026-11-07T23:30:00Z')
        attrs[PLAN]['deadline'] = '2026-11-07T23:20:00Z'
        rows = self.render_joined('Morgen', attrs, states).splitlines()
        self.assertIn('-0.070000 | Keine Ladung vorgeschlagen', rows[2])
        self.assertIn('00:15 +0100 – 00:20 +0100 · 6.900 kW', rows[3])
        self.assertIn('ab 00:20 +0100 außerhalb des Planungsfensters', rows[3])
        self.assertIn('Außerhalb des Planungsfensters', rows[4])
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('08.11.2026 00:15 +0100 – 08.11.2026 00:20 +0100', summary)

    def test_price_difference_accounts_for_mqtt_plan_rounding(self):
        for tariff_price, plan_price, display, material_difference in [
            (0.0078125, 0.007813, '0.007812', None),
            (-0.0000001, 0, '-0.000000', None),
            (0.0078125, 0.007814, '0.007812', '0.007814'),
        ]:
            with self.subTest(tariff_price=tariff_price, plan_price=plan_price):
                attrs, states = joined_fixture()
                attrs[STATUS]['price_horizon']['prices'][0] = tariff_price
                attrs[PLAN]['cycles'][0].update(start='2026-11-07T23:00:00Z', end='2026-11-07T23:15:00Z',
                                               price_eur_per_kwh=plan_price)
                row = self.render_joined('Morgen', attrs, states).splitlines()[2]
                self.assertIn(f'| {display} | **Laden vorgeschlagen**', row)
                if material_difference is None:
                    self.assertNotIn('Planpreis', row)
                else:
                    self.assertIn(f'Planpreis {material_difference} EUR/kWh', row)

    def test_summary_prefers_future_proposal_to_ongoing_proposal(self):
        attrs, states = joined_fixture()
        ongoing = attrs[PLAN]['cycles'][0]
        ongoing.update(start=iso(NOW), end='2026-11-07T23:00:00Z')
        later = dict(ongoing, start='2026-11-07T23:15:00Z', end='2026-11-07T23:30:00Z')
        attrs[PLAN]['cycles'].append(later)
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('Nächstes vorgeschlagenes Intervall** 08.11.2026 00:15 +0100', summary)
        self.assertNotIn('Nächstes vorgeschlagenes Intervall** 07.11.2026 23:59:50', summary)
        attrs[PLAN]['cycles'].pop()
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('Aktuell vorgeschlagenes Intervall** 07.11.2026 23:59:50 +0100', summary)
        self.assertNotIn('Nächstes vorgeschlagenes Intervall', summary)

    def test_selection_uses_absolute_instants_in_repeated_berlin_hour(self):
        now = datetime.fromisoformat('2026-10-25T00:10:00+00:00')
        attrs, states = joined_fixture(now)
        attrs[STATUS]['price_horizon'] = dict(start='2026-10-25T02:15:00+02:00', interval_minutes=15,
                                             prices=[0.1, 0.2, 0.3, 0.4, 0.5], valid_until='2026-10-25T00:19:00Z')
        attrs[PLAN]['deadline'] = '2026-10-25T01:30:00Z'
        attrs[PLAN]['cycles'][0].update(start='2026-10-25T02:15:00+01:00', end='2026-10-25T02:29:00+01:00',
                                       price_eur_per_kwh=0.5)
        rows = self.render_joined('Heute', attrs, states, now).splitlines()
        self.assertIn('| 02:15 +0200 – 02:30 +0200 | 0.100000 | Keine Ladung vorgeschlagen | Nicht verfügbar |', rows)
        selected = [row for row in rows if 'Laden vorgeschlagen' in row]
        self.assertEqual(len(selected), 1)
        self.assertIn('02:15 +0100 – 02:29 +0100', selected[0])
        self.assertNotIn('Planpreis', selected[0])

    def test_unverified_plan_keeps_tariffs_and_shows_no_proposed_actions(self):
        for entity, field, value in [(STATUS, 'plan_id', None), (PLAN, 'plan_id', None),
                                     (STATUS, 'plan_id', 'fnv1a-deadbeef'),
                                     (PLAN, 'created_at', iso(NOW - timedelta(seconds=181))),
                                     (PLAN, 'valid_until', iso(NOW)), (PLAN, 'cycles', []),
                                     (PLAN, 'deadline', '2026-11-08T06:00:00'),
                                     (STATUS, 'telemetry_availability', 'offline')]:
            with self.subTest(entity=entity, field=field, value=value):
                attrs, states = joined_fixture()
                attrs[entity][field] = value
                table = self.render_joined('Morgen', attrs, states)
                self.assertIn('0.850000 | Plan nicht verfügbar', table)
                self.assertNotIn('Laden vorgeschlagen', table)
                self.assertNotIn('kW', table.replace('kWh', ''))
                summary = self.render_joined('Planstatus', attrs, states)
                self.assertNotIn('Nächstes vorgeschlagenes Intervall', summary)

    def test_known_invalid_plan_with_null_validity_is_blocked(self):
        attrs, states = joined_fixture()
        attrs[STATUS].update(plan_status='PLAN_INVALID', reason='SESSION_LEDGER_INVALID', telemetry_availability='offline')
        attrs[PLAN].update(status='PLAN_INVALID', reason='SESSION_LEDGER_INVALID', valid_until=None, cycles=[])
        states[PLAN] = 'PLAN_INVALID'
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('<ha-alert alert-type="warning">Plan gesperrt', summary)
        self.assertIn('Plan gesperrt', summary)
        self.assertIn('Bestätigte Ladehistorie ungültig', summary)
        self.assertIn('0.850000 | Plan nicht verfügbar', self.render_joined('Morgen', attrs, states))

    def test_partial_plan_handles_rounded_zero_shortfall(self):
        attrs, states = joined_fixture()
        attrs[STATUS].update(plan_status='PLAN_PARTIAL', reason='INSUFFICIENT_CHEAP_ENERGY')
        attrs[PLAN].update(status='PLAN_PARTIAL', reason='INSUFFICIENT_CHEAP_ENERGY', missing_kwh=0)
        states[PLAN] = 'PLAN_PARTIAL'
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('<ha-alert alert-type="warning">Teilplan', summary)
        self.assertIn('Teilplan', summary)
        self.assertIn('<0.001 kWh', summary)
        self.assertIn('**Laden vorgeschlagen**', self.render_joined('Morgen', attrs, states))

    def test_empty_verified_plan_reports_reason_without_selection(self):
        for status, reason, phrase in [('PLAN_VALID', 'EV_TARGET_SATISFIED', 'Periodenziel erreicht'),
                                       ('PLAN_VALID', 'EV_ABSENT', 'Fahrzeug abwesend'),
                                       ('PLAN_INFEASIBLE', 'NO_CHEAP_SLOTS', 'Keine passenden günstigen Intervalle')]:
            with self.subTest(reason=reason):
                attrs, states = joined_fixture()
                attrs[STATUS].update(plan_status=status, reason=reason)
                attrs[PLAN].update(status=status, reason=reason, cycles=[], planned_kwh=0)
                states[PLAN] = status
                summary = self.render_joined('Planstatus', attrs, states)
                self.assertIn(phrase, summary)
                self.assertNotIn('kWh', summary)
                self.assertNotIn('Nächstes vorgeschlagenes Intervall', summary)
                table = self.render_joined('Morgen', attrs, states)
                self.assertNotIn('Laden vorgeschlagen', table)
                self.assertNotIn('Plan nicht verfügbar', table)

    def test_incomplete_horizon_preserves_available_prices_and_diagnosis(self):
        attrs, states = joined_fixture()
        attrs[STATUS]['tariff_reason'] = 'PRICE_HORIZON_INCOMPLETE'
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('Veröffentlichter Preishorizont reicht nicht bis zur Planungsfrist', summary)
        table = self.render_joined('Morgen', attrs, states)
        self.assertIn('0.850000 | Plan nicht verfügbar', table)
        self.assertNotIn('Laden vorgeschlagen', table)

    def test_horizon_ending_before_matched_deadline_is_diagnosed(self):
        attrs, states = joined_fixture()
        attrs[PLAN]['deadline'] = '2026-11-08T06:00:00Z'
        summary = self.render_joined('Planstatus', attrs, states)
        self.assertIn('Veröffentlichter Preishorizont reicht nicht bis zur Planungsfrist', summary)
        self.assertIn('0.850000 | Plan nicht verfügbar', self.render_joined('Morgen', attrs, states))

    def test_unknown_status_reason_pair_has_no_proposal(self):
        for status, reason in [('PLAN_VALID', 'unexpected'), ('PLAN_INFEASIBLE', 'EV_ABSENT')]:
            attrs, states = joined_fixture()
            attrs[STATUS].update(plan_status=status, reason=reason)
            attrs[PLAN].update(status=status, reason=reason)
            states[PLAN] = status
            table = self.render_joined('Morgen', attrs, states)
            self.assertIn('0.850000 | Plan nicht verfügbar', table)

    def test_absent_horizon_from_an_older_producer(self):
        status = fixture()
        del status['price_horizon']
        for title in ('Heute', 'Morgen'):
            self.assertEqual(self.render(title, status), UNAVAILABLE)

    def test_mismatched_heartbeat_stale_data_and_expiry(self):
        status = fixture()
        self.assertEqual(self.render('Morgen', status, state='unavailable'), UNAVAILABLE)
        self.assertEqual(self.render('Morgen', status, now=NOW - timedelta(seconds=1)), UNAVAILABLE)
        self.assertEqual(self.render('Morgen', status, now=NOW + timedelta(seconds=31)), UNAVAILABLE)
        status['price_horizon']['valid_until'] = '2026-11-07T22:59:58Z'
        self.assertEqual(self.render('Morgen', status, now=NOW + timedelta(seconds=8)), UNAVAILABLE)
        status['price_horizon']['valid_until'] = '2026-11-07T23:00:00Z'
        status['price_age_s'] = 598
        self.assertEqual(self.render('Morgen', status, now=NOW + timedelta(seconds=3)), UNAVAILABLE)

    def test_malformed_status_and_schedule_are_never_partially_rendered(self):
        for key, value in [('schema_version', True), ('schema_version', 2),
                           ('observed_at', '2026-11-07T22:59:50'), ('price_age_s', '2'),
                           ('price_age_s', -1), ('price_age_s', float('inf')), ('price_horizon', [])]:
            with self.subTest(key=key, value=value):
                self.assertEqual(self.render('Morgen', dict(fixture(), **{key: value})), UNAVAILABLE)
        for key, value in [('start', '2026-11-07T23:00:00'), ('start', NOW.isoformat()),
                           ('start', '2026-11-07T23:14:51Z'), ('valid_until', '2026-11-07T23:05:00'),
                           ('valid_until', '2026-11-07T23:09:51Z'), ('interval_minutes', '15'),
                           ('interval_minutes', 30), ('prices', '0.1'), ('prices', {'slot': 0.1}),
                           ('prices', [0.1, '0.2']), ('prices', [0.1, float('nan')]),
                           ('prices', [0.1, True]), ('prices', [0.1, None]), ('prices', [0.1] * 197)]:
            with self.subTest(key=key, value=repr(value)[:80]):
                status = fixture()
                status['price_horizon'][key] = value
                self.assertEqual(self.render('Morgen', status), UNAVAILABLE)
        status = fixture()
        status['price_horizon'].update(interval_minutes=60, prices=[0.1] * 50)
        self.assertEqual(self.render('Morgen', status), UNAVAILABLE)
