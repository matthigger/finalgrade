"""Assignment names: normalizing, substring lookup, and version groups."""
import fnmatch
import re
import warnings

from .errors import AssignmentNotFoundError, PolicyError

__all__ = ['AssignmentList', 'AssignmentNotFoundError', 'normalize',
           'resolve_versions', 'match_pattern', 'version_label',
           'WILDCARD_SET']

# the characters that make a versions entry a pattern rather than a name
WILDCARD_SET = frozenset('*?[')

FNMATCH_URL = 'https://docs.python.org/3/library/fnmatch.html'


def normalize(s):
    """ removes spaces, makes lowercase """
    return s.replace(' ', '').lower()


class AssignmentList(list):
    """ lookup assignment string with partial match without spaces or capitals

    Holds normalized assignment names.  Building one is cheap and side effect
    free; the gradescope-specific parsing (and the ambiguity warning that goes
    with it) lives in from_columns(), which runs once per csv.
    """
    MAX_PTS = normalize(' - max points')
    LATE = normalize(' - lateness (h:m:s)')
    SUB_TIME = normalize(' - submission time')

    # every column gradescope emits for a single assignment
    SUFFIX_TUP = ('', MAX_PTS, LATE, SUB_TIME)

    def __init__(self, name_iter=(), alias=None):
        """Hold names, plus the version members that stand for a label.

        Args:
            name_iter (iterable): normalized assignment names
            alias (dict | None): {member: label} for every version member
                combined into a group (Gradebook.version_of); an exact
                member name then matches its label
        """
        super().__init__(name_iter)
        self.alias = dict(alias or {})

    @classmethod
    def from_columns(cls, columns):
        """ builds from the raw columns of a gradescope csv

        An assignment is any column with a matching ' - Max Points' column.

        Args:
            columns (iterable): column names (normalized or not)

        Returns:
            ass_list (AssignmentList)
        """
        col_list = [normalize(col) for col in columns]
        ass_norm_list = [ass.replace(cls.MAX_PTS, '') for ass in col_list
                         if cls.MAX_PTS in ass]

        if len(ass_norm_list) != len(set(ass_norm_list)):
            raise AssignmentNotFoundError(
                'two assignment names differ by only capitalization or '
                'spacing')

        cls._warn_prefix(ass_norm_list)

        return cls(sorted(ass_norm_list))

    @staticmethod
    def _warn_prefix(ass_norm_list):
        """ warns when one name prefixes another (match() can't tell them
        apart) """
        link = 'https://github.com/matthigger/finalgrade/issues/28'
        sort_list = sorted(ass_norm_list, key=len)
        for idx, ass in enumerate(sort_list):
            for _ass in sort_list[idx + 1:]:
                if _ass.startswith(ass):
                    warnings.warn(f'{ass} prefixes {_ass}, youll have '
                                  f'trouble referencing {ass}\n{link}',
                                  UserWarning)

    def get_column_set(self):
        """ every gradescope column belonging to these assignments """
        return {ass + suffix
                for ass in self
                for suffix in self.SUFFIX_TUP}

    def match_iter(self, s_assign):
        """ iterates through all matching assignments

        Args:
            s_assign (str): input string to match to assignment

        Returns:
            s_assign_tup (tup): all matching assignments
        """
        ass_search_norm = normalize(s_assign)

        # an exact member name stands for its group, and only for it: as a
        # substring it would also catch the other groups' labels
        label = self.alias.get(ass_search_norm)
        if label is not None:
            if label in self:
                yield label
            return

        for ass in self:
            if ass_search_norm in ass:
                yield ass

    def match(self, s_assign):
        """ finds the unique match to an assignment"""
        # get all matches
        s_assign_tup = tuple(self.match_iter(s_assign))

        # ensure match is unique
        if len(s_assign_tup) != 1:
            s_error = f'no unique assignment: {s_assign} in {s_assign_tup}'
            raise AssignmentNotFoundError(s_error)

        return s_assign_tup[0]


# ------------------------------------------------------------ version groups


def is_pattern(name: str) -> bool:
    """Return whether a versions entry holds a wildcard."""
    return any(c in WILDCARD_SET for c in name)


def _translate(pattern: str, guard: bool) -> str:
    """Translate a shell-style pattern to a whole-name regex.

    With guard, a * or ? directly after a digit may not stand for a digit,
    so quiz1* stops matching quiz10.  Brackets are copied as fnmatch reads
    them: [!x] negates, a ] first in the set is literal.

    Args:
        pattern (str): normalized fnmatch pattern
        guard (bool): refuse digit continuation after a digit

    Returns:
        regex (str): matches a whole name
    """
    out, idx, n = [], 0, len(pattern)
    while idx < n:
        c = pattern[idx]
        after_digit = idx > 0 and pattern[idx - 1].isdigit() and guard
        if c == '*':
            while idx + 1 < n and pattern[idx + 1] == '*':
                idx += 1
            out.append(r'(?!\d).*' if after_digit else '.*')
        elif c == '?':
            out.append(r'\D' if after_digit else '.')
        elif c == '[':
            end = idx + 1
            if end < n and pattern[end] == '!':
                end += 1
            if end < n and pattern[end] == ']':
                end += 1
            end = pattern.find(']', end)
            if end < 0:
                out.append(re.escape(c))
            else:
                body = pattern[idx + 1:end].replace('\\', '\\\\')
                if body.startswith('!'):
                    body = '^' + body[1:]
                elif body.startswith('^'):
                    body = '\\' + body
                out.append(f'[{body}]')
                idx = end
        else:
            out.append(re.escape(c))
        idx += 1
    return '(?s:' + ''.join(out) + r')\Z'


def match_pattern(pattern: str, name_list) -> tuple:
    """Match one versions entry against names, whole name only.

    Args:
        pattern (str): normalized name or fnmatch pattern
        name_list (iterable): normalized assignment names

    Returns:
        hit_list (list): names the guarded pattern matches
        digit_list (list): names only the unguarded pattern matches: the
            wildcard after a digit would have to stand for a digit
    """
    name_list = list(name_list)
    if not is_pattern(pattern):
        return [n for n in name_list if n == pattern], []
    loose = re.compile(_translate(pattern, guard=False))
    tight = re.compile(_translate(pattern, guard=True))
    hit_list = [n for n in name_list if tight.match(n)]
    digit_list = [n for n in name_list
                  if loose.match(n) and not tight.match(n)]
    return hit_list, digit_list


def version_label(name: str, version_dict: dict):
    """Return the label whose entries match name, or None.

    Lenient where resolve_versions is strict: a name the guard refuses, or
    one two labels claim, is simply not a version of anything.  For names a
    gradebook does not hold, such as the rows of a student's Gradescope page.

    Args:
        name (str): normalized assignment name
        version_dict (dict): {label: [pattern, ...]}, normalized
    """
    hit_list = [label for label, pattern_list in version_dict.items()
                if any(match_pattern(p, [name])[0] for p in pattern_list)]
    return hit_list[0] if len(hit_list) == 1 else None


def resolve_versions(version_dict: dict, name_list, planned=(),
                     points=None) -> tuple:
    """Decide which assignments each version group combines.

    Refuses rather than guesses (each a PolicyError): a label holding a
    wildcard; an entry matching nothing for a label that is not planned; a
    wildcard after a digit that would have to stand for a digit (quiz1*
    matching quiz10a); a name two groups claim; a label that is already an
    assignment outside its own matches; members worth different points.

    A planned label is a placeholder, never a member: the group replaces it
    once members arrive, and stands as it is until then.

    Args:
        version_dict (dict): {label: [pattern, ...]}, normalized
        name_list (iterable): normalized assignment names to match against
        planned (iterable): labels the policy plans (assignments/planned)
        points (dict | None): name -> max points; given, members must agree

    Returns:
        member_dict (dict): {label: [member, ...]}, sorted members; a label
            with none is planned work not uploaded yet
        warn_list (list): messages, e.g. a group of one
    """
    planned = set(planned)
    label_set = set(version_dict)
    name_list = [n for n in name_list
                 if not (n in label_set and n in planned)]

    member_dict, warn_list, owner = dict(), [], dict()
    for label, pattern_list in version_dict.items():
        bad = [c for c in WILDCARD_SET if c in label]
        if bad:
            raise PolicyError(
                f'assignments/versions: the label {label} holds a wildcard '
                f'({"".join(sorted(bad))}).  the label is the one name the '
                f'versions are graded under, so it is written out; the '
                f'pattern goes on the right')

        hit_set = set()
        for pattern in pattern_list:
            hit_list, digit_list = match_pattern(pattern, name_list)
            if digit_list:
                raise PolicyError(
                    f'assignments/versions/{label}: {pattern} matches '
                    f'{", ".join(digit_list)} only because a wildcard right '
                    f'after a digit stands for another digit (quiz1* also '
                    f'matches quiz10a).  write ? for the one version letter '
                    f'instead, e.g. quiz1?_q1_* for every version of quiz '
                    f'1\'s first question, or [!0-9]* for any run not '
                    f'starting with a digit')
            if not hit_list and label not in planned:
                kind = 'pattern' if is_pattern(pattern) else 'name'
                raise PolicyError(
                    f'assignments/versions/{label}: the {kind} {pattern} '
                    f'matches no assignment.  for work not uploaded yet, '
                    f'plan the label under assignments/planned (with its '
                    f'max points) and the group is filled in once the '
                    f'versions arrive.  patterns are shell-style wildcards '
                    f'over the whole name, see {FNMATCH_URL}')
            hit_set.update(hit_list)

        for member in sorted(hit_set):
            if member in owner and owner[member] != label:
                raise PolicyError(
                    f'assignments/versions: {member} matches both '
                    f'{owner[member]} and {label}; a version belongs to one '
                    f'group')
            owner[member] = label

        if label in name_list and label not in hit_set:
            raise PolicyError(
                f'assignments/versions: {label} is already an assignment, '
                f'and not one of its own versions.  pick a label no '
                f'assignment has, or add {label} to its entries')

        member_dict[label] = sorted(hit_set)

    for label, member_list in member_dict.items():
        if len(member_list) == 1:
            warn_list.append(
                f'assignments/versions/{label} has one version, '
                f'{member_list[0]}, so it only renames it')
        if points is not None and member_list:
            point_set = {float(points[m]) for m in member_list}
            if len(point_set) > 1:
                pt = ', '.join(f'{m} {float(points[m]):g}'
                               for m in member_list)
                raise PolicyError(
                    f'assignments/versions/{label}: its versions are worth '
                    f'different points ({pt}).  the best percentage counts '
                    f'at one weight, so make them agree in gradescope (or '
                    f'use assignments/substitute, which keeps the '
                    f'target\'s points)')

    for label, member_list in member_dict.items():
        claimed = [m for m in member_list
                   if m in label_set and m != label]
        if claimed:
            raise PolicyError(
                f'assignments/versions: {", ".join(claimed)} is the label '
                f'of its own group, and a version of {label}')

    return member_dict, warn_list
