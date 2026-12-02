"""Import a student's own Gradescope course page into their score sheet.

The fixtures are a real Gradescope student course page (markup as served,
scores synthetic), saved "complete" and "html only", and each page's
document.body.innerText as headless Chromium gives it -- what Ctrl+A, Ctrl+C
puts on a clipboard as plain text. The saved pages carry no stylesheet, so
the text was taken with Gradescope's hidden columns and screen-reader caption
hidden, as its own css hides them.

gs_dashboard_version_sets is a Fall 2026 page, read against that course's
posted policy (policy_version_sets.yaml): a quiz version set shows under the
set's name, and a survey handed in but not scored says Submitted.
"""
import datetime
import json
import pathlib

import pytest

from finalgrade import gs_page, web

FIX = pathlib.Path(__file__).parent / 'fixtures' / 'gradescope'
YAML = (FIX / 'policy_PUBLIC.yaml').read_text()
STEM_LIST = ('gs_dashboard_rendered', 'gs_dashboard_html_only')

# between puzz8's due date (Nov 30) and puzz9's (Dec 7)
NOW = '2025-12-01 00:00:00 -0500'

MAKEUP_LIST = [f'exam_2 makeup: problem {n}' for n in range(2, 10)]


def _html(stem):
    return (FIX / f'{stem}.html').read_text()


def _text(stem):
    return (FIX / f'{stem}.txt').read_text()


@pytest.fixture(params=STEM_LIST)
def stem(request):
    return request.param


def test_rendered_html():
    res = web.import_gradescope(YAML, _html(STEM_LIST[0]), '', now=NOW)
    assert res['ok'] and res['n_policy'] == 27
    score = res['score_dict']
    assert score['hw9_math'] == 33.0
    assert score['puzz3(peekaboo)'] == 4.0
    assert score["puzz1(prisoner'sdilemma)"] == 4.5
    assert score['exam2'] == 93.5
    # gradescope scores hw1_math out of 64, the policy out of 32
    assert score['hw1_math'] == pytest.approx(57.5 / 2)

    # past due with nothing handed in is a zero; puzz9 is not due yet
    assert res['zeroed'] == ['puzz8(mastermind)', 'puzz5(handregister)']
    assert score['puzz8(mastermind)'] == 0
    assert res['blank'] == ['puzz9(battery)']
    assert 'puzz9(battery)' not in score

    # 7h05m and 4h01m less an hour's grace are a day each; 6d4h is 7
    assert res['day_dict'] == {'hw8_math': 1, 'hw8_prog': 1, 'hw6_prog': 7}

    assert res['missing'] == ['quiz3a', 'quiz3b']
    assert res['unmatched_page'] == MAKEUP_LIST
    assert len(res['matched']) == 25


def test_html_only():
    res = web.import_gradescope(YAML, _html(STEM_LIST[1]), '', now=NOW)
    assert res['ok']
    assert res['score_dict']['puzz9(battery)'] == 4.5
    assert res['score_dict']['hw1_math'] == 23.0
    assert res['day_dict'] == {'hw7_math': 1, 'hw8_math': 1}
    assert res['zeroed'] == [] and res['blank'] == []
    # makeup problems the policy never planned, but graded and caught by the
    # exam category, join the sheet out of the page's points
    assert res['added'] == {'exam_2makeup:problem3': 13.0,
                            'exam_2makeup:problem6': 15.0}
    assert res['n_policy'] == 29
    assert res['unmatched_page'] == [
        n for n in MAKEUP_LIST if n[-1] not in '36']


def test_text_matches_html_but_dates(stem):
    """Plain text reads the same scores; with no dates, nothing is zeroed."""
    by_html = web.import_gradescope(YAML, _html(stem), '', now=NOW)
    by_text = web.import_gradescope(YAML, '', _text(stem), now=NOW)
    assert by_text['ok']
    zeroed = set(by_html['zeroed'])
    assert by_text['score_dict'] == {
        k: v for k, v in by_html['score_dict'].items() if k not in zeroed}
    assert by_text['zeroed'] == []
    assert set(by_text['blank']) == set(by_html['blank']) | zeroed
    for key in ('day_dict', 'matched', 'missing', 'unmatched_page'):
        assert by_text[key] == by_html[key], key


def test_html_preferred_over_text():
    res = web.import_gradescope(YAML, _html(STEM_LIST[0]),
                                _text(STEM_LIST[1]), now=NOW)
    assert res['score_dict']['hw9_math'] == 33.0


def test_html_without_rows_falls_back_to_text():
    res = web.import_gradescope(YAML, '<p>nothing here</p>',
                                _text(STEM_LIST[1]), now=NOW)
    assert res['ok'] and res['score_dict']['hw9_math'] == 47.0


def test_now_defaults_to_today():
    # every due date on the page is in 2025
    res = web.import_gradescope(YAML, _html(STEM_LIST[0]), '')
    assert 'puzz9(battery)' in res['zeroed']


def test_sheet_grades_the_import(stem):
    """What the import fills in is what the sheet grades."""
    sheet = web.student_sheet(YAML)
    res = web.import_gradescope(YAML, _html(stem), '', now=NOW)
    out = web.what_if(sheet['csv'], YAML, json.dumps(res['score_dict']),
                      json.dumps(res['day_dict']),
                      point_json=json.dumps(res['added']))
    assert out['ok'], out['error']
    graded = web.grade(out['csv'], YAML, 'you.csv')
    assert graded['ok'], graded['error']


def test_submitted_and_unknown_status_stay_blank():
    page = _html(STEM_LIST[0])
    # puzz8 past due: "Submitted" is ungraded work, not a zero
    page = page.replace('No Submission', 'Submitted', 2)
    res = web.import_gradescope(YAML, page, '', now=NOW)
    assert 'puzz8(mastermind)' in res['blank']
    assert 'puzz8(mastermind)' not in res['score_dict']

    page = _html(STEM_LIST[0]).replace('No Submission', 'Regrade Pending', 2)
    res = web.import_gradescope(YAML, page, '', now=NOW)
    assert 'puzz8(mastermind)' in res['blank']


def test_button_name_and_case_insensitive_match():
    row = ('<table><tr><th class="table--primaryLink"><button '
           'class="js-submitAssignment">  HW1 Math </button></th>'
           '<td class="submissionStatus"><div class="submissionStatus--text">'
           'No Submission</div></td><td><time class="submissionTimeChart--'
           'dueDate" datetime="2025-09-19 23:59:00 -0400">x</time></td></tr>'
           '<tr><th class="table--primaryLink"><a>Hw1_Prog</a></th>'
           '<td class="submissionStatus"><div class="submissionStatus--score">'
           '18 / 36</div><div>1 Day, 1 Minute Late</div></td></tr></table>')
    yaml_text = YAML.replace('hw1_math: 32.0', '"hw1 math": 32.0')
    res = web.import_gradescope(yaml_text, row, '', now=NOW)
    assert res['zeroed'] == ['hw1math']
    assert res['score_dict'] == {'hw1math': 0, 'hw1_prog': 18.0}
    assert res['day_dict'] == {'hw1_prog': 1}


def test_late_due_date_is_the_deadline():
    row = ('<tr><th class="table--primaryLink">hw9_math</th>'
           '<td class="submissionStatus"><div class="submissionStatus--text">'
           'No Submission</div></td><td><time class="submissionTimeChart--'
           'dueDate" datetime="2025-12-05 23:59:00 -0500">due</time><time '
           'class="submissionTimeChart--dueDate" datetime="2025-12-07 '
           '23:59:00 -0500">late due</time></td></tr>')
    before = web.import_gradescope(YAML, row, '', now='2025-12-06 12:00:00 '
                                   '-0500')
    after = web.import_gradescope(YAML, row, '', now='2025-12-08 00:00:00 '
                                  '-0500')
    assert before['blank'] == ['hw9_math']
    assert after['zeroed'] == ['hw9_math']


def test_hidden_iso_column_is_a_deadline():
    row = ('<tr><th class="table--primaryLink">hw9_math</th>'
           '<td class="submissionStatus"><div>No Submission</div></td>'
           '<td></td><td class="hidden-column">2025-11-01 00:00:00 -0400</td>'
           '<td class="hidden-column">2025-11-08 23:59:00 -0500</td></tr>')
    res = web.import_gradescope(YAML, row, '', now=NOW)
    assert res['zeroed'] == ['hw9_math']


@pytest.mark.parametrize('text, minutes', [
    ('6 Days, 4 Hours Late', 6 * 1440 + 240),
    ('1 Hour, 7 Minutes Late', 67),
    ('1 Minute Late', 1),
    ('2 Weeks Late', 2 * 7 * 1440),
    ('62.0 / 64.0', None),
    ('Late Due Date: Dec 07 at 11:59PM', None),
])
def test_late_minutes(text, minutes):
    assert gs_page.late_minutes(text) == minutes


def test_grace_period_is_the_policy_s():
    row = ('<tr><th class="table--primaryLink">hw8_math</th>'
           '<td class="submissionStatus"><div class="submissionStatus--score">'
           '67.0 / 76.0</div><div>1 Hour, 30 Minutes Late</div></td></tr>')
    res = web.import_gradescope(YAML, row, '', now=NOW)
    assert res['day_dict'] == {'hw8_math': 1}
    yaml_text = YAML.replace('grace_period_minutes: 60',
                             'grace_period_minutes: 120')
    res = web.import_gradescope(yaml_text, row, '', now=NOW)
    assert res['day_dict'] == {}


def test_refusals():
    res = web.import_gradescope(YAML, '', 'Dashboard\nnothing to see')
    assert not res['ok'] and 'no Gradescope assignments' in res['error']

    other = ('<tr><th class="table--primaryLink">lab1</th><td '
             'class="submissionStatus">3 / 4</td></tr>')
    res = web.import_gradescope(YAML, other, '')
    assert not res['ok'] and res['unmatched_page'] == ['lab1']

    res = web.import_gradescope('category: [', '', '')
    assert not res['ok']


def test_result_is_plain_data():
    res = web.import_gradescope(YAML, _html(STEM_LIST[0]), '', now=NOW)
    assert json.loads(json.dumps(res)) == res


def test_parse_date():
    when = gs_page.parse_date('2025-09-19 23:59:00 -0400')
    assert when == datetime.datetime(2025, 9, 20, 3, 59,
                                     tzinfo=datetime.timezone.utc)
    assert gs_page.parse_date('Sep 19 at 11:59PM') is None


VERSION_YAML = """category:
  weight:
    quiz: 100
  late_penalty:
    quiz:
      penalty_per_day: 0.1
assignments:
  exclude:
  - quiz1b
  - quiz1c
  - quiz2b
  - quiz9
  substitute:
    quiz1a: [quiz1b, quiz1c]
    quiz2a: [quiz2b]
  planned:
    quiz1a: 10
    quiz1b: 10
    quiz1c: 20
    quiz2a: 10
    quiz2b: 10
    quiz3: 10
    quiz9: 5
"""


def _rows(*cell_list):
    """Build a page of rows, each (name, status) or (name, status, late)."""
    out = []
    for name, status, *late in cell_list:
        late = f'<div>{late[0]}</div>' if late else ''
        out.append(f'<tr><th class="table--primaryLink">{name}</th><td '
                   f'class="submissionStatus"><div class="submissionStatus'
                   f'--score">{status}</div>{late}</td></tr>')
    return '<table>' + ''.join(out) + '</table>'


def test_another_version_fills_the_target():
    res = web.import_gradescope(VERSION_YAML, _rows(('quiz1b', '8 / 10')),
                                '', now=NOW)
    # boxes: quiz1a, quiz2a, quiz3 (quiz9 is excluded outright)
    assert res['ok'] and res['n_policy'] == 3
    assert res['score_dict'] == {'quiz1a': 8.0}
    assert res['merged'] == {'quiz1b': 'quiz1a'}
    assert res['matched'] == ['quiz1a']
    assert res['unmatched_page'] == []
    # the other versions are not missing; a question with none on the page is
    assert res['missing'] == ['quiz2a', 'quiz3', 'quiz9']


def test_the_best_version_wins_with_its_days_late():
    page = _rows(('quiz1a', '6 / 10'),
                 ('quiz1c', '18 / 20', '1 Day, 5 Hours Late'),
                 ('quiz1b', '8 / 10'))
    res = web.import_gradescope(VERSION_YAML, page, '', now=NOW)
    # quiz1c is scored out of 20 and rescaled into quiz1a's 10
    assert res['score_dict'] == {'quiz1a': 9.0}
    assert res['day_dict'] == {'quiz1a': 2}

    # a tie goes to the version with fewer days late
    page = _rows(('quiz1b', '9 / 10', '1 Day Late'), ('quiz1a', '9 / 10'))
    res = web.import_gradescope(VERSION_YAML, page, '', now=NOW)
    assert res['score_dict'] == {'quiz1a': 9.0} and res['day_dict'] == {}


def test_other_exclusions_are_as_before():
    res = web.import_gradescope(VERSION_YAML, _rows(('quiz9', '4 / 5')), '',
                                now=NOW)
    assert res['score_dict'] == {'quiz9': 4.0} and res['merged'] == {}


def test_a_merged_import_grades():
    sheet = web.student_sheet(VERSION_YAML)
    assert sheet['n_ass'] == 3
    res = web.import_gradescope(VERSION_YAML, _rows(('quiz2b', '7 / 10')),
                                '', now=NOW)
    out = web.what_if(sheet['csv'], VERSION_YAML,
                      json.dumps(res['score_dict']), name='you.csv')
    graded = web.grade(out['csv'], VERSION_YAML, 'you.csv', estimate=True)
    assert graded['ok'], graded['error']
    assert graded['student_list'][0]['mean'] == pytest.approx(.7)


# ------------------------------------------------- a page with version sets

VS_STEM = 'gs_dashboard_version_sets'
VS_YAML = (FIX / 'policy_version_sets.yaml').read_text()
# after quiz8's scores were out, before quiz9's
VS_NOW = '2026-12-02 12:00:00 -0500'


def test_version_set_rows_fill_their_label():
    """quiz8_q1 is the set's name, so it is the label's box: no merging."""
    res = web.import_gradescope(VS_YAML, _html(VS_STEM), '', now=VS_NOW)
    assert res['ok'] and res['n_policy'] == 32
    assert len(res['matched']) == 30
    assert res['score_dict']['quiz8_q1'] == 19.0
    assert res['score_dict']['quiz1_q2'] == 16.5
    assert res['merged'] == {} and res['unmatched_page'] == []

    # not yet on a student's page
    assert res['missing'] == ['quiz10_q1', 'quiz10_q2', 'quiz9_q1']
    assert res['day_dict'] == {}


def test_version_set_page_surveys():
    """Submitted but unscored is blank; past due, not handed in, is 0."""
    res = web.import_gradescope(VS_YAML, _html(VS_STEM), '', now=VS_NOW)
    assert res['zeroed'] == ['hw1_survey']
    assert res['score_dict']['hw1_survey'] == 0
    assert 'hw2_survey' in res['blank'] and 'hw2_survey' not in \
        res['score_dict']


def test_version_set_text_matches_html_but_dates():
    by_html = web.import_gradescope(VS_YAML, _html(VS_STEM), '', now=VS_NOW)
    by_text = web.import_gradescope(VS_YAML, '', _text(VS_STEM), now=VS_NOW)
    assert by_text['ok']
    del by_html['score_dict']['hw1_survey']
    assert by_text['score_dict'] == by_html['score_dict']
    assert by_text['zeroed'] == [] and 'hw1_survey' in by_text['blank']


def test_version_set_sheet_grades():
    """The import grades, and the survey override still gives full credit:
    the zeroed hw1_survey included."""
    sheet = web.student_sheet(VS_YAML)
    res = web.import_gradescope(VS_YAML, _html(VS_STEM), '', now=VS_NOW)
    out = web.what_if(sheet['csv'], VS_YAML, json.dumps(res['score_dict']),
                      json.dumps(res['day_dict']))
    assert out['ok'], out['error']
    graded = web.grade(out['csv'], VS_YAML, 'you.csv', estimate=True)
    assert graded['ok'], graded['error']
    cat = graded['student_list'][0]['cat_dict']
    assert cat['survey'] == 1
    # the best 2 puzzles: 8 and 7.5 of 10
    assert cat['puzzle'] == pytest.approx(.775)


def test_a_posted_policy_takes_later_work():
    """The posted policy, against the page as it will be at term's end:
    quiz10 under its set's name, a retake beating its quiz, a puzzle named
    after the policy was posted, one never handed in, and a row no category
    catches."""
    later = ('quiz10_q1\t\n18.0 / 20.0\n\t\nDec 08 at 9:00AM\n\n'
             'quiz3r_q1_retake\t\n19.0 / 20.0\n\t\nDec 15 at 9:00AM\n\n'
             'puzzle2_pond\t\n9.5 / 10.0\n\t\nDec 13 at 11:59PM\n\n'
             'puzzle2_pain\t\nNo Submission\n\t\nDec 13 at 11:59PM\n\n'
             'office_hours_poll\t\n1.0 / 1.0\n\t\nDec 01 at 11:59PM\n')
    text = _text(VS_STEM) + '\n' + later
    res = web.import_gradescope(VS_YAML, '', text, now=VS_NOW)
    assert res['ok']

    assert res['added'] == {'puzzle2_pond': 10.0}
    assert res['n_policy'] == 33
    assert res['score_dict']['quiz10_q1'] == 18.0
    assert res['merged'] == {'quiz3r_q1_retake': 'quiz3_q1'}
    assert res['score_dict']['quiz3_q1'] == 19.0
    assert 'puzzle2pain' not in res['score_dict']
    assert set(res['unmatched_page']) == {'puzzle2_pain', 'office_hours_poll'}

    sheet = web.student_sheet(VS_YAML)
    out = web.what_if(sheet['csv'], VS_YAML, json.dumps(res['score_dict']),
                      json.dumps(res['day_dict']),
                      point_json=json.dumps(res['added']))
    assert out['ok'], out['error']
    graded = web.grade(out['csv'], VS_YAML, 'you.csv', estimate=True)
    assert graded['ok'], graded['error']
    # the best 2 of 4 puzzles: 9.5 and 8 of 10
    assert graded['student_list'][0]['cat_dict']['puzzle'] == \
        pytest.approx(.875)
