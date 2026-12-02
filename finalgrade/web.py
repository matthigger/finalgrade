""" the api the browser build calls, and the only thing its javascript knows

Everything here takes and returns text or plain data, so that the page never
handles a dataframe and the two halves can't disagree about what a category
caught: the browser shows what `check` shows because it calls the same code.

Nothing in here reads or writes anything outside a temp file: the csv arrives
as a string from a file input the user picked, and the grades leave as a
string the browser offers as a download.  No grade is ever sent anywhere,
which is the entire reason this runs in the page instead of on a server.
"""
import dataclasses
import datetime
import functools
import io
import json
import pathlib
import re
import tempfile
import warnings

import pandas as pd

from . import edit
from . import gs_page
from .audit import (build_log, count_frame_dict, counted_set, late_detail,
                    student_frame)
from .banner import section_list
from .check import build_report, fmt_makeup, render
from .policy import F_POLICY_DEFAULT, NAME_PUBLIC, Policy
from .errors import FinalgradeError
from .gradebook import Gradebook
from .inspect import build_table, build_view, histogram
from .seed import seed_text
from . import student as student_mod

__all__ = ['load_csv', 'check_policy', 'grade', 'seed_policy', 'default_yaml',
           'form_state', 'edit_policy', 'bin_values', 'canvas_export',
           'banner_export', 'student_csv', 'student_policy',
           'student_sheet', 'what_if', 'import_gradescope', 'read_policy']

# a TemporaryDirectory's path, up to and including the separator after it:
# what is left is the basename, which _Csv makes the user's own filename
_TEMP_RE = re.compile(re.escape(tempfile.gettempdir().rstrip('/\\'))
                      + r'[/\\]+tmp[^/\\\s"\']*[/\\]+')

# the fields of a result that carry messages for the reader, as opposed to
# the csv / yaml payloads, which are the user's own text and left alone
_MESSAGE_KEY_SET = {'error', 'error_list', 'warn_list', 'text',
                    'ass_problem_dict'}


def _strip_temp(obj):
    """Remove temp-directory prefixes from every string in obj.

    Args:
        obj (str | list | dict | None): a message, or a container of them

    Returns:
        obj (str | list | dict | None): same shape, paths cut to basenames
    """
    if isinstance(obj, str):
        return _TEMP_RE.sub('', obj)
    if isinstance(obj, list):
        return [_strip_temp(v) for v in obj]
    if isinstance(obj, dict):
        return {k: _strip_temp(v) for k, v in obj.items()}
    return obj


def _no_temp_path(fn):
    """Wrap an api call so no message it returns names a temp directory.

    Every reader in this module wants a path, so each one writes the page's
    text to a temp file first; their errors then name that path. The page
    shows those errors as they come, so they are cleaned here, once, rather
    than at each raise.
    """
    @functools.wraps(fn)
    def wrapper(*args, **kwargs):
        out = fn(*args, **kwargs)
        if not isinstance(out, dict):
            return out
        return {k: _strip_temp(v) if k in _MESSAGE_KEY_SET else v
                for k, v in out.items()}
    return wrapper


class _Csv:
    """ a csv string as a file, for the readers that want a path """

    def __init__(self, csv_text, name='scope.csv'):
        self.folder = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.folder.name) / name
        self.path.write_text(csv_text)

    def __enter__(self):
        return str(self.path)

    def __exit__(self, *exc_tup):
        self.folder.cleanup()
        return False


def _warn_list(fn):
    """ runs fn, returning (result, warnings) instead of emitting them

    The page shows warnings next to what they are about, so they have to be
    values rather than something printed to a console nobody opens.
    """
    with warnings.catch_warnings(record=True) as caught_list:
        warnings.simplefilter('always')
        result = fn()
    return result, [str(w.message) for w in caught_list]


def default_yaml():
    """ the packaged policy, for a page with no csv yet """
    return F_POLICY_DEFAULT.read_text()


def _is_breakdown(csv_text):
    """ whether this is a per-student breakdown rather than a gradebook

    The page hands a student two csvs -- the sheet their scores are in, and
    the breakdown explaining the grade those scores came to -- and only the
    first can be read back.  Told apart by shape rather than by filename: one
    column of field names, with the grade among them.
    """
    try:
        df = pd.read_csv(io.StringIO(csv_text), dtype=str,
                         keep_default_na=False, nrows=40)
    except Exception:
        return False

    if not len(df.columns):
        return False

    field_set = set(df[df.columns[0]].astype(str).str.strip().str.lower())
    return {'mean', 'letter'} <= field_set


@_no_temp_path
def load_csv(csv_text, name='scope.csv'):
    """ what this csv is, before any policy is applied

    Args:
        csv_text (str): contents of a gradescope or canvas export
        name (str): its filename, used only in messages

    Returns:
        info (dict): source, students, assignments and any complaint
    """
    if _is_breakdown(csv_text):
        # it holds a grade rather than the scores behind one, so reading it
        # would be parsing this package's own report back in.  say which file
        # was wanted instead, since the reader's own complaint would be about
        # a missing column and sound like a bug in the file
        return dict(ok=False, warn_list=[], error=(
            f'{name} is a breakdown of a grade, not the scores it was worked '
            'out from, so there is nothing in it to grade.  to pick up where '
            'you left off, use the csv of your own scores instead -- the one '
            'the page offers as save your scores'))

    with _Csv(csv_text, name) as f_csv:
        from .canvas.read import is_canvas_export

        try:
            gradebook, warn_list = _warn_list(
                lambda: Gradebook.from_file(f_csv))
        except FinalgradeError as e:
            return dict(ok=False, error=str(e), warn_list=[])
        except Exception as e:
            # an empty file, or an unclosed quote: pandas gives up before
            # there is anything for the readers to have an opinion about
            return dict(ok=False, warn_list=[],
                        error=f'{name} could not be read as a csv: {e}')

        complete = (gradebook.df_perc.fillna(0) != 0).sum()

        return dict(
            ok=True,
            error=None,
            warn_list=warn_list,
            source='canvas' if is_canvas_export(f_csv) else 'gradescope',
            n_student=len(gradebook.df_perc),
            cat_hint_list=list(gradebook.cat_hint_list),
            zero_point_list=list(gradebook.zero_point_list),
            # the sections this export names, so the banner form can ask for
            # a CRN per section rather than have them typed out
            section_list=section_list(gradebook.df_meta),
            ass_list=[dict(name=ass,
                           points=float(gradebook.points[ass]),
                           n_complete=int(complete[ass]),
                           n_student=len(gradebook.df_perc))
                      for ass in gradebook.ass_list],
            # the roster, so waivers are picked rather than typed: an email
            # the user never types is an email they cannot misspell
            student_list=_student_list(gradebook))


def _student_list(gradebook):
    """ one entry per student, for the waiver picker """
    meta = gradebook.df_meta
    return [dict(email=str(email),
                 first=str(meta.at[email, 'firstname'])
                 if 'firstname' in meta.columns else '',
                 last=str(meta.at[email, 'lastname'])
                 if 'lastname' in meta.columns else '')
            for email in gradebook.df_perc.index]


@_no_temp_path
def check_policy(csv_text, yaml_text, name='scope.csv'):
    """ what this policy would do to this csv, as plain data

    Args:
        csv_text (str): contents of a gradescope or canvas export
        yaml_text (str): contents of a policy.yaml
        name (str): the csv's filename

    Returns:
        report (dict): a check.Report, plus its rendered text
    """
    policy, error = _read_policy(yaml_text)
    if policy is None:
        return dict(ok=False, error_list=[error], warn_list=[],
                    ass_list=[], excluded_list=[], cat_list=[],
                    makeup_list=[], override_list=[], text=error)

    with _Csv(csv_text, name) as f_csv:
        report = build_report(policy=policy, f_grade=f_csv)

    out = dataclasses.asdict(report)
    # the page names the file the user picked, not a temp directory
    out['f_grade'] = name
    out['ok'] = report.ok
    out['text'] = render(report).replace(str(f_csv), name)
    for row, makeup in zip(out['makeup_list'], report.makeup_list):
        row['text'] = fmt_makeup(makeup)
    return out


@_no_temp_path
def grade(csv_text, yaml_text, name='scope.csv'):
    """ final grades: the csv to download, and the numbers behind it

    One call does both, because the second is only ever wanted alongside the
    first and the expensive half (reading the csv, running the pipeline) is
    shared.  The raw series come from averaging the same prepared gradebook
    a second time with the score rules and late penalties taken out, so the
    two differ by exactly the policy and nothing else.

    Args:
        csv_text (str): contents of a gradescope or canvas export
        yaml_text (str): contents of a policy.yaml
        name (str): the csv's filename

    Returns:
        result (dict): ok, the output csv, a distribution, and every series
            the inspector can draw
    """
    policy, error = _read_policy(yaml_text)
    if policy is None:
        return dict(ok=False, error=error, warn_list=[])

    with _Csv(csv_text, name) as f_csv:
        try:
            (gradebook, df_grade, df_raw, log), warn_list = _warn_list(
                lambda: _grade_twice(policy, f_csv))
            merged_dict = _merged_dict(policy, f_csv, gradebook)
        except FinalgradeError as e:
            return dict(ok=False, error=str(e), warn_list=[])

    s_mean = df_grade['mean'].dropna()
    letter_count = df_grade['letter'].value_counts()

    out = dict(
        ok=True,
        error=None,
        # averaging twice would otherwise say everything twice
        warn_list=list(dict.fromkeys(warn_list)),
        csv=df_grade.to_csv(),
        n_student=len(df_grade),
        mean_list=[float(x) for x in s_mean],
        mean_avg=float(s_mean.mean()) if len(s_mean) else None,
        mean_median=float(s_mean.median()) if len(s_mean) else None,
        # ordered by grade, best first, rather than by how many earned it
        letter_list=[dict(letter=str(letter), n=int(letter_count[letter]))
                     for letter in _letter_order(policy, letter_count)],
        thresh_list=_thresh_list(policy.grade_thresh),
        student_list=_graded_student_list(gradebook, df_grade, policy,
                                          prepare_log=log,
                                          merged_dict=merged_dict),
        row_list=build_table(gradebook, policy))

    out.update(build_view(gradebook, policy, df_grade, df_raw))
    return out


@_no_temp_path
def canvas_export(csv_text, yaml_text, canvas_text, name='scope.csv',
                  scale100=True):
    """ the grades, merged into a canvas gradebook ready to re-import

    Canvas matches on its own SIS User ID, so this needs the gradebook canvas
    exported -- the ids are the only thing the two files share.

    Args:
        csv_text (str): the grade source
        yaml_text (str): contents of a policy.yaml
        canvas_text (str): a canvas gradebook export to merge into
        name (str): the source csv's filename
        scale100 (bool): grades out of 100 rather than 1, which avoids
            canvas rounding them to two decimal places

    Returns:
        result (dict): ok, and the csv text to upload
    """
    from .canvas import canvas_merge

    result = grade(csv_text, yaml_text, name)
    if not result['ok']:
        return result

    df_grade = pd.read_csv(io.StringIO(result['csv']), dtype={'sid': str})

    with _Csv(canvas_text, 'canvas.csv') as f_canvas:
        try:
            (df_out, _), warn_list = _warn_list(
                lambda: (canvas_merge(f_canvas=f_canvas, df_grade=df_grade,
                                      rm_gradescope_meta=True,
                                      scale100=scale100), None))
        except FinalgradeError as e:
            return dict(ok=False, error=str(e), warn_list=[])
        except Exception as e:
            return dict(ok=False, error=f'could not merge into canvas: {e}',
                        warn_list=[])

    return dict(ok=True, error=None, warn_list=warn_list,
                csv=df_out.to_csv(index=False), n_row=len(df_out))


@_no_temp_path
def student_csv(csv_text, yaml_text, email, name='scope.csv'):
    """ one student's whole row, the way --per_student writes it

    The same file an instructor attaches to an email asking why a grade is
    what it is, so it holds everything: the metadata, every category mean,
    the final grade, every assignment behind it, and then the log of how
    those numbers were arrived at.

    Args:
        csv_text (str): the grade source
        yaml_text (str): contents of a policy.yaml
        email (str): the student, as the gradebook keys them
        name (str): the source csv's filename

    Returns:
        result (dict): ok, the csv text, and a filename to save it under
    """
    policy, error = _read_policy(yaml_text)
    if policy is None:
        return dict(ok=False, error=error)

    prepare_log = dict()
    with _Csv(csv_text, name) as f_csv:
        try:
            (gradebook, df_grade), _ = _warn_list(
                lambda: policy(f_csv, log=prepare_log))
        except FinalgradeError as e:
            return dict(ok=False, error=str(e))

    if email not in df_grade.index:
        return dict(ok=False,
                    error=f'{email} is not among the students being graded')

    row = df_grade.loc[email]
    log_dict = build_log(gradebook, policy, df_grade, log=prepare_log,
                         late_dict=late_detail(gradebook, policy)[0])

    return dict(ok=True, error=None,
                csv=student_frame(row, log_dict.get(str(email), [])).to_csv(),
                filename=_student_stem(row, email) + '.csv')


@_no_temp_path
def student_policy(csv_text, yaml_text, name='scope.csv'):
    """ the policy to post for the class, with every student taken out

    An instructor's file names students -- who is waived from what, whose
    late day bank is larger, and why.  This is the rest of it: the weights,
    the score rules, the late rate and the letter cutoffs, which are what is
    true of everybody.  One file, posted once.

    A student who was told something applies to them alone adds that line
    themselves; the file's header says how.

    Args:
        csv_text (str): the grade source
        yaml_text (str): contents of the instructor's policy.yaml
        name (str): the source csv's filename

    Returns:
        result (dict): ok, the yaml text, and a filename to save it under
    """
    policy, error = _read_policy(yaml_text)
    if policy is None:
        return dict(ok=False, error=error)

    with _Csv(csv_text, name) as f_csv:
        try:
            text, _ = _warn_list(lambda: _student_policy(policy, f_csv))
        except FinalgradeError as e:
            return dict(ok=False, error=str(e))

    return dict(ok=True, error=None, yaml=text, filename=NAME_PUBLIC)


def _student_policy(policy, f_csv):
    """ the yaml text to post for the class """
    # graded first: a policy that will not grade the class has no answer for
    # the class's copy of it to agree with, which is all it is for
    policy(f_csv)
    return student_mod.policy_text(policy, f_csv)


@_no_temp_path
def student_sheet(yaml_text):
    """ the blank sheet a posted policy is enough to fill in

    The whole of what a student needs to start: they have the policy their
    instructor posted and nothing else, and neither gradescope nor canvas
    hands them an export of their own grades worth reading.  So the sheet is
    made from the policy -- every assignment it plans, with nothing entered
    against any of them.

    Args:
        yaml_text (str): contents of the posted policy.yaml

    Returns:
        result (dict): ok, the csv text of the sheet, the email it keys its
            one student by, and how many assignments there are to fill in --
            which the sheet itself cannot say, since it holds no columns for
            them until they are entered
    """
    policy, error = _read_policy(yaml_text)
    if policy is None:
        return dict(ok=False, error=error)

    if not policy.plan_dict:
        return dict(ok=False, error=(
            'that policy lists no assignments, so there is nothing to fill '
            'in.  the file your instructor posts carries the term\'s work in '
            'its assignments/planned section -- this one has none, so it is '
            'either not the file they meant to post or it was written by '
            'hand'))

    return dict(ok=True, error=None, csv=student_mod.blank_csv(),
                email=student_mod.EMAIL_YOU, n_ass=len(policy.plan_dict))


@_no_temp_path
def what_if(csv_text, yaml_text, score_json='{}', day_json='{}',
            name='scope.csv'):
    """ the same export with a student's own scores typed into it

    How a student says what they got, and asks what it comes to.  The answer
    is a csv, which is then graded by the code that grades the course -- so
    the number is the real thing applied to the scores they entered, rather
    than a second opinion about what the policy means.

    Applied to the sheet as it came every time, so an answer is taken back
    out by asking again without it.

    Args:
        csv_text (str): the grade source: a student's blank sheet, or an
            export as downloaded
        yaml_text (str): contents of a policy.yaml, read for the max points
            of assignments the sheet has no column for yet
        score_json (str): json object of assignment name -> points earned
        day_json (str): json object of assignment name -> whole days late
        name (str): the source csv's filename

    Returns:
        result (dict): ok, and the csv text to grade
    """
    try:
        score_dict = json.loads(score_json or '{}')
        day_dict = json.loads(day_json or '{}')
    except ValueError as e:
        return dict(ok=False, error=f'could not read those scores: {e}')

    policy, error = _read_policy(yaml_text)
    if policy is None:
        return dict(ok=False, error=error)

    try:
        text = student_mod.add_scores(csv_text, score_dict,
                                      point_dict=policy.plan_dict,
                                      day_dict=day_dict)
    except FinalgradeError as e:
        return dict(ok=False, error=str(e))

    return dict(ok=True, error=None, csv=text)


@_no_temp_path
def import_gradescope(yaml_text, pasted_html='', pasted_text='', now=None):
    """Fill a student's sheet in from their own Gradescope course page.

    See finalgrade.gs_page for how the page is read. Only assignments the
    policy plans are filled; a student sees only their own version of a
    version set (quiz3a or quiz3b), so missing ones are normal.

    Args:
        yaml_text (str): contents of the posted policy.yaml
        pasted_html (str): the page as html (clipboard text/html, or a
            saved .html file); '' when the clipboard had none
        pasted_text (str): the page as plain text, read when the html
            holds no assignment rows
        now (str | None): iso datetime "past due" is measured against;
            None for the current time

    Returns:
        result (dict): {ok, error, n_policy, score_dict, day_dict, matched,
            blank, zeroed, missing, unmatched_page}, the fields after
            n_policy as gs_page.match_policy returns them
    """
    policy, error = _read_policy(yaml_text)
    if policy is None:
        return dict(ok=False, error=error)

    plan_dict = {ass: float(points)
                 for ass, points in policy.plan_dict.items()}
    row_list = gs_page.read_page(pasted_html, pasted_text, set(plan_dict))
    if not row_list:
        return dict(ok=False, error=(
            'no Gradescope assignments found there: copy your course\'s '
            'main page on Gradescope, the one listing every assignment with '
            'its status'))

    when = gs_page.parse_date(now) if now else None
    when = when or datetime.datetime.now(datetime.timezone.utc)
    res = gs_page.match_policy(row_list, plan_dict, policy.cat_late_dict,
                               when)
    if not res['matched']:
        return dict(ok=False, error=(
            'none of the assignments on that page are in this course\'s '
            'policy -- is it the page for this course?'), **res)
    return dict(ok=True, error=None, n_policy=len(plan_dict), **res)


def _safe_stem(text):
    """ a string safe to use as a filename component """
    stem = ''.join(c if (c.isalnum() or c in '-_') else '_'
                   for c in str(text)).strip('_')
    return stem or 'unknown'


def _student_stem(row, email):
    """ a filename for one student, as the cli's per_student folder names """
    last = _safe_stem(row.get('lastname', ''))
    first = _safe_stem(row.get('firstname', ''))
    if last == 'unknown' and first == 'unknown':
        return _safe_stem(str(email).split('@')[0])
    return f'{last}_{first}'


@_no_temp_path
def banner_export(csv_text, yaml_text, term_code, crn_json='[]',
                  name='scope.csv', letter_only=True):
    """ the grades as a banner-ready xlsx, base64 encoded

    Banner matches on CRN, term code and a 9 digit student id together, so
    all three have to be right; see doc/upload_banner.md.

    Returned as base64 because a workbook is bytes, and bytes are the one
    thing that does not cross into javascript cleanly.

    Args:
        csv_text (str): the grade source
        yaml_text (str): contents of a policy.yaml
        term_code (str): banner's 6 digit term, e.g. '202310'
        crn_json (str): the CRNs, either as a json object keyed by section
            (one CRN per row, every section in one import) or as a json list
            (every CRN on every row, one import per section)
        name (str): the source csv's filename
        letter_only (bool): write only the columns banner reads

    Returns:
        result (dict): ok, and the workbook as base64
    """
    import base64

    result = grade(csv_text, yaml_text, name)
    if not result['ok']:
        return result

    if not str(term_code).strip():
        return dict(ok=False, warn_list=[],
                    error='banner needs a term code (6 digits, e.g. 202310) '
                          'to match these grades to a course')

    df_grade = pd.read_csv(io.StringIO(result['csv']), dtype={'sid': str})

    try:
        crn = json.loads(crn_json or '[]')
        # a mapping is the new shape and a list the old one.  which the page
        # sends depends only on whether the gradebook names sections, so
        # both have to keep working
        kwarg_dict = ({'crn_dict': crn} if isinstance(crn, dict)
                      else {'crn_list': crn})

        (df_out, data), warn_list = _warn_list(
            lambda: _banner_bytes(df_grade, str(term_code).strip(),
                                  letter_only, **kwarg_dict))
    except KeyError as e:
        return dict(ok=False, warn_list=[], error=str(e).strip('"'))
    except FinalgradeError as e:
        return dict(ok=False, warn_list=[], error=str(e))
    except ImportError:
        return dict(ok=False, warn_list=[],
                    error='the excel writer did not load, so no xlsx can be '
                          'built here (the command line tool still can)')
    except Exception as e:
        return dict(ok=False, warn_list=[],
                    error=f'could not build the banner workbook: {e}')

    return dict(ok=True, error=None, warn_list=warn_list,
                xlsx_b64=base64.b64encode(data).decode('ascii'),
                n_row=len(df_out))


def _banner_bytes(df_grade, term_code, letter_only, **kwarg_dict):
    """ the banner frame and its workbook, as one call for _warn_list """
    from .banner import to_banner, to_xlsx_bytes

    df_out = to_banner(df_grade, term_code=term_code,
                       letter_only=letter_only, **kwarg_dict)
    return df_out, to_xlsx_bytes(df_out)


def _grade_twice(policy, f_csv):
    """ the prepared gradebook, averaged with the policy and without it """
    gradebook = Gradebook.from_file(f_csv)
    log = dict()
    policy.prepare(gradebook, log=log)

    def average(**override):
        return gradebook.average_full(**policy.average_kwargs(**override))

    df_grade = average()
    # raw is the same gradebook with every rule that moves a score switched
    # off, so the two differ by the policy and nothing else
    df_raw = average(cat_drop_dict=dict(), cat_keep_dict=dict(),
                     cat_late_dict=dict())
    return gradebook, df_grade, df_raw, log


def _merged_dict(policy, f_csv, gradebook):
    """Find each substitute source that grading left out, as loaded.

    A makeup merged into its partner is excluded, so the prepared gradebook
    no longer has it -- yet it still counts, through the partner.  A
    student's sheet needs a box for it, filled from the csv as it was read.

    Args:
        policy (Policy): the policy being graded
        f_csv (pathlib.Path): the csv grading read
        gradebook (Gradebook): the prepared gradebook

    Returns:
        merged_dict (dict): {source: (target, raw Gradebook)}, only sources
            missing from gradebook.ass_list
    """
    src_dict = {src: target for target, src_list in policy.sub_dict.items()
                for src in src_list if src not in gradebook.ass_list}
    if not src_dict:
        return {}
    # the same csv grading just read, so anything it warns about has been
    # said once already
    with warnings.catch_warnings():
        warnings.simplefilter('ignore')
        raw = Gradebook.from_file(f_csv)
        if policy.plan_dict:
            raw.add_planned(policy.plan_dict)
    return {src: (target, raw) for src, target in src_dict.items()
            if src in raw.ass_list}


def _merged_ass_list(merged_dict, policy, email):
    """ a record per merged-away source, shaped like _student_ass_list's """
    out_list = []
    for src, (target, raw) in merged_dict.items():
        perc = raw.df_perc.at[email, src] \
            if email in raw.df_perc.index else float('nan')
        submitted = bool(raw.df_submit.at[email, src]) \
            if raw.df_submit is not None and email in raw.df_submit.index \
            and src in raw.df_submit.columns else True
        cat_hit = _cat_of(policy, target)
        out_list.append(dict(
            name=src, category=cat_hit[0] if cat_hit else None,
            late_counts=False, late_cat=False, late_minutes=0,
            perc=None if pd.isna(perc) else float(perc),
            submitted=submitted, waived=False, late_days=0.0,
            late_waived=False, planned=src in raw.planned_list,
            points=float(raw.points[src]), merged_into=target))
    return out_list


def _graded_student_list(gradebook, df_grade, policy, prepare_log=None,
                         merged_dict=None):
    """ one row per student: who they are and what they got """
    meta = gradebook.df_meta
    cat_list = list(policy.cat_weight_dict)
    late_dict, day_dict = late_detail(gradebook, policy)
    count_dict = count_frame_dict(gradebook, policy)
    log_dict = build_log(gradebook, policy, df_grade,
                         log=prepare_log, late_dict=late_dict)

    def val(row, col):
        if col not in df_grade.columns:
            return None
        x = row[col]
        return None if pd.isna(x) else float(x)

    out_list = []
    for email, row in df_grade.iterrows():
        out_list.append(dict(
            email=str(email),
            first=str(meta.at[email, 'firstname'])
            if 'firstname' in meta.columns else '',
            last=str(meta.at[email, 'lastname'])
            if 'lastname' in meta.columns else '',
            mean=val(row, 'mean'),
            letter=str(row['letter']) if 'letter' in df_grade.columns else '',
            cat_dict={cat: val(row, f'mean_{cat}') for cat in cat_list},
            ass_dict={ass: val(row, ass) for ass in gradebook.ass_list},
            ass_list=_student_ass_list(
                gradebook, policy, email, row, day_dict.get(str(email), {}),
                counted_set(count_dict, email),
                late_cat_set=frozenset(policy.cat_late_dict))
            + _merged_ass_list(merged_dict or {}, policy, email),
            late_dict={cat: d.get(email) for cat, d in late_dict.items()},
            late_day_dict=day_dict.get(str(email), {}),
            note=policy.note_dict.get(str(email), ''),
            log_list=log_dict.get(str(email), [])))
    return out_list


def _cat_of(policy, ass):
    """ the weighted categories catching an assignment, as average() sees it
    """
    return [cat for cat in policy.cat_weight_dict if cat in ass]


def _student_ass_list(gradebook, policy, email, row, day_dict,
                      counted=frozenset(), late_cat_set=frozenset()):
    """ one record per assignment for one student, with why it is what it is

    A zero on screen can mean three different things -- nothing handed in, a
    submission that earned nothing, or work that was waived -- and a student
    asking about their grade is usually asking which.
    """
    waived = set(_resolve_waive(gradebook, policy.waive_dict).get(email, ()))
    late_waived = set(
        _resolve_waive(gradebook, policy.late_waive_dict).get(email, ()))

    out_list = []
    for ass in gradebook.ass_list:
        perc = row.get(ass)
        submitted = bool(gradebook.df_submit.at[email, ass]) \
            if gradebook.df_submit is not None \
            and ass in gradebook.df_submit.columns else True

        cat_hit = _cat_of(policy, ass)
        late_cat = any(c in late_cat_set for c in cat_hit)
        minutes = gradebook.df_late_minutes.at[email, ass] \
            if ass in gradebook.df_late_minutes.columns else 0

        out_list.append(dict(
            name=ass,
            category=cat_hit[0] if cat_hit else None,
            # only where a penalty exists, and only on a score that is in
            # this student's grade, is lateness a thing that acts on it;
            # elsewhere it is trivia
            late_counts=late_cat and ass in counted,
            # whether a penalty could act on it at all.  a student's sheet
            # asks days late of every score in such a category, since a
            # score dropped today may count after the next one is typed
            late_cat=late_cat,
            late_minutes=0 if pd.isna(minutes) else int(minutes),
            perc=None if pd.isna(perc) else float(perc),
            submitted=submitted,
            waived=ass in waived,
            late_days=float(day_dict.get(ass, 0) or 0),
            late_waived=ass in late_waived,
            planned=ass in gradebook.planned_list,
            points=float(gradebook.points[ass])))
    return out_list


def _resolve_waive(gradebook, waive_dict):
    """ a waiver section keyed by the emails the gradebook actually uses """
    out = dict()
    for email, ass_list in (waive_dict or {}).items():
        out.setdefault(gradebook._resolve_email(email), []).extend(ass_list)
    return out


def seed_policy(csv_text, name='scope.csv', live=False):
    """ a policy.yaml written for this csv's assignments

    Returns the packaged default when the csv can't be read: an editable
    file beats an error raised while trying to be helpful about one.  With
    live, the guessed categories are real weights (see seed.seed_text); the
    page labels them as guesses.
    """
    with _Csv(csv_text, name) as f_csv:
        try:
            gradebook, _ = _warn_list(lambda: Gradebook.from_file(f_csv))
            return seed_text(gradebook, name, default_yaml(), live=live)
        except Exception:
            return default_yaml()


@_no_temp_path
def form_state(yaml_text):
    """ the policy as the widgets need it: sections, in file order

    Read from the file rather than from a Policy, so that a half-typed
    policy still draws something.  Whether it is *valid* is check_policy's
    question, and the page asks that separately.

    Args:
        yaml_text (str): contents of a policy.yaml

    Returns:
        state (dict): ok, and one entry per section the widgets edit
    """
    try:
        data = _plain(edit.load(yaml_text))
    except FinalgradeError as e:
        return dict(ok=False, error=str(e))

    cat_dict = data.get('category') or {}
    weight_dict = cat_dict.get('weight') or {}
    drop_dict = cat_dict.get('drop_low') or {}
    keep_dict = cat_dict.get('keep_high') or {}
    late_dict = cat_dict.get('late_penalty') or {}
    ass_dict = data.get('assignments') or {}

    total = sum(w for w in weight_dict.values()
                if isinstance(w, (int, float))) or 0

    return dict(
        ok=True,
        error=None,
        cat_list=[dict(name=str(cat),
                       weight=weight,
                       weight_frac=_share(weight, total),
                       drop_low=drop_dict.get(cat),
                       keep_high=keep_dict.get(cat),
                       late=late_dict.get(cat))
                  for cat, weight in weight_dict.items()],
        waive_list=_waive_list(data.get('waive')),
        waive_late_list=_waive_list(data.get('waive_late')),
        exclude_list=_str_list(ass_dict.get('exclude')),
        extra_list=_str_list(ass_dict.get('extra_credit')),
        note_dict={str(email): str(note)
                   for email, note in (data.get('note') or {}).items()},
        plan_list=[dict(name=str(k), points=v)
                   for k, v in (ass_dict.get('planned') or {}).items()],
        max_list=[
            dict(email=str(email),
                 target_dict={str(t): _str_list(v)
                              for t, v in (d or {}).items()})
            for email, d in (data.get('max') or {}).items()],
        complete_thresh=ass_dict.get('exclude_complete_thresh'),
        email_list=_str_list(data.get('email_list')),
        sub_list=_sub_list(ass_dict.get('substitute')),
        thresh_list=_thresh_list(data.get('grade_thresh')))


def bin_values(value_json, name_json, n_bin=20):
    """ a histogram with the students in each bar, for the page to draw

    Binned here rather than by the plotting library so that every bar can
    say who is in it -- which is the question that makes a distribution
    worth looking at when you are deciding a cutoff.

    Args:
        value_json (str): json list of numbers, null where a student has none
        name_json (str): json list of labels, same order
        n_bin (int): number of bins

    Returns:
        hist (dict): edge_list, count_list, who_list
    """
    return histogram(json.loads(value_json), json.loads(name_json),
                     n_bin=int(n_bin))


def _sub_list(section):
    """ a substitute section as one entry per target assignment """
    if not isinstance(section, dict):
        return []
    return [dict(target=str(target), ass_list=_str_list(val))
            for target, val in section.items()]


def _thresh_list(section):
    """ letter thresholds, highest first; the defaults when none are set """
    from .perc_to_letter import GRADE_THRESH

    is_default = not isinstance(section, dict) or not section
    if is_default:
        section = GRADE_THRESH

    pair_list = []
    for perc, letter in section.items():
        try:
            pair_list.append((float(perc), str(letter)))
        except (TypeError, ValueError):
            # a threshold that isn't a number: Policy will refuse it, and
            # saying so is check's job, not this one's
            continue

    return [dict(perc=perc, letter=letter, is_default=is_default)
            for perc, letter in sorted(pair_list, reverse=True)]


@_no_temp_path
def edit_policy(yaml_text, action, args_json='{}'):
    """ applies one widget edit, keeping the rest of the file as written

    Arguments arrive as json rather than as keywords: it is one unambiguous
    thing to pass across the language boundary, and it cannot leave a proxy
    object alive on the other side.

    Args:
        yaml_text (str): contents of a policy.yaml
        action (str): a key of edit.ACTION_DICT
        args_json (str): json object of keyword arguments

    Returns:
        result (dict): ok, and the edited yaml
    """
    try:
        arg_dict = json.loads(args_json or '{}')
        return dict(ok=True, error=None,
                    yaml=edit.apply(yaml_text, action, arg_dict))
    except FinalgradeError as e:
        return dict(ok=False, error=str(e), yaml=yaml_text)
    except Exception as e:
        return dict(ok=False, error=f'could not apply that edit: {e}',
                    yaml=yaml_text)


def _share(weight, total):
    """ one category's share of the whole, or None while it can't be told """
    if not total or not isinstance(weight, (int, float)):
        return None
    return weight / total


def _waive_list(section):
    """ a waiver section as one entry per student """
    if not isinstance(section, dict):
        return []
    return [dict(email=str(email), ass_list=_str_list(val))
            for email, val in section.items()]


def _str_list(val):
    """ a yaml list, or a comma separated string, as a list of strings """
    if val is None:
        return []
    if isinstance(val, str):
        return [s.strip() for s in val.split(',') if s.strip()]
    if isinstance(val, list):
        return [str(s).strip() for s in val if str(s).strip()]
    return [str(val)]


def _plain(obj):
    """ ruamel's types are dict / str subclasses; javascript wants neither """
    if isinstance(obj, dict):
        return {str(k): _plain(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_plain(v) for v in obj]
    if isinstance(obj, bool) or obj is None:
        return obj
    if isinstance(obj, int):
        return int(obj)
    if isinstance(obj, float):
        return float(obj)
    if isinstance(obj, str):
        return str(obj)
    return obj


def _letter_order(policy, letter_count):
    """ the letters actually earned, ordered by the threshold earning them """
    from .perc_to_letter import GRADE_THRESH

    thresh_dict = policy.grade_thresh or GRADE_THRESH
    order_list = [letter for _, letter in
                  sorted(thresh_dict.items(), reverse=True)]

    seen_set = set(letter_count.index)
    ordered_list = [ltr for ltr in order_list if ltr in seen_set]
    # any letter the thresholds don't name still has to appear somewhere
    return ordered_list + sorted(seen_set - set(ordered_list))


@_no_temp_path
def read_policy(yaml_text, name='policy.yaml'):
    """Check that a file is a policy this package can read.

    The page asks before swapping a dropped file in, so a file that is not a
    policy is refused by its own name instead of replacing the one being
    edited. Whether it suits the gradebook is check_policy's question.

    Args:
        yaml_text (str): contents of the file
        name (str): its filename, used only in messages

    Returns:
        result (dict): {ok, error}
    """
    policy, error = _read_policy(yaml_text, name)
    return dict(ok=policy is not None, error=error)


def _read_policy(yaml_text, name='policy.yaml'):
    """Read a Policy from yaml text, or return (None, why not)."""
    folder = tempfile.TemporaryDirectory()
    try:
        # the basename only: the reader's own filename, never a path out of
        # the temp directory
        f_yaml = pathlib.Path(folder.name) / (pathlib.Path(name).name
                                              or 'policy.yaml')
        f_yaml.write_text(yaml_text)
        return Policy.from_file(f_yaml), None
    except FinalgradeError as e:
        return None, str(e)
    except Exception as e:
        return None, f'could not read policy: {e}'
    finally:
        folder.cleanup()
