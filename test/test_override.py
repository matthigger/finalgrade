"""Tests for override: a score imposed on one student, or on everyone."""
import json
import warnings

import pytest
from ruamel.yaml import YAML

from conftest import write_scope
from finalgrade import student, web
from finalgrade.check import build_report, render
from finalgrade.errors import PolicyError
from finalgrade.policy import KEY_TREE, Policy

yaml = YAML(typ='safe')

# hw1 and hw10 are both here on purpose: the substring footgun the docs name
pytestmark = pytest.mark.filterwarnings('ignore:hw1 prefixes hw10')

# survey1 is handed in by alice alone (25%), so a 0.5 completion threshold
# drops it unless an override fills it in.  quiz3 comes in two versions
ASSIGN = {'HW1': 10, 'HW10': 10, 'Quiz3a_q1': 20, 'Quiz3b_q1': 20,
          'Survey1': 1, 'Bonus': 5}

STUDENT = [
    {'email': 'alice@u.edu', 'first': 'alice', 'last': 'a', 'sid': '1S',
     'scores': {'HW1': 10, 'HW10': 8, 'Quiz3a_q1': 17, 'Survey1': 1,
                'Bonus': 5}},
    {'email': 'bob@u.edu', 'first': 'bob', 'last': 'b', 'sid': '2S',
     'scores': {'HW1': 6, 'HW10': 10, 'Quiz3b_q1': 18},
     'late': {'HW10': '48:00:00'}},
    {'email': 'carol@u.edu', 'first': 'carol', 'last': 'c', 'sid': '3S',
     'scores': {'HW1': 9, 'Quiz3a_q1': 10, 'Quiz3b_q1': 20}},
    {'email': 'dave@u.edu', 'first': 'dave', 'last': 'd', 'sid': '4S',
     'scores': {'HW1': 5, 'HW10': 5, 'Quiz3a_q1': 4}},
]

SUB = ('assignments:\n'
       '  substitute:\n    quiz3a_q1: [quiz3b_q1]\n'
       '  exclude: [quiz3b_q1]\n')


@pytest.fixture
def f_scope(tmp_path):
    """The four-student csv above."""
    return write_scope(tmp_path / 'scope.csv', ASSIGN, STUDENT)


@pytest.fixture
def prepared(f_scope, write_policy):
    """Return a fn: policy yaml -> (gradebook, log) after prepare()."""
    def _prepare(text):
        policy = Policy.from_file(write_policy(text))
        log = dict()
        gradebook, _ = policy(str(f_scope), log=log)
        return gradebook, log
    return _prepare


class TestScore:
    def test_a_zero_for_one_student(self, prepared):
        gradebook, log = prepared('override:\n  alice@u.edu:\n    hw1: 0\n')

        assert gradebook.df_perc.at['alice@u.edu', 'hw1'] == 0
        assert gradebook.df_perc.at['bob@u.edu', 'hw1'] == .6

    def test_a_fraction_of_max_points(self, prepared):
        gradebook, _ = prepared('override:\n  dave@u.edu:\n    hw1: .85\n')

        assert gradebook.df_perc.at['dave@u.edu', 'hw1'] == .85

    def test_submitted_and_on_time(self, prepared):
        gradebook, _ = prepared('override:\n  bob@u.edu:\n    hw10: 1\n')

        assert gradebook.df_late_minutes.at['bob@u.edu', 'hw10'] == 0
        assert gradebook.df_submit.at['bob@u.edu', 'hw10']

    def test_no_late_penalty_left(self, f_scope, write_policy):
        late = ('category:\n  weight:\n    hw: 50\n    quiz: 20\n'
                '    survey: 20\n    bonus: 10\n'
                '  late_penalty:\n    hw:\n      penalty_per_day: .1\n')
        f_on = write_policy(late + 'override:\n  bob@u.edu:\n    hw10: 1\n',
                            name='on.yaml')
        f_off = write_policy(late, name='off.yaml')

        _, df_on = Policy.from_file(f_on)(str(f_scope))
        _, df_off = Policy.from_file(f_off)(str(f_scope))

        assert df_on.at['bob@u.edu', 'mean_hw'] == pytest.approx(.8)
        assert df_off.at['bob@u.edu', 'mean_hw'] < .8

    def test_logged_like_a_waiver(self, prepared):
        _, log = prepared('override:\n  alice@u.edu:\n    quiz3a: 0\n')

        assert log['alice@u.edu'] == [dict(
            kind='override',
            text='quiz3a_q1 set to 0% by override (was 85%)')]

    def test_email_matched_by_prefix(self, prepared):
        gradebook, _ = prepared(
            'override:\n  alice@husky.u.edu:\n    hw1: 0\n')

        assert gradebook.df_perc.at['alice@u.edu', 'hw1'] == 0


class TestName:
    def test_a_fragment_covers_every_version(self, prepared):
        gradebook, _ = prepared('override:\n  carol@u.edu:\n    quiz3: 0\n')

        assert gradebook.df_perc.at['carol@u.edu', 'quiz3a_q1'] == 0
        assert gradebook.df_perc.at['carol@u.edu', 'quiz3b_q1'] == 0

    def test_hw1_also_catches_hw10(self, prepared):
        """The documented footgun: substring matching, as exclude does."""
        gradebook, _ = prepared('override:\n  alice@u.edu:\n    hw1: 0\n')

        assert gradebook.df_perc.at['alice@u.edu', 'hw10'] == 0

    def test_matching_nothing_is_refused(self, prepared):
        with pytest.raises(PolicyError, match='quiz9.*closest'):
            prepared('override:\n  alice@u.edu:\n    quiz9_q1: 0\n')

    def test_two_scores_for_one_assignment_are_refused(self, prepared):
        with pytest.raises(PolicyError, match='two scores'):
            prepared('override:\n  alice@u.edu:\n    hw: 0\n    hw1: 1\n')

    def test_two_names_agreeing_is_fine(self, prepared):
        gradebook, _ = prepared(
            'override:\n  alice@u.edu:\n    hw: 0\n    hw1: 0\n')

        assert gradebook.df_perc.at['alice@u.edu', 'hw1'] == 0


class TestValue:
    def test_above_one_suggests_the_fraction(self, prepared):
        with pytest.raises(PolicyError, match='did you mean 0.85'):
            prepared('override:\n  alice@u.edu:\n    hw1: 85\n')

    def test_extra_credit_may_pass_one(self, prepared):
        gradebook, _ = prepared('assignments:\n  extra_credit: [bonus]\n'
                                'override:\n  bob@u.edu:\n    bonus: 1.2\n')

        assert gradebook.df_perc.at['bob@u.edu', 'bonus'] == 1.2

    @pytest.mark.parametrize('val', ['-.1', '"85%"', 'true', '[1]'])
    def test_not_a_fraction_is_refused(self, write_policy, val):
        with pytest.raises(PolicyError, match='fraction'):
            Policy.from_file(write_policy(
                f'override:\n  alice@u.edu:\n    hw1: {val}\n'))

    def test_a_scalar_where_a_section_belongs(self, write_policy):
        with pytest.raises(PolicyError, match='override/alice'):
            Policy.from_file(write_policy('override:\n  alice@u.edu: 0\n'))


class TestOrder:
    def test_every_version_zeroed_stays_zero(self, prepared):
        gradebook, _ = prepared(
            SUB + 'override:\n  carol@u.edu:\n    quiz3: 0\n')

        assert gradebook.df_perc.at['carol@u.edu', 'quiz3a_q1'] == 0

    def test_one_version_zeroed_is_undone_by_substitute(self, prepared):
        """Why the docs say to override every version."""
        gradebook, _ = prepared(
            SUB + 'override:\n  carol@u.edu:\n    quiz3a: 0\n')

        assert gradebook.df_perc.at['carol@u.edu', 'quiz3a_q1'] == 1

    def test_full_credit_survives_the_threshold(self, prepared):
        thresh = 'assignments:\n  exclude_complete_thresh: .5\n'
        gradebook, _ = prepared(thresh)
        assert 'survey1' not in gradebook.ass_list

        gradebook, _ = prepared(
            thresh + 'override:\n  everyone:\n    survey: 1\n')
        assert (gradebook.df_perc['survey1'] == 1).all()

    def test_a_student_beats_everyone(self, prepared):
        gradebook, _ = prepared('override:\n'
                                '  dave@u.edu:\n    survey: 0\n'
                                '  everyone:\n    survey: 1\n')

        assert gradebook.df_perc.at['dave@u.edu', 'survey1'] == 0
        assert gradebook.df_perc.at['bob@u.edu', 'survey1'] == 1

    def test_waive_beats_both(self, prepared):
        gradebook, log = prepared('override:\n'
                                  '  everyone:\n    survey: 1\n'
                                  '  bob@u.edu:\n    survey: .5\n'
                                  'waive:\n  bob@u.edu: survey1\n'
                                  '  carol@u.edu: survey1\n')

        assert gradebook.df_perc[['survey1']].isna().sum().item() == 2
        assert gradebook.df_perc.at['alice@u.edu', 'survey1'] == 1

    def test_everyone_logs_only_a_change(self, prepared):
        """Alice already had full marks on the survey."""
        _, log = prepared('override:\n  everyone:\n    survey: 1\n')

        assert 'alice@u.edu' not in log
        assert log['bob@u.edu'][0]['text'] == \
            'survey1 set to 100% by override (was 0%)'

    def test_everyone_filling_a_blank_is_not_logged(self, prepared):
        """A planned survey is blank for all; filling it changes nothing."""
        gradebook, log = prepared('assignments:\n  planned:\n'
                                  '    survey2: 1\n'
                                  'override:\n  everyone:\n    survey: 1\n')

        assert gradebook.df_perc['survey2'].eq(1).all()
        assert not any('survey2' in e['text']
                       for e_list in log.values() for e in e_list)


class TestEmail:
    def test_an_unknown_student_is_refused(self, prepared):
        with pytest.raises(PolicyError, match='zed@u.edu in override'):
            prepared('override:\n  zed@u.edu:\n    hw1: 0\n')

    def test_everyone_is_not_an_email(self, write_policy):
        policy = Policy.from_file(
            write_policy('override:\n  Everyone:\n    survey: 1\n'))

        assert list(policy.override_dict) == ['everyone']
        assert not list(policy.iter_email())

    def test_everyone_is_the_graded_students(self, prepared):
        gradebook, _ = prepared('email_list: [alice@u.edu, bob@u.edu]\n'
                                'override:\n  everyone:\n    survey: 1\n'
                                '  carol@u.edu:\n    hw1: 0\n')

        assert list(gradebook.df_perc.index) == ['alice@u.edu', 'bob@u.edu']
        assert (gradebook.df_perc['survey1'] == 1).all()


class TestKey:
    def test_registered(self):
        assert 'override' in KEY_TREE

    def test_a_misspelling_is_caught(self, write_policy):
        with pytest.raises(PolicyError, match='did you mean "override"'):
            Policy.from_file(write_policy(
                'overide:\n  alice@u.edu:\n    hw1: 0\n'))

    def test_wrong_shape_is_refused(self, write_policy):
        with pytest.raises(PolicyError, match='override'):
            Policy.from_file(write_policy('override:\n  - alice@u.edu\n'))


class TestCheck:
    def test_lists_what_each_override_hit(self, f_scope, write_policy):
        policy = Policy.from_file(write_policy(
            'override:\n  everyone:\n    survey: 1\n'
            '  alice@u.edu:\n    hw1: 0\n'))
        report = build_report(policy, f_scope)

        assert report.ok
        hit_dict = {(row.who, row.name): row.ass_list
                    for row in report.override_list}
        assert hit_dict == {('everyone', 'survey'): ['survey1'],
                            ('alice@u.edu', 'hw1'): ['hw1', 'hw10']}
        assert 'hw1, hw10' in render(report)

    def test_a_miss_is_an_error_not_a_crash(self, f_scope, write_policy):
        policy = Policy.from_file(write_policy(
            'override:\n  alice@u.edu:\n    quiz9: 0\n'))
        report = build_report(policy, f_scope)

        assert not report.ok
        assert any('quiz9' in s for s in report.error_list)


YAML_PUBLIC = """\
category:
  weight:
    hw: 50
    survey: 50
override:
  everyone:
    survey: 1
  alice@u.edu:
    hw1: 0
"""


class TestPublicCopy:
    def test_everyone_kept_a_student_dropped(self, f_scope, write_policy):
        policy = Policy.from_file(write_policy(YAML_PUBLIC))
        data = yaml.load(student.policy_text(policy, f_scope))

        assert data['override'] == {'everyone': {'survey': 1}}
        assert 'alice' not in student.policy_text(policy, f_scope)

    def test_only_student_entries_leaves_no_section(self, write_policy):
        policy = Policy.from_file(write_policy(
            'override:\n  alice@u.edu:\n    hw1: 0\n'))
        data = yaml.load(student.policy_text(policy)) or {}

        assert 'override' not in data

    def test_a_students_sheet_gets_the_full_credit(self, f_scope,
                                                   write_policy, tmp_path):
        policy = Policy.from_file(write_policy(YAML_PUBLIC))
        f_public = tmp_path / 'public.yaml'
        f_public.write_text(student.policy_text(policy, f_scope))
        f_sheet = tmp_path / 'sheet.csv'
        f_sheet.write_text(student.blank_csv())

        with warnings.catch_warnings():
            warnings.simplefilter('ignore')
            _, df_grade = Policy.from_file(f_public)(str(f_sheet))

        assert df_grade['mean_survey'].item() == 1


class TestBrowser:
    @pytest.fixture
    def csv_text(self, f_scope):
        return f_scope.read_text()

    def test_form_state(self):
        state = web.form_state(YAML_PUBLIC)

        assert state['ok']
        assert json.dumps(state)

    def test_check_policy(self, csv_text):
        rep = web.check_policy(csv_text, YAML_PUBLIC)

        assert rep['ok']
        assert json.dumps(rep)
        assert {row['who'] for row in rep['override_list']} == \
            {'everyone', 'alice@u.edu'}

    def test_grade(self, csv_text):
        out = web.grade(csv_text, YAML_PUBLIC)

        assert out['ok'], out['error']
        assert json.dumps(out)
        row = next(s for s in out['student_list']
                   if s['email'] == 'alice@u.edu')
        assert any(e['kind'] == 'override' for e in row['log_list'])

    def test_an_unrelated_edit_keeps_the_section(self):
        out = web.edit_policy(YAML_PUBLIC, 'set_weight',
                              json.dumps(dict(cat='hw', weight=70)))

        assert out['ok']
        data = yaml.load(out['yaml'])
        assert data['category']['weight']['hw'] == 70
        assert data['override'] == yaml.load(YAML_PUBLIC)['override']

    def test_student_policy(self, csv_text):
        out = web.student_policy(csv_text, YAML_PUBLIC)

        assert 'alice' not in json.dumps(out)
