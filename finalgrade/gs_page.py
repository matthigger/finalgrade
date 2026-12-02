"""Read a student's own Gradescope course page into their score sheet.

A student's course page on Gradescope is one table, a row per assignment:

    name | status ("62.0 / 64.0", "No Submission", "Submitted", ...,
           then "6 Days, 4 Hours Late" when late) | release, due, late due

Pasted as html (what a browser copies with Ctrl+A, Ctrl+C) it is read by
row; pasted as plain text it is read as a run of cells, a row starting at a
cell that is an assignment name. Page names match the policy's the way the
package matches any name (assign_list.normalize), since a policy's names are
the headers of a Gradescope export, which are these same titles.

Stdlib only: this runs in the browser under Pyodide.
"""
import dataclasses
import datetime
import html.parser
import re
from typing import Callable

from .assign_list import normalize
from .gradebook import GRACE_DEFAULT, minutes_to_days

__all__ = ['read_page', 'match_policy']

SCORE_RE = re.compile(r'^\s*(-?\d+(?:\.\d+)?)\s*/\s*(\d+(?:\.\d+)?)\s*$')

LATE_RE = re.compile(r'^\s*((?:\d+\s+[a-z]+,?\s*)+)late\s*$', re.I)
LATE_PART_RE = re.compile(r'(\d+)\s+([a-z]+)', re.I)
MINUTE_PER_UNIT = {'week': 7 * 24 * 60, 'day': 24 * 60, 'hour': 60,
                   'minute': 1, 'second': 1 / 60}

NO_SUBMISSION = 'nosubmission'

# a status a plain-text row may start with.  html rows are found by their
# markup instead, so any status text there is read (and an unknown one is
# simply no score)
STATUS_SET = {NO_SUBMISSION, 'submitted', 'ungraded'}

DATE_FMT = '%Y-%m-%d %H:%M:%S %z'


@dataclasses.dataclass
class Row:
    """One assignment row of a Gradescope course page.

    Attributes:
        name (str): assignment title as shown
        earned (float | None): points earned; None when there is no score
        max_point (float | None): what Gradescope scores it out of
        status (str): normalized status text when there is no score
            ('nosubmission', 'submitted', ...), else ''
        late_minutes (float): lateness the page states, 0 when on time
        deadline (datetime.datetime | None): last moment it was accepted:
            the late due date if any, else the due date; None when the page
            gives none (plain text never does)
    """
    name: str
    earned: float = None
    max_point: float = None
    status: str = ''
    late_minutes: float = 0
    deadline: datetime.datetime = None

    def read_status(self, piece: str) -> bool:
        """Take one piece of status-cell text; return whether it was one."""
        m = SCORE_RE.match(piece)
        if m and self.earned is None:
            self.earned, self.max_point = float(m[1]), float(m[2])
            return True
        late = late_minutes(piece)
        if late is not None:
            self.late_minutes = late
            return True
        if not self.status and self.earned is None and piece.strip():
            self.status = normalize(piece)
            return True
        return False


def late_minutes(text: str):
    """Parse "6 Days, 4 Hours Late" to minutes, or None if it is not one."""
    m = LATE_RE.match(text)
    if not m:
        return None
    total = 0
    for n, unit in LATE_PART_RE.findall(m[1]):
        unit = unit.lower().rstrip('s')
        if unit not in MINUTE_PER_UNIT:
            return None
        total += int(n) * MINUTE_PER_UNIT[unit]
    return total


def parse_date(text: str):
    """Parse a Gradescope datetime attribute, or None."""
    text = (text or '').strip()
    for fn in (lambda s: datetime.datetime.strptime(s, DATE_FMT),
               datetime.datetime.fromisoformat):
        try:
            out = fn(text)
        except ValueError:
            continue
        if out.tzinfo is None:
            out = out.replace(tzinfo=datetime.timezone.utc)
        return out
    return None


class _TableParser(html.parser.HTMLParser):
    """Collect Rows from a page's assignment table.

    A row is any tr holding a td of class submissionStatus, so a fragment
    that lost the table's id still reads. The name is the th of class
    table--primaryLink (a link, a button or bare text), else the row's first
    cell.
    """

    def __init__(self):
        super().__init__()
        self.row_list = []
        self._tr = None
        self._cell = None
        self._cell_list = []
        self._depth = 0

    def handle_starttag(self, tag, attrs):
        attr = dict(attrs)
        cls = (attr.get('class') or '').split()
        if tag == 'tr':
            self._tr = dict(name=None, first=None, piece_list=[],
                            due_list=[], hidden_list=[], status=False)
            return
        if self._tr is None:
            return
        if tag in ('td', 'th'):
            if 'table--primaryLink' in cls:
                kind = 'name'
            elif 'submissionStatus' in cls:
                kind = 'status'
                self._tr['status'] = True
            elif 'hidden-column' in cls or 'table--hiddenColumn' in cls:
                kind = 'hidden'
            else:
                kind = 'first' if self._tr['first'] is None else 'other'
            self._cell = dict(kind=kind, text=[])
            return
        if tag == 'time' and 'submissionTimeChart--dueDate' in cls:
            self._tr['due_list'].append(attr.get('datetime'))
        # a status cell's pieces are its divs; a break between them is
        # where one piece of text stops and the next begins
        if self._cell and self._cell['kind'] == 'status' \
                and tag in ('div', 'br', 'span', 'p'):
            self._cell['text'].append('\n')

    def handle_endtag(self, tag):
        if tag in ('td', 'th') and self._cell is not None:
            self._end_cell()
        elif tag == 'tr' and self._tr is not None:
            if self._cell is not None:
                self._end_cell()
            self._end_row()

    def handle_data(self, data):
        if self._cell is not None:
            self._cell['text'].append(data)

    def _end_cell(self):
        cell, self._cell = self._cell, None
        text = ''.join(cell['text'])
        if cell['kind'] == 'status':
            self._tr['piece_list'] += [p.strip() for p in text.split('\n')
                                       if p.strip()]
            return
        text = ' '.join(text.split())
        if cell['kind'] == 'name':
            self._tr['name'] = text
        elif cell['kind'] == 'first':
            self._tr['first'] = text
        elif cell['kind'] == 'hidden' and text:
            self._tr['hidden_list'].append(text)

    def _end_row(self):
        tr, self._tr = self._tr, None
        name = tr['name'] or tr['first']
        if not tr['status'] or not name:
            return
        row = Row(name=name)
        for piece in tr['piece_list']:
            row.read_status(piece)
        # the hidden iso columns are release then due; due is the later
        due_list = [d for d in map(parse_date, tr['due_list']) if d] \
            or [d for d in map(parse_date, tr['hidden_list']) if d]
        row.deadline = max(due_list) if due_list else None
        self.row_list.append(row)


def read_html(text: str) -> list:
    """Read every assignment row out of a pasted or saved page's html.

    Returns:
        row_list (list): Row per assignment, in page order
    """
    parser = _TableParser()
    parser.feed(text or '')
    parser.close()
    return parser.row_list


def _is_status(cell: str) -> bool:
    """Whether a plain-text cell is a status a row can start with."""
    return bool(SCORE_RE.match(cell)) or normalize(cell) in STATUS_SET


def read_text(text: str, is_name: Callable[[str], bool]) -> list:
    """Read assignment rows out of a page copied as plain text.

    Text has no markup to say where a row starts, so a row is a cell that is
    a known assignment name (is_name of its normalized text), or any cell
    directly followed by a status cell; the cells after it up to the next
    row are its status. No dates: a plain-text page shows them without a
    year.

    Args:
        text (str): the page as copied (cells split by tabs and newlines)
        is_name (Callable): normalized cell -> whether the policy knows it
            as an assignment, or as a version of one

    Returns:
        row_list (list): Row per assignment, in page order
    """
    cell_list = [c.strip() for c in re.split(r'[\t\r\n]+', text or '')]
    cell_list = [c for c in cell_list if c]

    row_list = []
    row = None
    for idx, cell in enumerate(cell_list):
        nxt = cell_list[idx + 1] if idx + 1 < len(cell_list) else ''
        if not _is_status(cell) and late_minutes(cell) is None and (
                is_name(normalize(cell)) or _is_status(nxt)):
            row = Row(name=' '.join(cell.split()))
            row_list.append(row)
            if _is_status(nxt):
                row.read_status(nxt)
            continue
        if row is not None and late_minutes(cell) is not None:
            row.late_minutes = late_minutes(cell)
    return row_list


def read_page(html_text: str, plain_text: str,
              is_name: Callable[[str], bool]) -> list:
    """Read rows from html when it has any, else from the plain text."""
    row_list = read_html(html_text) if html_text else []
    return row_list or read_text(plain_text, is_name)


def _grace(ass: str, cat_late_dict: dict) -> float:
    """Grace minutes for ass, as Gradebook.get_lateday resolves them."""
    grace = GRACE_DEFAULT
    for cat, kwargs in cat_late_dict.items():
        if cat in ass:
            grace = (kwargs or {}).get('grace_period_minutes', GRACE_DEFAULT)
    return grace


def match_policy(row_list: list, plan_dict: dict, cat_late_dict: dict,
                 now: datetime.datetime, alias_dict: dict = None) -> dict:
    """Turn page rows into scores and days late for the policy's work.

    A score is rescaled to the policy's points when Gradescope's max
    differs. "No Submission" past its deadline is a 0 (zeroed); before it,
    or with no deadline known, it stays blank, as does anything ungraded.
    A row named in alias_dict fills its target instead; where several rows
    fill one target the best score wins, with its own days late.

    Args:
        row_list (list): Rows from read_page
        plan_dict (dict): normalized assignment name -> policy max points
        cat_late_dict (dict): normalized category -> late_penalty kwargs,
            for each category's grace_period_minutes
        now (datetime.datetime): timezone-aware; what "past due" is against
        alias_dict (dict | None): normalized name -> the plan_dict name it
            fills (another version of the same question)

    Returns:
        result (dict): {score_dict, day_dict, matched, blank, zeroed,
            missing, merged, unmatched_page}; score_dict and day_dict map
            policy name -> points earned / whole days late (only late
            ones), merged maps each aliased name found -> its target,
            unmatched_page holds page titles, and the rest are lists of
            policy names, never an alias
    """
    alias_dict = alias_dict or {}
    score_dict, day_dict, zero_dict, merged = {}, {}, {}, {}
    matched, unmatched_page, seen = [], [], set()
    for row in row_list:
        name = normalize(row.name)
        ass = alias_dict.get(name, name)
        if ass not in plan_dict:
            unmatched_page.append(row.name)
            continue
        if name in seen:
            continue
        seen.add(name)
        if ass not in matched:
            matched.append(ass)
        if name != ass:
            merged[name] = ass

        points = plan_dict[ass]
        days, zero = 0, False
        if row.earned is not None:
            earned = row.earned
            out_of = row.max_point or plan_dict.get(name, points)
            if out_of and points and out_of != points:
                earned = earned * points / out_of
            score = round(earned, 4)
            days = int(minutes_to_days(row.late_minutes,
                                       _grace(ass, cat_late_dict)))
        elif row.status == NO_SUBMISSION and row.deadline is not None \
                and row.deadline < now:
            score, zero = 0, True
        else:
            continue

        if ass in score_dict and (score, -days) <= (
                score_dict[ass], -day_dict.get(ass, 0)):
            continue
        score_dict[ass] = score
        zero_dict[ass] = zero
        if days:
            day_dict[ass] = days
        else:
            day_dict.pop(ass, None)

    return dict(score_dict=score_dict, day_dict=day_dict, matched=matched,
                blank=[ass for ass in matched if ass not in score_dict],
                zeroed=[ass for ass in matched if zero_dict.get(ass)],
                missing=[ass for ass in plan_dict
                         if ass not in matched and ass not in alias_dict],
                merged=merged, unmatched_page=unmatched_page)
