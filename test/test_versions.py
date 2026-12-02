"""Tests for assignments/versions: versions of a question graded as one."""
import json
import pathlib
import random
import warnings

import pytest

from conftest import write_scope
from finalgrade import edit, student, web
from finalgrade.assign_list import match_pattern, resolve_versions
from finalgrade.check import build_report, render
from finalgrade.errors import PolicyError
from finalgrade.policy import Policy

FIX = pathlib.Path(__file__).parent / 'fixtures' / 'gradescope'

# quiz10a_q1 is here to be caught by a careless quiz1*: the digit guard
ASSIGN = {'Quiz1a_q1_bark': 20, 'Quiz1b_q1_bark2': 20, 'Quiz1a_q2_geom': 10,
          'Quiz1b_q2_geom2': 10, 'Quiz10a_q1_tree': 20, 'HW1': 10,
          'Quiz1_retake': 20}

# alice: b beats a, and b was late.  bob: only b.  carol: a submitted zero
# beats b not handed in.  dave: a tie, the one on time wins
STUDENT = [
    {'email': 'alice@u.edu', 'first': 'alice', 'last': 'a', 'sid': '1S',
     'scores': {'Quiz1a_q1_bark': 16, 'Quiz1b_q1_bark2': 18,
                'Quiz1a_q2_geom': 5, 'Quiz10a_q1_tree': 20, 'HW1': 10},
     'late': {'Quiz1b_q1_bark2': '48:00:00'}},
    {'email': 'bob@u.edu', 'first': 'bob', 'last': 'b', 'sid': '2S',
     'scores': {'Quiz1b_q1_bark2': 10, 'Quiz1b_q2_geom2': 10, 'HW1': 5,
                'Quiz1_retake': 20}},
    {'email': 'carol@u.edu', 'first': 'carol', 'last': 'c', 'sid': '3S',
     'scores': {'Quiz1a_q1_bark': 0, 'Quiz1a_q2_geom': 8, 'HW1': 7},
     'late': {'Quiz1a_q1_bark': '30:00:00'}},
    {'email': 'dave@u.edu', 'first': 'dave', 'last': 'd', 'sid': '4S',
     'scores': {'Quiz1a_q1_bark': 15, 'Quiz1b_q1_bark2': 15,
                'Quiz1b_q2_geom2': 6, 'HW1': 9},
     'late': {'Quiz1a_q1_bark': '48:00:00'}},
]

VERSIONS = ('assignments:\n  versions:\n'
            '    quiz1_q1: quiz1?_q1_*\n    quiz1_q2: quiz1?_q2_*\n')


@pytest.fixture
def f_scope(tmp_path):
    """The four-student csv above."""
    return write_scope(tmp_path / 'scope.csv', ASSIGN, STUDENT)


@pytest.fixture
def prepared(f_scope, write_policy):
    """Return a fn: policy yaml -> (gradebook, log, warnings)."""
    def _prepare(text):
        policy = Policy.from_file(write_policy(text))
        log = dict()
        with warnings.catch_warnings(record=True) as warn_list:
            warnings.simplefilter('always')
            gradebook, df_grade = policy(str(f_scope), log=log)
        return gradebook, log, [str(w.message) for w in warn_list]
    return _prepare


def refused(prepared, text, *fragment_tup):
    """Assert the policy is refused with every fragment in the message."""
    with pytest.raises(PolicyError) as e:
        prepared(text)
    for fragment in fragment_tup:
        assert fragment in str(e.value), str(e.value)
    return str(e.value)


class TestMatch:
    def test_whole_name(self):
        name_list = ['quiz1a_q1_x', 'xquiz1a_q1_x', 'quiz1a_q1']
        assert match_pattern('quiz1?_q1_*', name_list) == (['quiz1a_q1_x'],
                                                            [])

    def test_exact_name_without_wildcards(self):
        assert match_pattern('quiz1a', ['quiz1a', 'quiz1ab']) == (
            ['quiz1a'], [])

    def test_bracket(self):
        name_list = ['quiz1a_q1', 'quiz1b_q1', 'quiz1c_q1']
        assert match_pattern('quiz1[ab]_q1', name_list)[0] == name_list[:2]
        assert match_pattern('quiz1[!a]_q1', name_list)[0] == name_list[1:]

    def test_digit_guard(self):
        hit, digit = match_pattern('quiz1*_q1*', ['quiz1a_q1_x',
                                                  'quiz10a_q1_y'])
        assert hit == ['quiz1a_q1_x'] and digit == ['quiz10a_q1_y']
        assert match_pattern('quiz1?', ['quiz10'])[1] == ['quiz10']

    def test_resolve_is_pure(self):
        member_dict, warn_list = resolve_versions(
            {'q1': ['quiz1?_q1_*']}, ['quiz1a_q1_x', 'quiz1b_q1_y', 'hw1'])
        assert member_dict == {'q1': ['quiz1a_q1_x', 'quiz1b_q1_y']}
        assert warn_list == []


class TestBest:
    def test_best_percentage_and_the_winner_s_lateness(self, prepared):
        gradebook, _, _ = prepared(VERSIONS)
        perc = gradebook.df_perc['quiz1_q1']
        late = gradebook.df_late_minutes['quiz1_q1']

        assert perc['alice@u.edu'] == pytest.approx(.9)
        assert late['alice@u.edu'] == 48 * 60
        assert perc['bob@u.edu'] == pytest.approx(.5)
        # a submitted zero beats nothing handed in, and brings its lateness
        assert perc['carol@u.edu'] == 0
        assert late['carol@u.edu'] == 30 * 60
        assert gradebook.df_submit.at['carol@u.edu', 'quiz1_q1']
        # a tie goes to the version on time
        assert late['dave@u.edu'] == 0

    def test_members_are_gone(self, prepared):
        gradebook, _, _ = prepared(VERSIONS)
        assert 'quiz1a_q1_bark' not in gradebook.df_perc.columns
        assert gradebook.version_of['quiz1b_q2_geom2'] == 'quiz1_q2'
        assert gradebook.points['quiz1_q1'] == 20
        assert 'quiz10a_q1_tree' in gradebook.df_perc.columns

    def test_list_of_exact_names(self, prepared):
        gradebook, _, _ = prepared(
            'assignments:\n  versions:\n'
            '    q1: [quiz1a_q1_bark, quiz1b_q1_bark2]\n')
        assert gradebook.version_member_dict == {
            'q1': ['quiz1a_q1_bark', 'quiz1b_q1_bark2']}

    def test_category_matches_the_label(self, prepared):
        gradebook, _, _ = prepared(
            VERSIONS + 'category:\n  weight:\n    q1: 1\n')
        assert [a for a in gradebook.ass_list if 'q1' in a] == [
            'quiz10a_q1_tree', 'quiz1_q1']

    def test_log_line_only_for_two_versions_sat(self, prepared):
        _, log, _ = prepared(VERSIONS)
        line_list = [e['text'] for e in log.get('alice@u.edu', [])
                     if e['kind'] == 'versions']
        assert len(line_list) == 1 and 'quiz1b_q1_bark2' in line_list[0]
        assert not [e for e in log.get('bob@u.edu', [])
                    if e['kind'] == 'versions']


class TestRefuse:
    def test_pattern_matching_nothing(self, prepared):
        refused(prepared, 'assignments:\n  versions:\n    q9: quiz9?_*\n',
                'matches no assignment', 'assignments/planned')

    def test_exact_name_matching_nothing(self, prepared):
        refused(prepared, 'assignments:\n  versions:\n    q9: [quiz9a]\n',
                'the name quiz9a matches no assignment')

    def test_digit_guard(self, prepared):
        refused(prepared,
                "assignments:\n  versions:\n    quiz1_q1: 'quiz1*_q1*'\n",
                'quiz10a_q1_tree', 'quiz1?_q1_*')

    def test_overlap(self, prepared):
        refused(prepared, VERSIONS + '    q1a: quiz1a_*\n',
                'quiz1a_q1_bark matches both')

    def test_member_in_substitute(self, prepared):
        refused(prepared, VERSIONS + '  substitute:\n'
                '    quiz1a_q1_bark: [quiz1_retake]\n',
                'quiz1a_q1_bark (in quiz1_q1)')
        refused(prepared, VERSIONS + '  substitute:\n'
                '    quiz1_retake: [quiz1b_q1_bark2]\n',
                'quiz1b_q1_bark2 (in quiz1_q1)')

    def test_label_already_an_assignment(self, prepared):
        refused(prepared, 'assignments:\n  versions:\n    hw1: quiz1?_q1_*\n',
                'hw1 is already an assignment')

    def test_label_may_be_one_of_its_versions(self, prepared):
        gradebook, _, _ = prepared(
            'assignments:\n  versions:\n'
            '    quiz1a_q1_bark: [quiz1a_q1_bark, quiz1b_q1_bark2]\n')
        assert gradebook.df_perc.at['alice@u.edu', 'quiz1a_q1_bark'] == \
            pytest.approx(.9)

    def test_different_points(self, prepared):
        refused(prepared, 'assignments:\n  versions:\n    q: quiz1a_*\n',
                'different points', 'quiz1a_q1_bark 20', 'quiz1a_q2_geom 10')

    def test_label_with_a_wildcard(self, write_policy):
        with pytest.raises(PolicyError, match='holds a wildcard'):
            Policy.from_file(write_policy(
                "assignments:\n  versions:\n    'q*': quiz1?_q1_*\n"))

    def test_empty_entry(self, write_policy):
        with pytest.raises(PolicyError, match='must be a pattern'):
            Policy.from_file(write_policy(
                'assignments:\n  versions:\n    q1:\n'))

    def test_unquoted_pattern_says_quote_it(self, write_policy):
        with pytest.raises(PolicyError, match='needs quotes'):
            Policy.from_file(write_policy(
                'assignments:\n  versions:\n    q1: *_q1_*\n'))

    def test_group_of_one_warns(self, prepared):
        _, _, warn_list = prepared(
            'assignments:\n  versions:\n    q10: quiz10?_q1_*\n')
        assert any('has one version' in w for w in warn_list)

    def test_override_fragment_of_members_only(self, prepared):
        refused(prepared, VERSIONS + 'override:\n  everyone:\n    quiz1b: 1\n',
                'matches only versions', 'quiz1_q1, quiz1_q2')

    def test_extra_fragment_of_members_only(self, prepared):
        refused(prepared, VERSIONS + '  extra_credit: [quiz1b]\n',
                'matches only versions', 'quiz1_q1, quiz1_q2')


class TestNames:
    def test_override_after_combine(self, prepared):
        gradebook, _, _ = prepared(
            VERSIONS + 'override:\n  alice@u.edu:\n    quiz1_: 0\n')
        assert gradebook.df_perc.at['alice@u.edu', 'quiz1_q1'] == 0
        assert gradebook.df_perc.at['alice@u.edu', 'quiz1_q2'] == 0
        assert gradebook.df_perc.at['bob@u.edu', 'quiz1_q1'] == .5

    def test_override_by_alias(self, prepared):
        gradebook, _, _ = prepared(
            VERSIONS + 'override:\n  alice@u.edu:\n    quiz1a_q1_bark: 0\n')
        assert gradebook.df_perc.at['alice@u.edu', 'quiz1_q1'] == 0

    def test_waive_by_label_and_by_alias(self, prepared):
        for name in ('quiz1_q1', 'quiz1b_q1_bark2'):
            gradebook, _, _ = prepared(
                VERSIONS + f'waive:\n  alice@u.edu: {name}\n')
            assert gradebook.df_perc['quiz1_q1'].isna().sum() == 1
            assert gradebook.df_late_minutes.isna().at['alice@u.edu',
                                                       'quiz1_q1']

    def test_waive_late_by_alias(self, f_scope, write_policy):
        text = (VERSIONS + 'category:\n  weight:\n    quiz: 1\n    hw: 1\n'
                '  late_penalty:\n    quiz:\n      penalty_per_day: .1\n')
        policy = Policy.from_file(write_policy(text))
        _, late = policy(str(f_scope))
        policy = Policy.from_file(write_policy(
            text + 'waive_late:\n  alice@u.edu: quiz1b_q1_bark2\n'))
        _, forgiven = policy(str(f_scope))
        assert forgiven.at['alice@u.edu', 'mean'] > \
            late.at['alice@u.edu', 'mean']

    def test_max_by_alias(self, prepared):
        gradebook, _, _ = prepared(
            VERSIONS + 'max:\n  carol@u.edu:\n'
            '    quiz1a_q1_bark: quiz1_retake\n')
        assert gradebook.df_perc.at['carol@u.edu', 'quiz1_q1'] == 0
        gradebook, _, _ = prepared(
            VERSIONS + 'max:\n  bob@u.edu:\n'
            '    quiz1a_q1_bark: quiz1_retake\n')
        assert gradebook.df_perc.at['bob@u.edu', 'quiz1_q1'] == 1

    def test_extra_by_alias(self, prepared, f_scope, write_policy):
        policy = Policy.from_file(write_policy(
            VERSIONS + '  extra_credit: [quiz1a_q2_geom]\n'))
        report = build_report(policy, str(f_scope))
        assert report.ok, report.error_list
        assert [(a.section, a.label) for a in report.alias_list] == [
            ('extra_credit', 'quiz1_q2')]

    def test_exclude_a_member_warns_and_does_nothing(self, prepared):
        gradebook, _, warn_list = prepared(
            VERSIONS + '  exclude: [quiz1a_q1_bark]\n')
        assert 'quiz1_q1' in gradebook.df_perc.columns
        assert any('leaving it out does nothing' in w for w in warn_list)

    def test_exclude_a_fragment_of_members_warns(self, prepared):
        gradebook, _, warn_list = prepared(VERSIONS + '  exclude: [quiz1b]\n')
        assert {'quiz1_q1', 'quiz1_q2'} <= set(gradebook.df_perc.columns)
        assert any('leaves nothing out' in w for w in warn_list)

    def test_exclude_the_label(self, prepared):
        gradebook, _, _ = prepared(VERSIONS + '  exclude: [quiz1_q2]\n')
        assert 'quiz1_q2' not in gradebook.df_perc.columns

    def test_substitute_targeting_a_label(self, prepared):
        gradebook, _, _ = prepared(
            VERSIONS + '  substitute:\n    quiz1_q1: [quiz1_retake]\n'
            '  exclude: [quiz1_retake]\n')
        assert gradebook.df_perc.at['bob@u.edu', 'quiz1_q1'] == 1
        assert gradebook.df_perc.at['alice@u.edu', 'quiz1_q1'] == \
            pytest.approx(.9)


class TestPlanned:
    def test_label_planned_before_members(self, prepared):
        gradebook, _, _ = prepared(
            VERSIONS + '    quiz2_q1: quiz2?_q1_*\n'
            '  planned:\n    quiz2_q1: 20\n')
        assert gradebook.df_perc['quiz2_q1'].isna().all()
        assert 'quiz2_q1' in gradebook.planned_list

    def test_members_replace_the_planned_label(self, tmp_path,
                                               write_policy):
        assign = dict(ASSIGN, Quiz2a_q1_x=20, Quiz2b_q1_y=20)
        stud = [dict(s, scores=dict(s['scores'], Quiz2a_q1_x=10))
                for s in STUDENT]
        f_scope = write_scope(tmp_path / 's2.csv', assign, stud)
        policy = Policy.from_file(write_policy(
            VERSIONS + '    quiz2_q1: quiz2?_q1_*\n'
            '  planned:\n    quiz2_q1: 20\n'))
        gradebook, _ = policy(str(f_scope))
        assert 'quiz2_q1' not in gradebook.planned_list
        assert (gradebook.df_perc['quiz2_q1'] == .5).all()

    def test_keep_high_counts_groups(self, prepared, f_scope, write_policy):
        text = (VERSIONS + 'category:\n  weight:\n    quiz1_: 1\n'
                '    hw: 0\n    quiz10: 0\n'
                '  keep_high:\n    quiz1_: 1\n')
        policy = Policy.from_file(write_policy(text))
        _, df_grade = policy(str(f_scope))
        # bob: quiz1_q1 50%, quiz1_q2 100%; the better question counts
        assert df_grade.at['bob@u.edu', 'mean'] == pytest.approx(1)

    def test_threshold_sees_the_group(self, prepared):
        # each q2 version alone is half the class, the group is three of four
        gradebook, _, _ = prepared(
            VERSIONS + '  exclude_complete_thresh: .6\n')
        assert 'quiz1_q2' in gradebook.df_perc.columns
        gradebook, _, _ = prepared('assignments:\n'
                                   '  exclude_complete_thresh: .6\n')
        assert 'quiz1a_q2_geom' not in gradebook.df_perc.columns


class TestCheck:
    def test_version_table(self, f_scope, write_policy):
        policy = Policy.from_file(write_policy(
            VERSIONS + 'waive:\n  alice@u.edu: quiz1a_q2_geom\n'))
        report = build_report(policy, str(f_scope))
        assert report.ok, report.error_list
        row = report.version_list[0]
        assert (row.label, row.member_list, row.points, row.n_complete) == (
            'quiz1_q1', ['quiz1a_q1_bark', 'quiz1b_q1_bark2'], 20, 3)
        text = render(report)
        assert 'version group' in text
        assert 'quiz1a_q1_bark, quiz1b_q1_bark2' in text
        assert 'waive for alice@u.edu: quiz1a_q2_geom stands for quiz1_q2' \
            in text
        assert 'quiz1a_q1_bark' not in [a.name for a in report.ass_list]
        assert [a.points for a in report.ass_list
                if a.name == 'quiz1_q1'] == [20]

    def test_excluded_label_keeps_its_points(self, f_scope, write_policy):
        policy = Policy.from_file(write_policy(
            VERSIONS + '  exclude: [quiz1_q2]\n'))
        report = build_report(policy, str(f_scope))
        assert [(a.name, a.points) for a in report.excluded_list] == [
            ('quiz1_q2', 10)]

    def test_error_is_reported(self, f_scope, write_policy):
        policy = Policy.from_file(write_policy(
            'assignments:\n  versions:\n    q9: quiz9?_*\n'))
        report = build_report(policy, str(f_scope))
        assert not report.ok
        assert 'matches no assignment' in report.error_list[0]


class TestPublic:
    @pytest.fixture
    def public(self, f_scope, write_policy):
        policy = Policy.from_file(write_policy(VERSIONS))
        return student.policy_text(policy, str(f_scope))

    def test_one_planned_label_per_group(self, public):
        data = edit.load(public)
        plan = data['assignments']['planned']
        assert plan['quiz1_q1'] == 20 and plan['quiz1_q2'] == 10
        assert not [a for a in plan if a.startswith('quiz1a')]
        assert data['assignments']['versions']['quiz1_q1'] == 'quiz1?_q1_*'

    def test_round_trip(self, public, tmp_path):
        f = tmp_path / 'pub.yaml'
        f.write_text(public)
        policy = Policy.from_file(f)
        assert policy.version_dict['quiz1_q1'] == ['quiz1?_q1_*']
        sheet = web.student_sheet(public)
        assert sheet['ok'], sheet['error']
        assert sheet['n_ass'] == 5

    def test_sheet_box_says_any_version(self, public):
        sheet = web.student_sheet(public)
        csv = web.what_if(sheet['csv'], public,
                          json.dumps({'quiz1_q1': 18}))['csv']
        res = web.grade(csv, public, 'you.csv', estimate=True)
        assert res['ok'], res['error']
        ass = {a['name']: a for a in res['student_list'][0]['ass_list']}
        assert ass['quiz1_q1']['also'] == ['quiz1?_q1_*']
        assert ass['quiz1_q1']['perc'] == pytest.approx(.9)
        assert ass['hw1']['also'] == []
        assert len(ass) == sheet['n_ass']


class TestImport:
    YAML = (FIX / 'policy_PUBLIC.yaml').read_text().replace(
        'assignments:\n',
        "assignments:\n  versions:\n    exam2: [exam2, 'exam_2makeup*']\n")
    NOW = '2025-12-01 00:00:00 -0500'

    def test_html(self):
        res = web.import_gradescope(
            self.YAML, (FIX / 'gs_dashboard_rendered.html').read_text(), '',
            now=self.NOW)
        assert res['ok'], res['error']
        assert res['score_dict']['exam2'] == 93.5
        assert res['unmatched_page'] == []
        assert res['merged']['exam_2makeup:problem2'] == 'exam2'

    def test_text(self):
        res = web.import_gradescope(
            self.YAML, '', (FIX / 'gs_dashboard_rendered.txt').read_text(),
            now=self.NOW)
        assert res['ok'], res['error']
        assert res['score_dict']['exam2'] == 93.5
        assert res['unmatched_page'] == []
        assert len(res['merged']) == 8


class TestEdit:
    def test_round_trip(self, write_policy):
        text = edit.apply('assignments:\n  exclude:\n', 'set_versions',
                          dict(label='quiz1_q1', pattern='*_q1_*'))
        assert "quiz1_q1: '*_q1_*'" in text
        policy = Policy.from_file(write_policy(text))
        assert policy.version_dict == {'quiz1_q1': ['*_q1_*']}

        text = edit.apply(text, 'set_versions',
                          dict(label='quiz1_q1', pattern='quiz1a, quiz1b'))
        policy = Policy.from_file(write_policy(text))
        assert policy.version_dict == {'quiz1_q1': ['quiz1a', 'quiz1b']}

        text = edit.apply(text, 'remove_versions', dict(label='quiz1_q1'))
        assert Policy.from_file(write_policy(text)).version_dict == {}

    def test_form_state(self):
        form = web.form_state(VERSIONS)
        assert form['version_list'] == [
            dict(label='quiz1_q1', pattern_list=['quiz1?_q1_*']),
            dict(label='quiz1_q2', pattern_list=['quiz1?_q2_*'])]

    def test_preview(self, f_scope):
        csv = f_scope.read_text()
        res = web.preview_versions(csv, '', 'quiz1_q1', 'quiz1?_q1_*')
        assert res['ok'] and res['member_list'] == [
            'quiz1a_q1_bark', 'quiz1b_q1_bark2']

        res = web.preview_versions(csv, '', 'quiz1_q1', 'quiz1*_q1*')
        assert not res['ok'] and res['digit_list'] == ['quiz10a_q1_tree']
        assert 'quiz1?_q1_*' in res['error']

        res = web.preview_versions(csv, VERSIONS, 'q', 'quiz1a_q1*')
        assert not res['ok'] and 'matches both' in res['error']

    def test_grade_table_rows_carry_versions(self, f_scope):
        res = web.grade(f_scope.read_text(), VERSIONS)
        assert res['ok'], res['error']
        row = {r['assignment']: r for r in res['row_list']}
        assert row['quiz1_q1']['versions'] == ['quiz1a_q1_bark',
                                               'quiz1b_q1_bark2']
        assert row['hw1']['versions'] == []


class TestCourseShaped:
    """A DS4400-shaped term: substitute + exclude, or versions, alike."""

    QUIZ_TUP = (('1', 'ab', 'bayes_bark', 'perceptron_geom'),
                ('2', 'ab', 'cov_match', 'cov_corr'),
                ('3', 'abc', 'regress_goat', 'knn_hot_sauce'),
                ('10', 'ab', 'lda_sensor', 'ward'))

    def _course(self, tmp_path):
        rng = random.Random(0)
        assign = {f'puzzle{n}': 10 for n in (1, 2, 3)}
        assign.update({f'hw{n}_survey': 1 for n in (1, 2, 3)})
        assign['example'] = 5
        version_list = []
        for num, letter_str, *topic_list in self.QUIZ_TUP:
            for q, topic in enumerate(topic_list, start=1):
                name_list = [f'quiz{num}{letter}_q{q}_{topic}{idx:02d}'
                             for idx, letter in enumerate(letter_str)]
                for name in name_list:
                    assign[name] = 20
                version_list.append((f'quiz{num}_q{q}', name_list))

        stud_list = []
        for idx in range(12):
            score = {a: rng.choice([0, 1]) for a in assign
                     if a.startswith('hw')}
            score.update({a: rng.randint(0, 10) for a in assign
                          if a.startswith('puzzle') and rng.random() < .6})
            for _, name_list in version_list:
                sat = rng.choice(name_list)
                score[sat] = rng.randint(5, 20)
                if rng.random() < .1:
                    # a retake of the same question in another version
                    score[rng.choice(name_list)] = rng.randint(5, 20)
            stud_list.append(dict(email=f's{idx}@u.edu', first=f's{idx}',
                                  last='x', sid=f'{idx}S', scores=score))
        f_scope = write_scope(tmp_path / 'course.csv', assign, stud_list)

        head = ('category:\n  weight:\n    quiz: 70\n    puzzle: 20\n'
                '    survey: 10\n  keep_high:\n    puzzle: 2\n'
                'assignments:\n')
        sub = head + '  exclude:\n  - example\n'
        sub += ''.join(f'  - {n}\n' for _, name_list in version_list
                       for n in name_list[1:])
        sub += '  substitute:\n' + ''.join(
            f'    {name_list[0]}: [{", ".join(name_list[1:])}]\n'
            for _, name_list in version_list)
        ver = head + '  exclude:\n  - example\n  versions:\n' + ''.join(
            f'    quiz{num}_q{q}: quiz{num}?_q{q}_*\n'
            for num, _, *topic_list in self.QUIZ_TUP
            for q in range(1, len(topic_list) + 1))
        return f_scope, sub, ver

    def test_grades_identically(self, tmp_path, write_policy):
        f_scope, sub, ver = self._course(tmp_path)
        _, df_sub = Policy.from_file(write_policy(sub, 'a.yaml'))(
            str(f_scope))
        _, df_ver = Policy.from_file(write_policy(ver, 'b.yaml'))(
            str(f_scope))
        col_list = ['mean', 'letter', 'mean_quiz', 'mean_puzzle',
                    'mean_survey']
        assert (df_sub[col_list] == df_ver[col_list]).all().all()

    def test_versions_of_quiz10_are_their_own(self, tmp_path, write_policy):
        f_scope, _, ver = self._course(tmp_path)
        gradebook, _ = Policy.from_file(write_policy(ver))(str(f_scope))
        member_dict = gradebook.version_member_dict
        assert member_dict['quiz1_q1'] == ['quiz1a_q1_bayes_bark00',
                                           'quiz1b_q1_bayes_bark01']
        assert all(m.startswith('quiz10') for m in member_dict['quiz10_q1'])
