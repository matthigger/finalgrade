import pathlib
import re
import shutil
from dataclasses import dataclass, field
from datetime import datetime

from ruamel.yaml import YAML

from .assign_list import normalize, resolve_versions, WILDCARD_SET
from .errors import PolicyError
from .gradebook import EVERYONE, Gradebook

F_POLICY_DEFAULT = (pathlib.Path(__file__).parent / 'policy.yaml').resolve()

# what a new policy is called where the user will see it.  PRIVATE because it
# names students -- who is waived from what, whose late day bank is larger,
# and why -- so it is the one file here that must not be handed out.  its
# public half is written by `finalgrade student`, as policy_PUBLIC.yaml
NAME_PRIVATE = 'policy_PRIVATE.yaml'
NAME_PUBLIC = 'policy_PUBLIC.yaml'

# what earlier versions seeded.  still read when it is there, so that a course
# part way through a term is not asked to rename anything
NAME_LEGACY = 'policy.yaml'
yaml = YAML(typ='safe')

# each attribute below corresponds to one section of the yaml file.  keeping
# the two in one table (rather than spelling the mapping out in from_file)
# is what stops an attribute from being silently dropped when a new one is
# added -- which has been the cause of more than one bug here.
YAML_KEY_DICT = {
    'cat_weight_dict': ('category', 'weight'),
    'cat_drop_dict': ('category', 'drop_low'),
    'cat_keep_dict': ('category', 'keep_high'),
    'cat_late_dict': ('category', 'late_penalty'),
    'remove_list': ('assignments', 'exclude'),
    'sub_dict': ('assignments', 'substitute'),
    'version_dict': ('assignments', 'versions'),
    'plan_dict': ('assignments', 'planned'),
    'extra_list': ('assignments', 'extra_credit'),
    'exclude_complete_thresh': ('assignments', 'exclude_complete_thresh'),
    'max_dict': ('max',),
    'override_dict': ('override',),
    'waive_dict': ('waive',),
    'late_waive_dict': ('waive_late',),
    'grade_thresh': ('grade_thresh',),
    'email_list': ('email_list',),
    'note_dict': ('note',),
}

# what a late_penalty entry may say.  these are passed straight through as
# keyword arguments, so an unknown one used to reach python as a TypeError
LATE_KEY_TUP = ('penalty_per_day', 'excuse_day', 'excuse_day_offset',
                'grace_period_minutes')


def _key_tree():
    """ the shape a policy file may have, as nested dicts

    Derived from YAML_KEY_DICT rather than written out again, so a new
    section can't be added in one place and rejected as unknown in the
    other.  A leaf is None: everything below it is the user's own names
    (categories, emails, thresholds), not keywords.
    """
    tree = dict()
    for key_tup in YAML_KEY_DICT.values():
        node = tree
        for key in key_tup[:-1]:
            node = node.setdefault(key, dict())
        node.setdefault(key_tup[-1], None)

    # one level deeper than the table goes: each category's late penalty
    tree['category']['late_penalty'] = {'*': dict.fromkeys(LATE_KEY_TUP)}

    return tree


KEY_TREE = _key_tree()


def _find_problem(d, tree, path=()):
    """ every setting in d that the schema has no place for

    A misspelled key is the quietest failure this policy has: nothing reads
    it, so `late_penalty123` is not a late penalty misapplied, it is a late
    penalty silently not applied at all.

    Args:
        d (dict): a policy file, or a section of one
        tree (dict): the shape it may have.  a None value is a leaf, whose
            contents are the user's own names; a '*' key means every key
            here is a user's name, whose *value* is checked against it
        path (tuple): where in the file d came from

    Returns:
        problem_list (list): messages, one per problem
    """
    import difflib

    problem_list = []
    for key, val in d.items():
        where = '/'.join(path) or 'the top level'

        if '*' in tree:
            # a name the user chose (a category, a student), not a keyword
            sub = tree['*']
        elif key in tree:
            sub = tree[key]
        else:
            known_list = sorted(str(k) for k in tree if k != '*')
            near_list = difflib.get_close_matches(str(key), known_list, n=1)
            hint = f', did you mean "{near_list[0]}"?' if near_list else ''
            problem_list.append(
                f'"{key}" under {where} is not a setting{hint}\n'
                f'    known here: {", ".join(known_list)}')
            continue

        if not isinstance(sub, dict):
            # a leaf: below here are the user's own names, not keywords
            continue

        if isinstance(val, dict):
            problem_list += _find_problem(val, sub, path + (str(key),))
        elif val is not None:
            problem_list.append(
                f'"{key}" under {where} should be a section with settings '
                f'indented below it, not {val!r}')

    return problem_list


# a value starting with * is a yaml alias, and one starting with [ that goes
# on past its ] is a broken flow list: both are patterns that needed quotes
RE_UNQUOTED = re.compile(r'(?::|^\s*-)\s+(\*|\[[^\]\n]*\]\S)', re.M)


def _quote_hint(f_policy):
    """Return a hint when a parse failure looks like an unquoted pattern."""
    try:
        text = pathlib.Path(f_policy).read_text()
    except OSError:
        return ''
    if not RE_UNQUOTED.search(text):
        return ''
    return ('\n  a pattern starting with *, ? or [ needs quotes in yaml, '
            'e.g. quiz1_q1: "*_q1_*"')


def check_key(d):
    """ raises unless every setting in d is one this package reads

    Args:
        d (dict): a loaded policy file
    """
    problem_list = _find_problem(d, KEY_TREE)
    if problem_list:
        raise PolicyError(
            'policy has settings that nothing reads, so they would do '
            'nothing at all:\n  ' + '\n  '.join(problem_list))


# what each section has to be when it is given at all.  a section of the
# wrong shape used to be read anyway: `exclude: hw2` is a string, and
# iterating a string gives its letters, so it excluded every assignment
# whose name contains an h, a w or a 2
SECTION_TYPE_DICT = {
    'cat_weight_dict': dict, 'cat_drop_dict': dict, 'cat_keep_dict': dict,
    'cat_late_dict': dict, 'sub_dict': dict, 'waive_dict': dict,
    'late_waive_dict': dict, 'grade_thresh': dict, 'remove_list': list,
    'email_list': list, 'plan_dict': dict, 'max_dict': dict,
    'extra_list': list, 'note_dict': dict, 'override_dict': dict,
    'version_dict': dict,
}

SECTION_SHAPE_DICT = {
    dict: "a section of 'name: value' lines indented below it",
    list: "a list, one '- item' per line",
}


@dataclass
class Policy:
    """ grading policy: what counts, how much, and for whom

    Attribute names mirror the yaml sections via YAML_KEY_DICT.
    """
    cat_weight_dict: dict = field(default_factory=dict)
    cat_drop_dict: dict = field(default_factory=dict)
    cat_keep_dict: dict = field(default_factory=dict)
    remove_list: list = field(default_factory=list)
    sub_dict: dict = field(default_factory=dict)
    # label -> [pattern, ...]: versions of one question graded as one
    version_dict: dict = field(default_factory=dict)
    plan_dict: dict = field(default_factory=dict)
    extra_list: list = field(default_factory=list)
    max_dict: dict = field(default_factory=dict)
    override_dict: dict = field(default_factory=dict)
    waive_dict: dict = field(default_factory=dict)
    email_list: list = field(default_factory=list)
    cat_late_dict: dict = field(default_factory=dict)
    exclude_complete_thresh: float = 0
    grade_thresh: dict = None
    late_waive_dict: dict = field(default_factory=dict)

    # why a student's grade was adjusted, in the instructor's own words.
    # nothing here changes a grade -- it is here so that the reason lives
    # next to the adjustment instead of in an email nobody can find in may
    note_dict: dict = field(default_factory=dict)

    # yaml gives None for an empty section; normalize that to an empty
    # container so that every attribute has a predictable type
    EMPTY_DICT_TUP = ('cat_weight_dict', 'cat_drop_dict', 'cat_keep_dict',
                      'sub_dict', 'waive_dict', 'cat_late_dict',
                      'late_waive_dict', 'plan_dict', 'max_dict', 'note_dict',
                      'override_dict', 'version_dict')
    EMPTY_LIST_TUP = ('remove_list', 'email_list', 'extra_list')

    def __post_init__(self):
        for name in self.EMPTY_DICT_TUP:
            if getattr(self, name) is None:
                setattr(self, name, dict())
        for name in self.EMPTY_LIST_TUP:
            if getattr(self, name) is None:
                setattr(self, name, list())
        if self.exclude_complete_thresh is None:
            self.exclude_complete_thresh = 0

        self._check_section_type()
        self._normalize()

    def _check_section_type(self):
        """ raises unless each section is the shape its reader expects

        A single string where a list belongs is accepted and split on
        commas, the way `waive` already accepts "hw1, hw2" -- iterating it
        as written would silently exclude assignments a letter at a time.
        """
        for name in self.EMPTY_LIST_TUP:
            val = getattr(self, name)
            if isinstance(val, str):
                setattr(self, name, [s.strip() for s in val.split(',')
                                     if s.strip()])

        for name, want in SECTION_TYPE_DICT.items():
            val = getattr(self, name)
            if val is None or isinstance(val, want):
                continue
            raise PolicyError(
                f'{"/".join(YAML_KEY_DICT[name])} must be '
                f'{SECTION_SHAPE_DICT[want]}, got {val!r}')

    @staticmethod
    def _parse_waive_value(a_list, email, field_name):
        """Parse a waive value (str or list) into a list of normalized names.

        Handles:
          - comma-separated string: "hw1, hw2"
          - YAML list: [hw1, hw2]
          - None / empty string: warns and returns empty list
        """
        from warnings import warn
        if a_list is None or (isinstance(a_list, str) and not a_list.strip()):
            warn(f'{field_name}: empty assignment list for {email} (ignored)')
            return []
        if isinstance(a_list, list):
            return [normalize(a) for a in a_list if a]
        return [normalize(a) for a in str(a_list).split(',') if a.strip()]

    def _parse_override(self, score_dict, who):
        """Parse one override entry into {normalized name: fraction}.

        Only what needs no gradebook is checked here: a score above 1 is
        refused later, since extra credit may pass 1 and which assignments
        are extra credit depends on the gradebook.

        Args:
            score_dict (dict | None): assignment name -> fraction of max
                points, as written
            who (str): the email or EVERYONE it is under, for messages

        Returns:
            perc_dict (dict): normalized name -> fraction
        """
        from warnings import warn
        if score_dict is None:
            warn(f'override: empty section for {who} (ignored)')
            return dict()
        if not isinstance(score_dict, dict):
            raise PolicyError(
                f'override/{who} must be a section of \'assignment: score\' '
                f'lines indented below it, got {score_dict!r}')

        perc_dict = dict()
        for name, perc in score_dict.items():
            if not self._is_number(perc) or perc < 0:
                raise PolicyError(
                    f'override for {who}: {name} must be a fraction of its '
                    f'max points, 0 to 1 (1 is full credit), got {perc!r}')
            perc_dict[normalize(str(name))] = float(perc)
        return perc_dict

    @staticmethod
    def _parse_versions(label, val):
        """Parse one versions entry into a list of normalized patterns.

        Args:
            label (str): the group's label, as written
            val (str | list | None): a pattern or exact name, or a list

        Returns:
            pattern_list (list): normalized patterns, at least one
        """
        if isinstance(val, str):
            val = [val]
        if not isinstance(val, list) or not val \
                or not all(isinstance(v, str) and v.strip() for v in val):
            raise PolicyError(
                f'assignments/versions/{label} must be a pattern (quiz1?_q1_*'
                f'), an assignment name, or a list of them, got {val!r}')
        bad = sorted(c for c in WILDCARD_SET if c in str(label))
        if bad:
            raise PolicyError(
                f'assignments/versions: the label {label} holds a wildcard '
                f'({"".join(bad)}).  the label is the one name the versions '
                f'are graded under, so it is written out; the pattern goes '
                f'on the right')
        return [normalize(v) for v in val]

    def _normalize(self):
        """Normalizes category/assignment names and validates policy values."""
        from warnings import warn

        # normalize assignment names in category dicts
        self.cat_weight_dict = {normalize(c): w
                                for c, w in self.cat_weight_dict.items()}

        self.cat_drop_dict = {normalize(c): d
                              for c, d in self.cat_drop_dict.items()}

        self.cat_keep_dict = {normalize(c): k
                              for c, k in self.cat_keep_dict.items()}

        self.remove_list = [normalize(a) for a in self.remove_list]

        self.extra_list = [normalize(a) for a in self.extra_list]

        self.sub_dict = {normalize(s0): list(map(normalize, s1_list))
                         for s0, s1_list in self.sub_dict.items()}

        self.plan_dict = {normalize(a): p
                          for a, p in self.plan_dict.items()}

        self.version_dict = {
            normalize(str(label)): self._parse_versions(label, val)
            for label, val in self.version_dict.items()}

        self.max_dict = {
            email.lower(): {
                normalize(target): self._parse_waive_value(
                    src, email, 'max')
                for target, src in (target_dict or {}).items()}
            for email, target_dict in self.max_dict.items()}
        self.max_dict = {k: v for k, v in self.max_dict.items() if v}

        self.waive_dict = {
            email.lower(): self._parse_waive_value(a_list, email, 'waive')
            for email, a_list in self.waive_dict.items()
        }
        # drop entries that ended up empty
        self.waive_dict = {k: v for k, v in self.waive_dict.items() if v}

        self.override_dict = {
            str(who).lower(): self._parse_override(score_dict, who)
            for who, score_dict in self.override_dict.items()}
        self.override_dict = {k: v for k, v in self.override_dict.items()
                              if v}

        self.cat_late_dict = {normalize(c): l
                              for c, l in self.cat_late_dict.items()}

        # lowercase email keys inside excuse_day_offset
        for cat, d in self.cat_late_dict.items():
            if isinstance(d, dict) and 'excuse_day_offset' in d:
                offset = d['excuse_day_offset']
                if isinstance(offset, dict):
                    d['excuse_day_offset'] = {
                        e.lower(): v for e, v in offset.items()}

        self.late_waive_dict = {
            email.lower(): self._parse_waive_value(
                a_list, email, 'waive_late')
            for email, a_list in self.late_waive_dict.items()
        }
        self.late_waive_dict = {k: v for k, v in self.late_waive_dict.items()
                                if v}

        # lowercase email list entries
        self.email_list = [e.lower() for e in self.email_list]

        # a note is free text: kept as written, on a student whose address
        # is matched the same way every other section's is
        self.note_dict = {email.lower(): str(note)
                          for email, note in self.note_dict.items()
                          if str(note).strip()}

        self._validate()

    @staticmethod
    def _is_number(x):
        """ bool is an int subclass, but never a meaningful weight / count """
        return not isinstance(x, bool) and isinstance(x, (int, float))

    def _check_category_keys(self, d, field_name):
        """ raises unless every category in d also has a weight

        a category with no weight is never visited when averaging, so an
        entry here would otherwise be silently ignored.
        """
        if not d:
            return
        unknown_set = set(d.keys()) - set(self.cat_weight_dict.keys())
        if unknown_set:
            known = ', '.join(sorted(self.cat_weight_dict)) or '<none given>'
            raise PolicyError(
                f'{field_name} category has no entry in category/weight: '
                f'{", ".join(sorted(unknown_set))}.  '
                f'weighted categories are: {known}')

    def _validate_grade_thresh(self):
        for thresh, letter in self.grade_thresh.items():
            if not self._is_number(thresh):
                raise PolicyError(
                    f'grade_thresh keys must be numbers, got {thresh!r} '
                    f'for "{letter}"')
            if not 0 <= thresh <= 1:
                raise PolicyError(
                    f'grade_thresh must be a fraction between 0 and 1, got '
                    f'{thresh!r} for "{letter}" (write .93 rather than 93)')

        if self.grade_thresh and min(self.grade_thresh) > 0:
            raise PolicyError(
                'grade_thresh needs an entry at 0 so that every grade maps '
                f'to a letter, lowest given is {min(self.grade_thresh)}')

    def _validate_late(self):
        """ validates each late_penalty block against get_late_penalty()

        penalty_per_day is a fraction like every other rate in this file, so
        "15" meaning 15% is a hundredfold penalty: enough to zero a class off
        a single day of lateness.  check_key() reads the key names here;
        these are the values behind them.
        """
        where = '/'.join(YAML_KEY_DICT['cat_late_dict'])
        for cat, late_dict in self.cat_late_dict.items():
            if not isinstance(late_dict, dict):
                raise PolicyError(
                    f'{where}/{cat} must be a section with '
                    f'{", ".join(LATE_KEY_TUP)} indented below it, got '
                    f'{late_dict!r}')

            # a block with no rate applies no penalty, so it reads as a
            # policy that was set and did nothing
            if 'penalty_per_day' not in late_dict:
                raise PolicyError(
                    f'{where}/{cat} needs a penalty_per_day, got only '
                    f'{", ".join(sorted(late_dict)) or "an empty section"}')

            penalty = late_dict['penalty_per_day']
            if not self._is_number(penalty) or not 0 <= penalty <= 1:
                raise PolicyError(
                    f'penalty_per_day must be a fraction between 0 and 1, '
                    f'got {penalty!r} for "{cat}" (write .15 rather than 15)')

            for key in ('excuse_day', 'grace_period_minutes'):
                val = late_dict.get(key)
                if val is not None and (not self._is_number(val) or val < 0):
                    raise PolicyError(
                        f'{key} must be a non-negative number, got {val!r} '
                        f'for "{cat}"')

            offset_dict = late_dict.get('excuse_day_offset')
            if offset_dict is None:
                continue
            if not isinstance(offset_dict, dict):
                raise PolicyError(
                    f'excuse_day_offset must map an email to a number of '
                    f'days, got {offset_dict!r} for "{cat}"')
            for email, offset in offset_dict.items():
                if not self._is_number(offset):
                    raise PolicyError(
                        f'excuse_day_offset must be a number of days, got '
                        f'{offset!r} for {email} in "{cat}"')

    def _validate(self):
        """ validates policy values against each other (no gradebook needed)
        """
        # category weights: non-negative numbers, not all zero
        for cat, w in self.cat_weight_dict.items():
            if not self._is_number(w) or w < 0:
                raise PolicyError(
                    f'category weight must be a non-negative number, '
                    f'got {w!r} for "{cat}"')
        if self.cat_weight_dict and sum(self.cat_weight_dict.values()) <= 0:
            raise PolicyError(
                'at least one category weight must be positive, got all '
                f'zero: {self.cat_weight_dict}')

        # a planned assignment is worth points like any other
        for ass, points in self.plan_dict.items():
            if not self._is_number(points) or points <= 0:
                raise PolicyError(
                    f'a planned assignment needs a positive max points, '
                    f'got {points!r} for "{ass}"')

        # drop / keep counts are non-negative integers
        for name in ('cat_drop_dict', 'cat_keep_dict'):
            where = YAML_KEY_DICT[name][-1]
            for cat, n in getattr(self, name).items():
                if not isinstance(n, int) or isinstance(n, bool) or n < 0:
                    raise PolicyError(
                        f'{where} must be a non-negative integer, '
                        f'got {n!r} for "{cat}"')

        # which of a student's scores count is one question, and the two
        # rules are different answers to it: a category set to both has no
        # one mean left to compute
        both_list = sorted(cat for cat, n in self.cat_keep_dict.items()
                           if n and self.cat_drop_dict.get(cat))
        if both_list:
            raise PolicyError(
                f'a category takes drop_low or keep_high, not both: '
                f'{", ".join(both_list)}')

        # categories referenced elsewhere must be weighted, or they'd be
        # silently ignored
        self._check_category_keys(self.cat_drop_dict, 'drop_low')
        self._check_category_keys(self.cat_keep_dict, 'keep_high')
        self._check_category_keys(self.cat_late_dict, 'late_penalty')

        # validate exclude_complete_thresh
        if self.exclude_complete_thresh:
            t = self.exclude_complete_thresh
            if not self._is_number(t) or not (0 <= t <= 1):
                raise PolicyError(
                    f'exclude_complete_thresh must be between 0 and 1, '
                    f'got {t!r}')

        # each late_penalty block is passed to get_late_penalty() as kwargs
        self._validate_late()

        if self.grade_thresh is not None:
            self._validate_grade_thresh()

    def iter_email(self):
        """ every student email this policy names, with the section naming it

        email_list is not among them: it is a roster, and an entry that
        matches nobody means a student who never submitted -- ordinary, and
        already warned about in prune_email.
        """
        for email in self.waive_dict:
            yield email, 'waive'
        for email in self.late_waive_dict:
            yield email, 'waive_late'
        for email in self.max_dict:
            yield email, 'max'
        for email in self.override_dict:
            if email != EVERYONE:
                yield email, 'override'
        for email in self.note_dict:
            # a note on an address nobody has is filed under nobody: it
            # never appears beside the student it explains
            yield email, 'note'
        for cat, late_dict in self.cat_late_dict.items():
            if not isinstance(late_dict, dict):
                continue
            for email in (late_dict.get('excuse_day_offset') or {}):
                yield email, f'late_penalty/{cat}/excuse_day_offset'

    def check_email(self, gradebook):
        """ raises unless every email the policy names is a student

        This has to run before prune_email: afterwards a typo and a student
        who dropped the course look exactly alike.

        An unmatched email used to be only a warning, which made a typo in
        `waive` a silently un-waived assignment -- a wrong grade that looks
        entirely reasonable, which is the one thing this policy is supposed
        not to produce.

        Args:
            gradebook (Gradebook): as read, before any pruning
        """
        import difflib

        prefix_dict = gradebook.email_by_prefix

        where_dict = dict()
        for email, where in self.iter_email():
            if email in gradebook.df_perc.index:
                continue
            if email.split('@')[0] in prefix_dict:
                continue
            where_dict.setdefault(email, []).append(where)

        if not where_dict:
            return

        line_list = []
        for email in sorted(where_dict):
            where = ', '.join(sorted(set(where_dict[email])))
            near_list = difflib.get_close_matches(
                email.split('@')[0], prefix_dict.keys(), n=3, cutoff=.6)
            near = (f' (did you mean: '
                    f'{", ".join(prefix_dict[k] for k in near_list)}?)'
                    if near_list else '')
            line_list.append(f'  {email} in {where}{near}')

        raise PolicyError(
            'policy names a student who is not in the gradebook, so the '
            'entry would do nothing:\n' + '\n'.join(line_list))

    def prepare(self, gradebook, record=None, log=None, override_hit=None,
                alias_hit=None):
        """ everything that happens to a gradebook before it is averaged

        The step order is load bearing; each comment below states what breaks
        if that step moves.  `check` walks this same method rather than a copy
        of the sequence, so the two cannot drift apart.

        Args:
            gradebook (Gradebook): modified in place
            record (dict): if given, filled with assignment -> why it is not
                being graded, for every assignment dropped along the way
            log (dict): if given, email -> list of what happened to them
            override_hit (dict): if given, filled with who -> {name:
                [assignments it matched]} for every override
            alias_hit (list): if given, filled with (section, who, name,
                label) for every version member named outright, which
                stands for its group (see combine_versions)

        Returns:
            gradebook (Gradebook): the same object
        """
        if record is None:
            record = dict()

        # 0. emails first, against the roster as it arrived: prune_email is
        #    about to make a typo indistinguishable from a dropped student
        self.check_email(gradebook)

        for ass in gradebook.zero_point_list:
            record[ass] = 'worth 0 points'

        # 0b. work that hasn't been set yet, so that a policy can be written
        #     for a whole term before the term has happened.  nobody has a
        #     score, which is nan, which every mean already skips -- so it
        #     weighs on nobody until the real column arrives and replaces it
        if self.plan_dict:
            gradebook.add_planned(self.plan_dict)

        # 1. prune first, so that every later step (completion threshold in
        #    particular) sees only the students actually being graded
        if self.email_list:
            gradebook.prune_email(email_list=self.email_list)

        # 1b. versions into one question each, before override: every later
        #     step, the threshold and keep_high included, sees one
        #     assignment per question, and an override names the question
        if self.version_dict:
            self.combine_versions(gradebook, log=log, alias_hit=alias_hit)

        # 1c. override before substitute, so that overriding every version
        #     of a quiz holds once substitution takes their max.  before the
        #     exclusions and the threshold too, so 100% for everyone on a
        #     survey is never dropped for low completion
        if self.override_dict:
            hit_dict = gradebook.override(self.override_dict,
                                          extra_list=self.extra_list, log=log)
            if override_hit is not None:
                override_hit.update(hit_dict)

        # 2. substitute before excluding, since the alternate assignments a
        #    substitution reads from are usually the ones excluded next
        if self.sub_dict:
            gradebook.substitute(sub_dict=self.sub_dict)

        # 2b. the same rule for one student at a time: a makeup only one
        #     person sat needs no policy-wide rule to describe it
        if self.max_dict:
            gradebook.take_max(self._alias_max(gradebook), log=log)

        # 3. explicit exclusions before the completion threshold, so the
        #    threshold isn't computed over assignments already on their way out
        for ass in self.remove_list:
            if self._exclude_member(gradebook, ass):
                continue
            before_set = set(gradebook.ass_list)
            gradebook.remove(ass, multi=True)
            for _ass in sorted(before_set - set(gradebook.ass_list)):
                record[_ass] = f'assignments/exclude: {ass}'

        # 4. completion threshold, now that substitutions have filled in
        #    scores and exclusions have removed the noise
        before_set = set(gradebook.ass_list)
        gradebook.remove_thresh(
            min_complete_thresh=self.exclude_complete_thresh)
        for _ass in sorted(before_set - set(gradebook.ass_list)):
            record[_ass] = ('assignments/exclude_complete_thresh: '
                            f'{self.exclude_complete_thresh:g}')

        # 5. waive last: waivers name assignments, so they must run after the
        #    set of assignments has settled.  after override, so a waiver
        #    beats it
        if self.waive_dict:
            gradebook.waive(waive_dict=self.waive_dict, log=log)

        if not len(gradebook.ass_list):
            # asked here rather than when the file was read, because until the
            # planned work is in there is no telling an empty gradebook from
            # one whose assignments the policy is about to supply
            raise PolicyError(
                'nothing is being graded: the gradebook holds no assignments '
                'and none are planned')

        return gradebook

    def combine_versions(self, gradebook, log=None, alias_hit=None):
        """Combine each version group, then check what names its members.

        Refuses a member under assignments/substitute (either side: the
        group already takes the best of its versions) and an
        extra_credit name that matches only members.  A substitute
        targeting a label is fine, as for a final-exam retake.

        Args:
            gradebook (Gradebook): modified in place
            log (dict): if given, email -> list of what happened
            alias_hit (list): if given, filled as prepare describes
        """
        from warnings import warn

        version_of = {member: label for label, member_list in
                      resolve_versions(self.version_dict,
                                       gradebook.df_perc.columns,
                                       planned=self.plan_dict,
                                       points=gradebook.points)[0].items()
                      for member in member_list}

        sub_list = sorted({name for target, src_list in self.sub_dict.items()
                           for name in [target, *src_list]
                           if name in version_of})
        if sub_list:
            raise PolicyError(
                'assignments/substitute names a version that '
                'assignments/versions already groups: '
                + ', '.join(f'{m} (in {version_of[m]})' for m in sub_list)
                + '.  the group takes the best of its versions by itself; '
                'a substitute may target the label instead')

        for text in gradebook.combine_versions(
                self.version_dict, planned=self.plan_dict, log=log):
            warn(text)

        ass_list = gradebook.ass_list
        for name in self.extra_list:
            label_list = self._member_only(ass_list, name)
            if label_list:
                raise PolicyError(
                    f'assignments/extra_credit: {name} matches only versions '
                    f'grouped under {", ".join(label_list)}, which count '
                    f'through their label.  name the label instead')

        if alias_hit is not None:
            alias_hit += self._iter_alias(gradebook.version_of)

    @staticmethod
    def _member_only(ass_list, name):
        """Return the labels whose members alone a fragment matches, else [].

        Args:
            ass_list (AssignmentList): after combine_versions, with alias
            name (str): normalized name or fragment, as the policy wrote it
        """
        if name in ass_list.alias or any(True for _ in
                                         ass_list.match_iter(name)):
            return []
        return sorted({label for member, label in ass_list.alias.items()
                       if name in member})

    def _iter_alias(self, version_of):
        """Yield (section, who, name, label) per member named outright."""
        for section, d in (('waive', self.waive_dict),
                           ('waive_late', self.late_waive_dict)):
            for email, name_list in d.items():
                for name in name_list:
                    if name in version_of:
                        yield section, email, name, version_of[name]
        for email, target_dict in self.max_dict.items():
            for target, src_list in target_dict.items():
                for name in [target, *src_list]:
                    if name in version_of:
                        yield 'max', email, name, version_of[name]
        for who, score_dict in self.override_dict.items():
            for name in score_dict:
                if name in version_of:
                    yield 'override', who, name, version_of[name]
        for name in self.extra_list:
            if name in version_of:
                yield 'extra_credit', '', name, version_of[name]

    def _alias_max(self, gradebook):
        """Return max_dict with every member name replaced by its label."""
        version_of = getattr(gradebook, 'version_of', {})
        out = dict()
        for email, target_dict in self.max_dict.items():
            out[email] = dict()
            for target, src_list in target_dict.items():
                target = version_of.get(target, target)
                src_list = [version_of.get(s, s) for s in src_list]
                out[email].setdefault(target, [])
                out[email][target] += [s for s in src_list
                                       if s not in out[email][target]]
        return out

    def _exclude_member(self, gradebook, name):
        """Warn and return True when an exclude names only versions.

        Leaving out one version would leave out its group, through the alias
        that stands a member for its label; that is never what naming one
        version means, so it does nothing instead.
        """
        from warnings import warn

        version_of = getattr(gradebook, 'version_of', {})
        if name in version_of:
            warn(f'assignments/exclude: {name} is a version of '
                 f'{version_of[name]}, which takes the best of its versions, '
                 f'so leaving it out does nothing (exclude {version_of[name]}'
                 f' to leave out the question)')
            return True
        label_list = self._member_only(gradebook.ass_list, name)
        if label_list:
            warn(f'assignments/exclude: {name} matches only versions of '
                 f'{", ".join(label_list)}, so it leaves nothing out')
            return True
        return False

    def __call__(self, f_scope, log=None):
        """ runs the processing pipeline given policy and f_scope

        Args:
            f_scope (str): raw gradescope csv, or a canvas gradebook export
                (told apart by their columns).  a Gradebook may be passed
                instead, when one has already been read.
            log (dict): filled in with what prepare() did, per student, for
                a caller that means to explain the grades as well as write
                them.  only the pipeline knows what it substituted or
                waived, so this is the one chance to hear it

        Returns:
            gradebook (Gradebook): processed gradebook
            df_grade_full (pd.DataFrame): full data frame
        """
        gradebook = f_scope if isinstance(f_scope, Gradebook) \
            else Gradebook.from_file(f_scope)

        self.prepare(gradebook, log=log)

        df_grade_full = gradebook.average_full(**self.average_kwargs())

        return gradebook, df_grade_full

    def average_kwargs(self, **override):
        """ everything Gradebook.average needs from this policy

        Spelled once.  The browser averages the same gradebook twice -- with
        the policy and without its drops and penalties -- so it cannot call
        this method, and a second hand-written argument list is how a new
        setting comes to work on the command line and not in the page.

        Args:
            override (dict): arguments to replace, for an average that is
                deliberately not the policy's own

        Returns:
            kwargs (dict)
        """
        kwargs = dict(cat_weight_dict=self.cat_weight_dict,
                      cat_drop_dict=self.cat_drop_dict,
                      cat_keep_dict=self.cat_keep_dict,
                      cat_late_dict=self.cat_late_dict,
                      grade_thresh=self.grade_thresh,
                      late_waive_dict=self.late_waive_dict,
                      extra_list=self.extra_list)
        kwargs.update(override)
        return kwargs

    @classmethod
    def from_file(cls, f_policy):
        """ loads policy from yaml file

        Args:
            f_policy (str): yaml file

        Returns:
            policy (Policy): policy
        """
        # load yaml
        f_policy = pathlib.Path(f_policy)
        try:
            d = yaml.load(f_policy)
        except Exception as e:
            raise PolicyError(
                f'failed to parse policy file {f_policy}: {e}'
                f'{_quote_hint(f_policy)}') from e

        if d is None:
            # an empty file is a policy with nothing set, which is the
            # default policy -- not a broken file
            d = dict()

        if not isinstance(d, dict):
            raise PolicyError(
                f'policy file must be a YAML mapping, got {type(d).__name__} '
                f'in {f_policy}')

        # before reading anything: a key nothing reads is a policy the user
        # believes is in force and isn't
        check_key(d)

        def _get(*key_tup, default=None):
            """Safely navigate nested dicts, returning default for missing."""
            val = d
            for key in key_tup:
                if not isinstance(val, dict) or key not in val:
                    return default
                val = val[key]
            return val if val is not None else default

        # driven by the table, so a new attribute can't be forgotten here
        return cls(**{attr: _get(*key_tup)
                      for attr, key_tup in YAML_KEY_DICT.items()})

    @classmethod
    def resolve_policy(cls, folder, f_grade=None, force_new=False):
        """Resolve policy: use the existing one or write a new one.

        Non-interactive replacement for the old cli_copy_policy. When no
        --policy is specified:
          - If policy_PRIVATE.yaml (or a policy.yaml an earlier version
            seeded) exists in *folder* and force_new is False, use it.
          - Otherwise write a new policy_PRIVATE.yaml into *folder* and use
            that.
          - If force_new and one already exists, it is timestamped to avoid
            overwriting.

        Args:
            folder (pathlib.Path): directory to look for / place policy
            f_grade (str): the csv being graded.  when given, the new policy
                is written with this course's assignment names in it, so
                there is nothing to guess or mistype
            force_new (bool): if True, always create a fresh policy
        """
        import logging
        logger = logging.getLogger('finalgrade')

        folder = pathlib.Path(folder)

        # an existing file wins under either name: a course that already has
        # a policy.yaml keeps using it rather than being handed a fresh one
        # and quietly graded by it
        if not force_new:
            for name in (NAME_PRIVATE, NAME_LEGACY):
                f_found = folder / name
                if f_found.exists():
                    logger.info(f'using existing policy: {f_found.resolve()}')
                    return cls.from_file(f_found)

        f_policy = folder / NAME_PRIVATE

        # need to create a new policy
        if f_policy.exists():
            # don't overwrite — timestamp the new one
            s_now = datetime.now().strftime('_%Y_%b_%d@%H:%M:%S')
            f_policy = pathlib.Path(
                str(f_policy).replace('.yaml', f'{s_now}.yaml'))

        text = cls._seed_text(f_grade)
        if text is None:
            shutil.copy(F_POLICY_DEFAULT, f_policy)
        else:
            f_policy.write_text(text)

        logger.info(
            f'created default policy — edit as needed, see '
            f'https://github.com/matthigger/finalgrade#policy'
            f' for details:\n  {f_policy}\n'
            f'  PRIVATE because it names students.  "finalgrade student" '
            f'writes the public half of it, for the class to see')

        return cls.from_file(f_policy)

    @staticmethod
    def _seed_text(f_grade):
        """ contents of a new policy that knows f_grade's assignments

        Returns None when there is no csv to read, or when reading it fails:
        a policy file the user can edit by hand is more use than an error
        raised while trying to be helpful about one.
        """
        if f_grade is None:
            return None

        import warnings
        from .seed import seed_text

        try:
            with warnings.catch_warnings():
                # the csv is about to be read again for grading, which is
                # where these warnings belong; twice is just noise
                warnings.simplefilter('ignore')
                gradebook = Gradebook.from_file(f_grade)
            return seed_text(gradebook, f_grade,
                             F_POLICY_DEFAULT.read_text())
        except Exception:
            return None

    @classmethod
    def cli_copy_policy(cls, folder):
        """Deprecated: use resolve_policy instead."""
        import warnings
        warnings.warn('cli_copy_policy is deprecated, use resolve_policy',
                      DeprecationWarning, stacklevel=2)
        return cls.resolve_policy(folder)
